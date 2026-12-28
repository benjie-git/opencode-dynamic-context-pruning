import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { getConfig } from "../config"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import {
    compactionInfo,
    dropUnavailableVariant,
    hasAutoCompressionCandidate,
    resolvePlannerModel,
    type ModelRef,
} from "../compress/planner"
import {
    backgroundCompressionEnabled,
    backgroundCompressionIsManual,
    backgroundCompressionPlanInvalidReason,
    backgroundCompressionStatus,
    beginForegroundCompression,
    cancelBackgroundCompression,
    endForegroundCompression,
    foregroundCompressionActive,
    recordBackgroundCompressionFailure,
    startBackgroundCompression,
    takeBackgroundCompressionPlan,
} from "../compress/precompute"
import { applyResolvedMessageCompression, applyResolvedRangeCompression } from "../compress/apply"
import {
    activeCompressionSavings,
    compressionSinceUsage,
    effectiveContextTokens,
} from "../compress/estimate"
import { buildSearchContext } from "../compress/search"
import { resolveRanges, validateNonOverlapping } from "../compress/range-utils"
import { resolveMessages } from "../compress/message-utils"
import { finalizeSession } from "../compress/pipeline"
import type {
    CompressMessageEntry,
    CompressRangeEntry,
    PlannerRuntime,
    ToolContext,
} from "../compress/types"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
    type WithParts,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger, type ManualCommandContext } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    syncCompressionBlocks,
} from "../messages"
import { isContextOverLimits, resolveBackgroundLeadTokens } from "../messages/inject/utils"
import { cleanResponsesEvent, cleanResponsesStream } from "../messages/utils"
import { countTokens } from "../token-utils"
import { matchesGlob } from "../protected-patterns"
import { history, project } from "./messages"
import { analyzeContextTokens } from "../commands/context"
import { buildStatsReport } from "../commands/stats"
import { rpc } from "./rpc"

// Extension point for future model-invisible V2 reports. Never use synthetic()
// here: its text would enter the model's context, unlike V1 ignored messages.
export async function report(logger: Logger, text: string, sessionID?: string) {
    logger.debug("V2 report (display pending)", { sessionID, text })
}

export async function setup(ctx: Plugin.Context) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    const config = getConfig({ directory: ctx.location.directory, client: warnings })
    if (!config.enabled) {
        await ctx.rpc.register(
            { ...rpc, methods: { status: rpc.methods.status } },
            { status: async () => ({ enabled: false }) },
        )
        return
    }
    const logger = new Logger(config.debug)
    const prompts = new PromptStore(
        logger,
        ctx.location.directory,
        config.experimental.customPrompts,
        "compact",
    )
    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number>()
    const modelVariants = new Map<string, Set<string>>()
    const aliases: Record<string, string> = {
        task: "subagent",
        bash: "shell",
        apply_patch: "patch",
    }
    for (const list of [
        config.compress.protectedTools,
        config.commands.protectedTools,
        config.strategies.deduplication.protectedTools,
        config.strategies.purgeErrors.protectedTools,
    ]) {
        for (const name of [...list])
            if (aliases[name] && !list.includes(aliases[name]!)) list.push(aliases[name]!)
    }

    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
        queues.set(sessionID, pending)
        void pending
            .finally(() => {
                if (queues.get(sessionID) === pending) queues.delete(sessionID)
            })
            .catch(() => {})
        return pending
    }

    const client = {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return { data: history(entries, session) }
            },
            prompt: async (input: {
                path: { id: string }
                body: { parts: Array<{ text: string }> }
            }) =>
                report(logger, input.body.parts.map((part) => part.text).join("\n"), input.path.id),
        },
        tui: {
            showToast: async (input: { body: { message: string } }) =>
                report(logger, input.body.message),
        },
    }

    async function load(sessionID: string, agentID?: string) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected =
            agentID ??
            session.agent ??
            entries.findLast((entry) => entry.type === "assistant")?.agent
        if (!selected) throw new Error("DCP commands require a session with a selected agent")
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState("compact")
            sessions.set(sessionID, state)
        }
        const messages = history(entries, session)
        await ensureSessionInitialized(
            client,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
        )
        await checkSession(client, state, logger, messages, config.manualMode.enabled)
        const rule = [...agent.permissions, ...(session.permissions ?? [])].findLast(
            (rule) => matchesGlob("compress", rule.action) && matchesGlob("*", rule.resource),
        )
        state.compressPermission =
            config.compress.permission === "deny"
                ? "deny"
                : rule?.effect === "deny"
                  ? "deny"
                  : config.compress.permission === "ask" || rule?.effect === "ask"
                    ? "ask"
                    : "allow"
        return { state, entries, session, messages }
    }

    function allowed(state: SessionState) {
        if (state.isSubAgent && !config.experimental.allowSubAgents)
            throw new Error("DCP compression is disabled in subagents")
        if (state.compressPermission === "deny") throw new Error("DCP compression is denied")
    }

    // permission.assert exists from OpenCode 2.0.29; the plugin types used here predate it.
    const permission = ctx.permission as typeof ctx.permission & {
        assert?: (input: {
            sessionID: string
            agent?: string
            action: string
            resources: string[]
            save?: string[]
            source?: { type: "tool"; messageID: string; id: string }
        }) => Promise<void>
    }

    await ctx.model.transform((editor) => {
        limits.clear()
        modelVariants.clear()
        for (const model of editor.list()) {
            const key = `${model.providerID}/${model.id}`
            limits.set(key, model.limit.context)
            modelVariants.set(key, new Set(model.variants.map((variant) => String(variant.id))))
        }
    })
    // Models echo DCP's tags at the end of their replies. V2 has no hook for finished text,
    // so the reply is cleaned on the wire; only the Responses API sends it whole.
    await ctx.session.hook("http.response", (event) => {
        if (!event.response.body) return
        if (!new URL(event.request.url).pathname.endsWith("/responses")) return
        event.response = new Response(cleanResponsesStream(event.response.body), event.response)
    })
    // experimental.ws.receive exists from OpenCode 2.0.6; the plugin types used here predate it.
    const sockets = ctx.session as unknown as {
        hook(
            name: "experimental.ws.receive",
            callback: (event: { frame: string }) => void,
        ): Promise<unknown>
    }
    await sockets.hook("experimental.ws.receive", (event) => {
        event.frame = cleanResponsesEvent(event.frame)
    })
    type RequestKind = "context" | "compaction" | "generate"
    async function transformSessionRequest(kind: RequestKind, event: any): Promise<void> {
        const { state, entries, session, messages } = await load(event.sessionID, event.agent)
        if (state.isSubAgent && !config.experimental.allowSubAgents) {
            delete event.tools?.compress
            return
        }
        if (state.compressPermission === "deny") delete event.tools?.compress
        state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
        state.modelRef = {
            providerID: event.model.providerID,
            id: event.model.id,
            variant: event.model.variant,
        }
        state.systemPromptTokens = countTokens(
            event.system.map((part: { text: string }) => part.text).join("\n"),
        )
        const view = project(event.messages, entries, {
            ...session,
            agent: event.agent,
            model: event.model,
        })
        stripHallucinations(view.messages, state.idFormat)
        assignMessageRefs(state, view.messages)
        // Compaction may select only a prefix; block origins can be in the retained tail.
        syncCompressionBlocks(state, logger, messages)
        syncToolCache(state, config, logger, view.messages)
        buildToolIdList(state, view.messages)

        const modelKey = `${event.model.providerID}/${event.model.id}`
        const beforePrune = isContextOverLimits(
            config,
            state,
            event.model.providerID,
            event.model.id,
            messages,
        )
        if (
            kind === "context" &&
            beforePrune.overMaxLimit &&
            state.compressPermission === "allow" &&
            !state.manualMode
        ) {
            await applyBackgroundPlan(event.sessionID, state, messages, modelKey)
        }

        prune(state, logger, config, view.messages, view.summaryBase)
        await injectExtendedSubAgentResults(
            client,
            state,
            logger,
            view.messages,
            config.experimental.allowSubAgents,
        )
        const priorities = buildPriorityMap(config, state, view.messages)
        prompts.reload()
        const backgroundStatus = backgroundCompressionStatus(event.sessionID).status
        // A restarted session has no in-memory plan yet (status "idle"), so the
        // first turn after a restart would otherwise receive the over-max nudge
        // and plan in the main session. The idle handler starts a plan instead.
        const canPlanInBackground =
            backgroundCompressionEnabled(config) &&
            state.compressPermission === "allow" &&
            !state.manualMode &&
            (!state.isSubAgent || config.experimental.allowSubAgents)
        const suppressNudges =
            (kind === "context" || kind === "generate") &&
            (backgroundStatus === "running" ||
                backgroundStatus === "ready" ||
                (backgroundStatus === "idle" && canPlanInBackground))
        injectCompressNudges(
            state,
            config,
            logger,
            view.messages,
            prompts.getRuntimePrompts(),
            priorities,
            kind === "context",
            suppressNudges,
        )
        injectMessageIds(state, config, view.messages, priorities)

        if (kind !== "generate") {
            applyPendingManualTrigger(state, view.messages, logger)
        }
        event.messages = view.restore()
        const system = { system: event.system.map((part: { text: string }) => part.text) }
        await createSystemPromptHandler(
            state,
            logger,
            config,
            prompts,
        )(
            {
                sessionID: event.sessionID,
                model: { limit: { context: state.modelContextLimit ?? 0 } },
            },
            system,
        )
        event.system = system.system.map((text: string, index: number) => ({
            ...event.system[index],
            type: "text",
            text,
        }))
        await logger.saveContext(event.sessionID, view.messages)
    }

    for (const kind of ["context", "compaction"] as const)
        await ctx.session.hook(kind, (event) =>
            serial(event.sessionID, () => transformSessionRequest(kind, event)),
        )

    const pendingPlannerGenerates = new Map<string, ModelRef>()
    await ctx.session.hook("generate", (event) => {
        const pending = pendingPlannerGenerates.get(event.sessionID)
        logger.debug("Transform generate request", {
            sessionID: event.sessionID,
            planner: pending !== undefined,
        })
        if (pending) {
            ;(event as { model: unknown }).model = {
                providerID: pending.providerID,
                id: pending.id,
                ...(pending.variant ? { variant: pending.variant } : {}),
            }
        }
        return serial(event.sessionID, () => transformSessionRequest("generate", event))
    })

    async function applyBackgroundPlan(
        sessionID: string,
        state: SessionState,
        messages: WithParts[],
        modelKey: string | undefined,
    ): Promise<boolean> {
        if (foregroundCompressionActive(sessionID)) return false
        const plan = takeBackgroundCompressionPlan(sessionID)
        if (!plan) return false
        const invalidReason = backgroundCompressionPlanInvalidReason(plan, messages, modelKey)
        if (invalidReason) {
            logger.info("Discarded stale background compression plan", {
                sessionID,
                reason: invalidReason,
                plannedModelKey: plan.modelKey,
                modelKey,
                firstMessageId: plan.firstMessageId,
                firstMessagePresent: messages.some(
                    (message) => message.info.id === plan.firstMessageId,
                ),
                lastMessageId: plan.lastMessageId,
                lastMessagePresent: messages.some(
                    (message) => message.info.id === plan.lastMessageId,
                ),
            })
            return false
        }
        try {
            const compression = compressionContext(state)
            const searchContext = buildSearchContext(state, messages)
            let notifications
            if (plan.mode === "range") {
                const resolved = resolveRanges(
                    {
                        topic: plan.topic,
                        content: plan.entries as CompressRangeEntry[],
                    },
                    searchContext,
                    state,
                )
                validateNonOverlapping(resolved)
                ;({ notifications } = await applyResolvedRangeCompression(
                    compression,
                    searchContext,
                    plan.topic,
                    resolved,
                    {},
                    { requireSavings: true },
                ))
            } else {
                const resolved = resolveMessages(
                    {
                        topic: plan.topic,
                        content: plan.entries as CompressMessageEntry[],
                    },
                    searchContext,
                    state,
                    config,
                )
                if (resolved.plans.length === 0) {
                    throw new Error("Background compression plan has no resolvable messages")
                }
                ;({ notifications } = await applyResolvedMessageCompression(
                    compression,
                    searchContext,
                    plan.topic,
                    resolved.plans,
                    {},
                    { requireSavings: true },
                ))
            }
            await finalizeSession(
                compression,
                {
                    sessionID,
                    ask: async () => {},
                    metadata: () => {},
                },
                messages,
                notifications,
                plan.topic,
            )
            logger.info("Applied background compression plan", {
                sessionID,
                mode: plan.mode,
                ranges: plan.entries?.length ?? 0,
            })
            return true
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause)
            recordBackgroundCompressionFailure(sessionID, plan.mode, message, plan)
            logger.warn("Discarded background compression plan", {
                sessionID,
                error: message,
            })
            return false
        }
    }

    // Applies a plan as soon as it finishes, so the next request can use it.
    async function applyReadyBackgroundCompression(sessionID: string): Promise<void> {
        if (foregroundCompressionActive(sessionID)) return
        if (backgroundCompressionStatus(sessionID).status !== "ready") return
        let loaded
        try {
            loaded = await load(sessionID)
        } catch {
            return
        }
        const { state, messages } = loaded
        const manual = backgroundCompressionIsManual(sessionID)
        if (state.compressPermission !== "allow" || (state.manualMode && !manual)) return
        if (state.isSubAgent && !config.experimental.allowSubAgents) return
        const providerID = state.modelRef?.providerID
        const modelID = state.modelRef?.id
        await applyBackgroundPlan(
            sessionID,
            state,
            messages,
            providerID && modelID ? `${providerID}/${modelID}` : undefined,
        )
    }

    // Runs at the end of a generation step and when the session goes idle. A tool
    // loop can cross the limit inside a single turn, so waiting for session.idle is
    // too late; the step boundary gives the planner the tool-execution gap to run in.
    async function runEndOfGenerationCompression(sessionID: string): Promise<void> {
        if (!backgroundCompressionEnabled(config)) return
        if (foregroundCompressionActive(sessionID)) return
        let loaded
        try {
            loaded = await load(sessionID)
        } catch {
            return
        }
        const { state, messages } = loaded
        if (state.compressPermission !== "allow" || state.manualMode) return
        if (state.isSubAgent && !config.experimental.allowSubAgents) return

        const providerID = state.modelRef?.providerID
        const modelID = state.modelRef?.id
        const modelKey = providerID && modelID ? `${providerID}/${modelID}` : undefined
        const usage = isContextOverLimits(config, state, providerID, modelID, messages)

        // A ready plan may have finished just before the session went idle.
        if (await applyBackgroundPlan(sessionID, state, messages, modelKey)) return
        if (usage.baseMaxContextLimit === undefined) return

        const lead = resolveBackgroundLeadTokens(
            config.compress.background.lead,
            usage.baseMaxContextLimit,
        )
        if (lead === undefined) return
        if (usage.effectiveTokens < usage.baseMaxContextLimit - lead) return

        const compression = compressionContext(state)
        const searchContext = buildSearchContext(state, messages)
        // A fresh step can be over the threshold before it has anything old
        // enough to compress. Do not start a plan that is guaranteed to fail.
        if (!hasAutoCompressionCandidate(compression, searchContext)) return
        startBackgroundCompression({
            ctx: compression,
            sessionID,
            messages,
            searchContext,
            modelKey,
            currentTokens: usage.effectiveTokens,
            onReady: () => {
                void serial(sessionID, () => applyReadyBackgroundCompression(sessionID))
            },
        })
    }

    // Step boundaries, `experimental.idle`, and the session.idle event all describe
    // points where the main model is no longer generating. They are safe to handle
    // repeatedly: startBackgroundCompression ignores a session that already has a
    // running or ready plan.
    function handleEndOfGeneration(sessionID: string): void {
        void serial(sessionID, () => runEndOfGenerationCompression(sessionID))
    }

    // OpenCode runs model requests from the context hook. Starting the planner there made
    // it compete with (and on single-slot providers delay) the step's own request, so the
    // planner starts only after a generation step has finished.
    const idleSession = ctx.session as typeof ctx.session & {
        hook(
            name: "experimental.idle",
            callback: (event: { sessionID: string }) => void,
        ): Promise<unknown>
    }
    await idleSession.hook("experimental.idle", (event) => {
        handleEndOfGeneration(event.sessionID)
    })

    const eventAbort = new AbortController()
    void (async () => {
        try {
            for await (const event of ctx.event.subscribe({ signal: eventAbort.signal })) {
                if (event.type === "session.step.ended") {
                    // A long tool loop can cross the limit without ever reaching
                    // session.idle. Start planning while its tools are running.
                    handleEndOfGeneration(event.data.sessionID)
                } else if (event.type === "session.idle") {
                    handleEndOfGeneration(event.data.sessionID)
                } else if (event.type === "session.compaction.started") {
                    // Native compaction is foreground work: do not let a speculative
                    // planner keep running against the pre-compaction history.
                    cancelBackgroundCompression(event.data.sessionID)
                }
            }
        } catch (cause) {
            if (!eventAbort.signal.aborted) {
                logger.warn("DCP event subscription ended", {
                    error: cause instanceof Error ? cause.message : String(cause),
                })
            }
        }
    })()

    function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
        if (!signal) return promise
        if (signal.aborted) return Promise.reject(new Error("Compression planner aborted"))
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => reject(new Error("Compression planner aborted"))
            signal.addEventListener("abort", onAbort, { once: true })
            promise.then(
                (value) => {
                    signal.removeEventListener("abort", onAbort)
                    resolve(value)
                },
                (error) => {
                    signal.removeEventListener("abort", onAbort)
                    reject(error)
                },
            )
        })
    }

    const planner: PlannerRuntime = async ({
        prompt,
        sessionID,
        state: plannerState,
        messages,
        signal,
        useSessionContext,
    }) => {
        const resolved = resolvePlannerModel(config, plannerState, messages)
        if (!resolved) {
            throw new Error(
                "DCP compression planner could not resolve a model. Configure compress.planner.model or re-run compression from a model request.",
            )
        }
        const key = `${resolved.providerID}/${resolved.id}`
        const model = dropUnavailableVariant(resolved, modelVariants.get(key))
        if (resolved.variant && !model.variant) {
            logger.warn("Planner model variant is unavailable; using the default", {
                providerID: resolved.providerID,
                modelID: resolved.id,
                variant: resolved.variant,
            })
        }
        if (useSessionContext) {
            // Background compaction runs against the live session context, then appends
            // the planner prompt at the end. The conversation prefix stays identical to
            // the main session so providers can serve it from their prompt cache.
            const pending: ModelRef = { ...model }
            pendingPlannerGenerates.set(sessionID, pending)
            try {
                const generated = ctx
                    .session.generate({ sessionID, prompt })
                    .then(({ text }) => text)
                return await raceWithAbort(generated, signal)
            } finally {
                if (pendingPlannerGenerates.get(sessionID) === pending) {
                    pendingPlannerGenerates.delete(sessionID)
                }
            }
        }
        const { text } = await ctx.generate.text({ prompt, model }, signal ? { signal } : undefined)
        return text
    }

    const compressionContext = (state: SessionState): ToolContext => ({
        client,
        state,
        logger,
        config,
        prompts,
        planner,
    })

    // `/dc` and `/dcp-compress` normally ask the main model to run the compress
    // tool, which keeps the session blocked for the whole planning pass. On V2 with
    // the planner enabled, start the same background plan path used by automatic
    // compaction and return immediately; the plan is applied as soon as it is ready.
    async function startManualBackgroundCompression(
        command: ManualCommandContext,
        focus: string,
    ): Promise<boolean> {
        if (!config.compress.planner?.enabled) return false
        const { state, messages, sessionId } = command
        if (foregroundCompressionActive(sessionId)) return true
        assignMessageRefs(state, messages)
        syncCompressionBlocks(state, logger, messages)
        const providerID = state.modelRef?.providerID
        const modelID = state.modelRef?.id
        const usage = isContextOverLimits(config, state, providerID, modelID, messages)
        const started = startBackgroundCompression({
            ctx: compressionContext(state),
            sessionID: sessionId,
            messages,
            searchContext: buildSearchContext(state, messages),
            modelKey: providerID && modelID ? `${providerID}/${modelID}` : undefined,
            currentTokens: usage.effectiveTokens,
            manual: true,
            topic: "Manual compression",
            focus,
            onReady: () => {
                void serial(sessionId, () => applyReadyBackgroundCompression(sessionId))
            },
        })
        if (started) {
            logger.info("Manual background compression started", {
                sessionID: sessionId,
                focus: focus || undefined,
            })
            return true
        }
        // An existing plan, or foreground work, is already handling compression.
        // Either way, do not start a second foreground pass.
        return (
            foregroundCompressionActive(sessionId) ||
            backgroundCompressionStatus(sessionId).status === "running" ||
            backgroundCompressionStatus(sessionId).status === "ready"
        )
    }

    if (config.compress.permission !== "deny") {
        const define = (state: SessionState): ToolDefinition =>
            (config.compress.mode === "message"
                ? createCompressMessageTool
                : createCompressRangeTool)(compressionContext(state))
        const definition = define(createSessionState("compact"))
        await ctx.tool.transform((editor) =>
            editor.add({
                name: "compress",
                description: definition.description,
                input: tool.schema.object(definition.args),
                options: { codemode: false, permission: "compress" },
                execute: (input, context) =>
                    serial(context.sessionID, async () => {
                        beginForegroundCompression(context.sessionID)
                        try {
                            const { state } = await load(context.sessionID, context.agent)
                            allowed(state)
                            const started = Date.now()
                            const legacy = define(state)
                            const content = await legacy.execute(input, {
                                sessionID: context.sessionID,
                                messageID: context.messageID,
                                callID: context.id,
                                agent: context.agent,
                                directory: ctx.location.directory,
                                worktree: ctx.location.directory,
                                abort: new AbortController().signal,
                                ask: async () => {
                                    allowed(state)
                                    if (state.compressPermission !== "ask") return
                                    if (!permission.assert)
                                        throw new Error(
                                            "DCP: compress permission 'ask' requires OpenCode 2.0.29 or newer. Compression was not performed.",
                                        )
                                    await permission.assert({
                                        sessionID: context.sessionID,
                                        agent: context.agent,
                                        action: "compress",
                                        resources: ["*"],
                                        save: ["*"],
                                        source: {
                                            type: "tool",
                                            messageID: context.messageID,
                                            id: context.id,
                                        },
                                    })
                                },
                                metadata: ({ title }: { title?: string }) => {
                                    void context.progress({ title })
                                },
                            } as Parameters<typeof legacy.execute>[1])
                            attachCompressionDuration(
                                state.prune.messages,
                                context.messageID,
                                context.id,
                                Date.now() - started,
                            )
                            await saveSessionState(state, logger)
                            // Both shared compression executors return text; the V1 helper's
                            // public return type also permits unrelated attachment results.
                            return { content: content as string }
                        } finally {
                            endForegroundCompression(context.sessionID)
                        }
                    }),
            }),
        )
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dc", "dcp", "dcp-compress"])
                editor.add({
                    name,
                    description: name === "dcp" ? "DCP commands" : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        const prompt = await serial(invocation.sessionID, async () => {
                            const { state } = await load(invocation.sessionID)
                            const permission =
                                state.compressPermission ?? config.compress.permission
                            if (
                                name === "dcp-compress" ||
                                name === "dc" ||
                                invocation.prompt.text.trim().split(/\s+/)[0] === "compress"
                            )
                                allowed(state)
                            const output = { parts: [] }
                            await createCommandExecuteHandler(
                                client,
                                state,
                                logger,
                                config,
                                ctx.location.directory,
                                { global: { compress: permission }, agents: {} },
                                {
                                    onManualCompress: (command, focus) =>
                                        startManualBackgroundCompression(command, focus),
                                },
                            )(
                                {
                                    command: name,
                                    sessionID: invocation.sessionID,
                                    arguments: invocation.prompt.text,
                                },
                                output,
                            )
                            state.compressPermission = permission
                            const pending = state.pendingManualTrigger
                            if (!pending) return
                            allowed(state)
                            state.pendingManualTrigger = null
                            return pending.prompt
                        })
                        if (prompt)
                            await ctx.session.prompt({
                                sessionID: invocation.sessionID,
                                text: prompt,
                                delivery: invocation.delivery,
                            })
                    },
                })
        })
    await ctx.rpc.register(rpc, {
        status: async () => ({ enabled: config.commands.enabled }),
        snapshot: ({ sessionID }) =>
            serial(sessionID, async () => {
                const { state, messages } = await load(sessionID)
                syncCompressionBlocks(state, logger, messages)
                const context = analyzeContextTokens(state, messages)
                const effectiveTokens = effectiveContextTokens(context.total, state, messages)
                const savedTokens = activeCompressionSavings(state)
                const pendingUsageRefresh = compressionSinceUsage(state, messages)
                const usage = isContextOverLimits(
                    config,
                    state,
                    state.modelRef?.providerID,
                    state.modelRef?.id,
                    messages,
                )
                const backgroundLead = resolveBackgroundLeadTokens(
                    config.compress.background.lead,
                    usage.baseMaxContextLimit,
                )
                const startsAt =
                    usage.baseMaxContextLimit !== undefined && backgroundLead !== undefined
                        ? usage.baseMaxContextLimit - backgroundLead
                        : undefined
                return {
                    manualMode: !!state.manualMode,
                    canCompress:
                        state.compressPermission !== "deny" &&
                        (!state.isSubAgent || config.experimental.allowSubAgents),
                    compaction: compactionInfo(config),
                    background: {
                        ...backgroundCompressionStatus(sessionID),
                        currentTokens: usage.effectiveTokens,
                        ...(startsAt !== undefined ? { startsAt } : {}),
                    },
                    effectiveTokens,
                    pendingUsageRefresh,
                    savedTokens,
                    context,
                    stats: await buildStatsReport(state, logger),
                }
            }),
        manual: ({ sessionID, enabled }) =>
            serial(sessionID, async () => {
                const { state } = await load(sessionID)
                state.manualMode = enabled ? "active" : false
                await saveSessionState(state, logger)
                return {}
            }),
    })
    logger.info("DCP V2 initialized")
    return () => {
        eventAbort.abort()
        sessions.clear()
        limits.clear()
    }
}
