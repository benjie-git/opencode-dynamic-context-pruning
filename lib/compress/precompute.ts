import type { PluginConfig } from "../config"
import type { CompressionMode, WithParts } from "../state"
import { isIgnoredUserMessage } from "../messages/query"
import { compressionSinceUsage } from "./estimate"
import { planAutoMessageCompression, planAutoRangeCompression } from "./planner"
import type { CompressMessageEntry, CompressRangeEntry, SearchContext, ToolContext } from "./types"

const TOPIC = "Automatic compression"
const MAX_FAILURES = 2
const FAILURE_COOLDOWN_MS = 5 * 60_000

export interface BackgroundCompressionPlan {
    sessionID: string
    mode: CompressionMode
    topic: string
    /** Explicit user request: bypass automatic background gating. */
    manual?: boolean
    /** Optional focus supplied to `/dc` or `/dcp-compress`. */
    focus?: string
    modelKey?: string
    firstMessageId?: string
    lastMessageId?: string
    createdAt: number
    status: "running" | "ready" | "failed"
    entries?: CompressRangeEntry[] | CompressMessageEntry[]
    error?: string
    failures: number
    retryAt?: number
    /** Aborts an in-flight planner request when foreground compression takes over. */
    abortController?: AbortController
}

export interface StartBackgroundCompressionInput {
    ctx: ToolContext
    sessionID: string
    messages: WithParts[]
    searchContext: SearchContext
    modelKey?: string
    currentTokens: number
    /** Explicit user request from `/dc` or `/dcp-compress`; ignores automatic thresholds and manual mode. */
    manual?: boolean
    topic?: string
    focus?: string
    /** Called in the background as soon as the plan is ready, so it can be applied while idle. */
    onReady?: () => void
}

const plans = new Map<string, BackgroundCompressionPlan>()
const foregroundSessions = new Set<string>()

export function backgroundCompressionEnabled(config: PluginConfig): boolean {
    return config.compress.background.enabled && (config.compress.planner?.enabled ?? false)
}

/**
 * Explicit foreground compression wins over speculative background work.
 * Abort the in-flight planner so it stops competing for the provider and delete
 * the plan so a late result cannot be applied after the foreground pass.
 */
export function cancelBackgroundCompression(sessionID: string): void {
    const plan = plans.get(sessionID)
    plan?.abortController?.abort()
    plans.delete(sessionID)
}

export function beginForegroundCompression(sessionID: string): void {
    foregroundSessions.add(sessionID)
    cancelBackgroundCompression(sessionID)
}

export function endForegroundCompression(sessionID: string): void {
    foregroundSessions.delete(sessionID)
}

export function foregroundCompressionActive(sessionID: string): boolean {
    return foregroundSessions.has(sessionID)
}

export interface BackgroundCompressionSnapshot {
    status: "idle" | "running" | "ready" | "failed"
    manual?: boolean
    failures?: number
    error?: string
    /** Token count at which background planning starts for this session. */
    startsAt?: number
    /** Current provider-reported context usage. */
    currentTokens?: number
}

export function backgroundCompressionStatus(sessionID: string): BackgroundCompressionSnapshot {
    const plan = plans.get(sessionID)
    if (!plan) {
        return { status: "idle" }
    }
    return {
        status: plan.status,
        ...(plan.manual ? { manual: true } : {}),
        ...(plan.failures > 0 ? { failures: plan.failures } : {}),
        ...(plan.error ? { error: plan.error } : {}),
    }
}

/**
 * A manual `/dc` or `/dcp-compress` plan is allowed to apply even when manual mode is on,
 * because the user explicitly asked for this compression.
 */
export function backgroundCompressionIsManual(sessionID: string): boolean {
    return plans.get(sessionID)?.manual === true
}

/**
 * A ready plan can still fail when it is applied (for example because it would
 * not remove more context than its summaries add). Keep a failed entry so the
 * next idle turn does not immediately repeat the same deterministic mistake.
 */
export function recordBackgroundCompressionFailure(
    sessionID: string,
    mode: CompressionMode,
    error: string,
    failedPlan?: BackgroundCompressionPlan,
): void {
    const existing = plans.get(sessionID)
    const failures = (existing?.failures ?? 0) + 1
    plans.set(sessionID, {
        sessionID,
        mode,
        topic: existing?.topic ?? failedPlan?.topic ?? TOPIC,
        manual: existing?.manual ?? failedPlan?.manual,
        focus: existing?.focus ?? failedPlan?.focus,
        createdAt: Date.now(),
        status: "failed",
        error,
        failures,
        retryAt: Date.now() + FAILURE_COOLDOWN_MS,
    })
}

export function startBackgroundCompression(input: StartBackgroundCompressionInput): boolean {
    const { ctx, sessionID } = input
    const manual = input.manual === true
    if (manual) {
        // An explicit `/dc` works even if automatic background
        // compression is turned off; it only needs the planner runtime.
        if (!(ctx.config.compress.planner?.enabled ?? false)) {
            return false
        }
    } else if (!backgroundCompressionEnabled(ctx.config)) {
        return false
    }
    if (foregroundCompressionActive(sessionID)) {
        return false
    }
    if (ctx.state.compressPermission !== "allow") {
        return false
    }
    if (ctx.state.isSubAgent && !ctx.config.experimental.allowSubAgents) {
        return false
    }
    if (!manual && ctx.state.manualMode) {
        return false
    }
    // The provider count predates the compression just applied, so it would look
    // over budget and immediately trigger a second plan. Wait for the next response
    // to report the real size before planning again. A manual request is explicit,
    // so it is allowed to bypass this automatic freshness guard.
    if (!manual && compressionSinceUsage(ctx.state, input.messages)) {
        return false
    }

    const existing = plans.get(sessionID)
    if (existing?.status === "running" || existing?.status === "ready") {
        return false
    }
    if (existing?.status === "failed" && existing.retryAt !== undefined) {
        if (!manual && Date.now() < existing.retryAt) {
            return false
        }
        // Cooldown elapsed or manual retry: allow a fresh series of attempts.
        existing.failures = 0
        existing.retryAt = undefined
    }

    const plan: BackgroundCompressionPlan = {
        sessionID,
        mode: ctx.config.compress.mode,
        topic: input.topic ?? TOPIC,
        manual: manual || undefined,
        focus: input.focus,
        modelKey: input.modelKey,
        firstMessageId: firstMessageId(input.messages),
        lastMessageId: input.messages.at(-1)?.info.id,
        createdAt: Date.now(),
        status: "running",
        failures: existing?.failures ?? 0,
        abortController: new AbortController(),
    }
    plans.set(sessionID, plan)
    void runPlan(plan, input)
    return true
}

async function runPlan(
    plan: BackgroundCompressionPlan,
    input: StartBackgroundCompressionInput,
): Promise<void> {
    const { ctx, sessionID, searchContext } = input
    const planner = ctx.planner
    const planCtx: ToolContext = planner
        ? {
              ...ctx,
              planner: (plannerInput) =>
                  planner({ ...plannerInput, signal: plan.abortController?.signal }),
          }
        : ctx
    try {
        const entries =
            plan.mode === "range"
                ? await planAutoRangeCompression(
                      planCtx,
                      sessionID,
                      plan.topic,
                      plan.focus,
                      searchContext,
                      { background: true },
                  )
                : await planAutoMessageCompression(
                      planCtx,
                      sessionID,
                      plan.topic,
                      plan.focus,
                      searchContext,
                      { background: true },
                  )

        // A newer plan may have replaced this one while the planner was running.
        if (plans.get(sessionID) !== plan) {
            return
        }

        plan.status = "ready"
        plan.entries = entries
        ctx.logger.info("Background compression plan ready", {
            sessionID,
            mode: plan.mode,
            ranges: entries.length,
            currentTokens: input.currentTokens,
        })
        input.onReady?.()
    } catch (cause) {
        if (plans.get(sessionID) !== plan) {
            return
        }
        plan.status = "failed"
        plan.error = cause instanceof Error ? cause.message : String(cause)
        plan.failures += 1
        if (plan.failures >= MAX_FAILURES) {
            plan.retryAt = Date.now() + FAILURE_COOLDOWN_MS
        }
        ctx.logger.warn("Background compression planning failed", {
            sessionID,
            error: plan.error,
            failures: plan.failures,
        })
    }
}

export function takeBackgroundCompressionPlan(
    sessionID: string,
): BackgroundCompressionPlan | undefined {
    const plan = plans.get(sessionID)
    if (!plan || plan.status !== "ready" || !plan.entries) {
        return undefined
    }
    plans.delete(sessionID)
    return plan
}

export function discardBackgroundCompressionPlan(sessionID: string): void {
    plans.delete(sessionID)
}

export function backgroundCompressionPlanInvalidReason(
    plan: BackgroundCompressionPlan,
    messages: WithParts[],
    _modelKey?: string,
): string | undefined {
    // A plan may finish after the session has continued or the user changed
    // models. New messages are appended after the planned boundaries and stay
    // untouched; the generated summary is still valid for the old range. Only
    // invalidate the plan when the snapshot it was built from is gone.
    if (
        plan.firstMessageId &&
        !messages.some((message) => message.info.id === plan.firstMessageId)
    ) {
        return "first-snapshot-message-missing"
    }
    if (plan.lastMessageId && !messages.some((message) => message.info.id === plan.lastMessageId)) {
        return "last-snapshot-message-missing"
    }
    return undefined
}

export function isBackgroundCompressionPlanCurrent(
    plan: BackgroundCompressionPlan,
    messages: WithParts[],
    modelKey: string | undefined,
): boolean {
    return backgroundCompressionPlanInvalidReason(plan, messages, modelKey) === undefined
}

function firstMessageId(messages: WithParts[]): string | undefined {
    return messages.find((message) => !isIgnoredUserMessage(message))?.info.id
}
