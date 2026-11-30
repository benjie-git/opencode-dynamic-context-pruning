import { countTokens } from "../token-utils"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
} from "./protected-content"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    validateSummaryPlaceholders,
} from "./range-utils"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    wrapCompressedSummary,
} from "./state"
import type { NotificationEntry } from "./pipeline"
import type {
    ResolvedMessageCompression,
    ResolvedRangeCompression,
    SearchContext,
    SelectionResolution,
    ToolContext,
} from "./types"

export interface CompressionToolMeta {
    messageID?: string
    callID?: string
}

export interface ApplyCompressionOptions {
    /**
     * Reject a batch that would not remove more context than its summaries add.
     * Background compression uses this so a planner mistake cannot silently grow
     * the session. Interactive/manual compression may intentionally trade size for
     * a cleaner summary, so it leaves this off.
     */
    requireSavings?: boolean
}

export interface AppliedCompression {
    notifications: NotificationEntry[]
    totalCompressedMessages: number
}

interface CompressionBudget {
    removedTokens: number
    summaryTokens: number
    netTokens: number
    startId: string
    endId: string
}

function activeBlockIds(state: ToolContext["state"]): Set<number> {
    const ids = new Set<number>()
    for (const blockId of state.prune.messages.activeBlockIds) {
        if (state.prune.messages.blocksById.get(blockId)?.active) {
            ids.add(blockId)
        }
    }
    return ids
}

/**
 * Tokens that the new block would actually remove from the current context.
 * Messages already covered by an active block do not count again; if that block
 * is consumed, only its summary stops being present, which is counted separately.
 */
function removedTokensForSelection(
    state: ToolContext["state"],
    selection: SelectionResolution,
    consumedBlockIds: number[] = [],
): number {
    const active = activeBlockIds(state)
    const consumed = new Set(consumedBlockIds)
    let removed = 0

    for (const messageId of selection.messageIds) {
        const entry = state.prune.messages.byMessageId.get(messageId)
        const activeOutsideBatch =
            entry?.activeBlockIds.some(
                (blockId) => active.has(blockId) && !consumed.has(blockId),
            ) ?? false
        if (activeOutsideBatch) {
            continue
        }
        removed += selection.messageTokenById.get(messageId) ?? entry?.tokenCount ?? 0
    }

    for (const blockId of consumed) {
        if (!active.has(blockId)) {
            continue
        }
        const block = state.prune.messages.blocksById.get(blockId)
        if (block?.active) {
            removed += block.summaryTokens
        }
    }

    return removed
}

function summaryTokensFor(state: ToolContext["state"], summary: string): number {
    // The real block ID is only a header/footer digit or two; using 1 here keeps
    // the estimate allocation-free while matching the final token count.
    return countTokens(wrapCompressedSummary(1, summary, state.idFormat))
}

function rangeBudget(
    state: ToolContext["state"],
    selection: SelectionResolution,
    startId: string,
    endId: string,
    consumedBlockIds: number[],
    summaryTokens: number,
): CompressionBudget {
    const removedTokens = removedTokensForSelection(state, selection, consumedBlockIds)
    return {
        removedTokens,
        summaryTokens,
        netTokens: removedTokens - summaryTokens,
        startId,
        endId,
    }
}

function assertSavings(budgets: CompressionBudget[]): void {
    for (const budget of budgets) {
        if (budget.netTokens > 0) {
            continue
        }
        throw new Error(
            `Compression would not reduce context (${budget.startId}..${budget.endId}): ` +
                `~${budget.removedTokens} tokens removed but the new summary is ~${budget.summaryTokens} tokens. ` +
                "Choose a larger range of uncompressed messages or a shorter summary.",
        )
    }
}

export async function applyResolvedRangeCompression(
    ctx: ToolContext,
    searchContext: SearchContext,
    topic: string,
    plans: ResolvedRangeCompression[],
    meta: CompressionToolMeta,
    options: ApplyCompressionOptions = {},
): Promise<AppliedCompression> {
    const notifications: NotificationEntry[] = []
    const preparedPlans: Array<{
        entry: (typeof plans)[number]["entry"]
        selection: (typeof plans)[number]["selection"]
        anchorMessageId: string
        finalSummary: string
        consumedBlockIds: number[]
    }> = []
    let totalCompressedMessages = 0

    for (const plan of plans) {
        // Only automatic background consolidation may replace old summaries
        // outright. A manual tool call must still use placeholders so content is
        // not lost when the model omits a nested summary.
        const replaceSummaries =
            options.requireSavings === true && plan.entry.replaceSummaries === true
        const parsedPlaceholders = replaceSummaries
            ? []
            : parseBlockPlaceholders(plan.entry.summary, ctx.state.idFormat)
        const missingBlockIds = replaceSummaries
            ? []
            : validateSummaryPlaceholders(
                  parsedPlaceholders,
                  plan.selection.requiredBlockIds,
                  plan.selection.startReference,
                  plan.selection.endReference,
                  searchContext.summaryByBlockId,
              )

        const injected = replaceSummaries
            ? {
                  expandedSummary: plan.entry.summary,
                  consumedBlockIds: [...new Set(plan.selection.requiredBlockIds)],
              }
            : injectBlockPlaceholders(
                  plan.entry.summary,
                  parsedPlaceholders,
                  searchContext.summaryByBlockId,
                  plan.selection.startReference,
                  plan.selection.endReference,
              )

        const summaryWithUsers = appendProtectedUserMessages(
            injected.expandedSummary,
            plan.selection,
            searchContext,
            ctx.state,
            ctx.config.compress.protectUserMessages,
        )

        const summaryWithPromptInfo = appendProtectedPromptInfo(
            summaryWithUsers,
            plan.selection,
            searchContext,
            ctx.state,
            ctx.config.compress.protectTags,
        )

        const summaryWithTools = await appendProtectedTools(
            ctx.client,
            ctx.state,
            ctx.config.experimental.allowSubAgents,
            summaryWithPromptInfo,
            plan.selection,
            searchContext,
            ctx.config.compress.protectedTools,
            ctx.config.protectedFilePatterns,
        )

        const completedSummary = replaceSummaries
            ? {
                  expandedSummary: summaryWithTools,
                  consumedBlockIds: injected.consumedBlockIds,
              }
            : appendMissingBlockSummaries(
                  summaryWithTools,
                  missingBlockIds,
                  searchContext.summaryByBlockId,
                  injected.consumedBlockIds,
                  ctx.state.idFormat,
              )

        preparedPlans.push({
            entry: plan.entry,
            selection: plan.selection,
            anchorMessageId: plan.anchorMessageId,
            finalSummary: completedSummary.expandedSummary,
            consumedBlockIds: completedSummary.consumedBlockIds,
        })
    }

    if (options.requireSavings) {
        assertSavings(
            preparedPlans.map((preparedPlan) =>
                rangeBudget(
                    ctx.state,
                    preparedPlan.selection,
                    preparedPlan.entry.startId,
                    preparedPlan.entry.endId,
                    preparedPlan.consumedBlockIds,
                    summaryTokensFor(ctx.state, preparedPlan.finalSummary),
                ),
            ),
        )
    }

    const runId = allocateRunId(ctx.state)

    for (const preparedPlan of preparedPlans) {
        const blockId = allocateBlockId(ctx.state)
        const storedSummary = wrapCompressedSummary(
            blockId,
            preparedPlan.finalSummary,
            ctx.state.idFormat,
        )
        const summaryTokens = countTokens(storedSummary)

        const applied = applyCompressionState(
            ctx.state,
            {
                topic,
                batchTopic: topic,
                startId: preparedPlan.entry.startId,
                endId: preparedPlan.entry.endId,
                mode: "range",
                runId,
                compressMessageId: meta.messageID,
                compressCallId: meta.callID,
                summaryTokens,
            },
            preparedPlan.selection,
            preparedPlan.anchorMessageId,
            blockId,
            storedSummary,
            preparedPlan.consumedBlockIds,
        )

        totalCompressedMessages += applied.messageIds.length

        notifications.push({
            blockId,
            runId,
            summary: preparedPlan.finalSummary,
            summaryTokens,
        })
    }

    return { notifications, totalCompressedMessages }
}

export async function applyResolvedMessageCompression(
    ctx: ToolContext,
    searchContext: SearchContext,
    topic: string,
    plans: ResolvedMessageCompression[],
    meta: CompressionToolMeta,
    options: ApplyCompressionOptions = {},
): Promise<AppliedCompression> {
    const notifications: NotificationEntry[] = []
    const preparedPlans: Array<{
        plan: (typeof plans)[number]
        summaryWithTools: string
    }> = []

    for (const plan of plans) {
        const summaryWithPromptInfo = appendProtectedPromptInfo(
            plan.entry.summary,
            plan.selection,
            searchContext,
            ctx.state,
            ctx.config.compress.protectTags,
        )

        const summaryWithTools = await appendProtectedTools(
            ctx.client,
            ctx.state,
            ctx.config.experimental.allowSubAgents,
            summaryWithPromptInfo,
            plan.selection,
            searchContext,
            ctx.config.compress.protectedTools,
            ctx.config.protectedFilePatterns,
        )

        preparedPlans.push({ plan, summaryWithTools })
    }

    if (options.requireSavings) {
        assertSavings(
            preparedPlans.map(({ plan, summaryWithTools }) =>
                rangeBudget(
                    ctx.state,
                    plan.selection,
                    plan.entry.messageId,
                    plan.entry.messageId,
                    [],
                    summaryTokensFor(ctx.state, summaryWithTools),
                ),
            ),
        )
    }

    const runId = allocateRunId(ctx.state)

    for (const { plan, summaryWithTools } of preparedPlans) {
        const blockId = allocateBlockId(ctx.state)
        const storedSummary = wrapCompressedSummary(blockId, summaryWithTools, ctx.state.idFormat)
        const summaryTokens = countTokens(storedSummary)

        applyCompressionState(
            ctx.state,
            {
                topic: plan.entry.topic,
                batchTopic: topic,
                startId: plan.entry.messageId,
                endId: plan.entry.messageId,
                mode: "message",
                runId,
                compressMessageId: meta.messageID,
                compressCallId: meta.callID,
                summaryTokens,
            },
            plan.selection,
            plan.anchorMessageId,
            blockId,
            storedSummary,
            [],
        )

        notifications.push({
            blockId,
            runId,
            summary: summaryWithTools,
            summaryTokens,
        })
    }

    return { notifications, totalCompressedMessages: notifications.length }
}
