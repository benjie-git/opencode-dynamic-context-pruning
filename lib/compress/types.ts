import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { PromptStore } from "../prompts/store"
import type { CompressionBlock, CompressionMode, SessionState, WithParts } from "../state"

export interface PlannerRuntimeInput {
    prompt: string
    sessionID: string
    state: SessionState
    /** Raw history for the plan, used to recover the session model after a restart. */
    messages?: WithParts[]
    signal?: AbortSignal
    /**
     * Background compaction: append the prompt to the live session context instead
     * of running a standalone request, so the conversation prefix can hit the
     * provider's prompt cache.
     */
    useSessionContext?: boolean
}

export type PlannerRuntime = (input: PlannerRuntimeInput) => Promise<string>

export interface ToolContext {
    client: any
    state: SessionState
    logger: Logger
    config: PluginConfig
    prompts: PromptStore
    planner?: PlannerRuntime
}

export interface CompressRangeEntry {
    startId: string
    endId: string
    summary: string
    /**
     * Internal: the summary replaces the consumed block summaries instead of
     * embedding them as placeholders. Used by automatic consolidation.
     */
    replaceSummaries?: boolean
}

export interface CompressRangeToolArgs {
    topic: string
    content: CompressRangeEntry[]
    focus?: string
}

export interface CompressMessageEntry {
    messageId: string
    topic: string
    summary: string
}

export interface CompressMessageToolArgs {
    topic: string
    content: CompressMessageEntry[]
    focus?: string
}

export interface BoundaryReference {
    kind: "message" | "compressed-block"
    rawIndex: number
    messageId?: string
    blockId?: number
    anchorMessageId?: string
}

export interface SearchContext {
    rawMessages: WithParts[]
    rawMessagesById: Map<string, WithParts>
    rawIndexById: Map<string, number>
    summaryByBlockId: Map<number, CompressionBlock>
}

export interface SelectionResolution {
    startReference: BoundaryReference
    endReference: BoundaryReference
    messageIds: string[]
    messageTokenById: Map<string, number>
    toolIds: string[]
    requiredBlockIds: number[]
}

export interface ResolvedMessageCompression {
    entry: CompressMessageEntry
    selection: SelectionResolution
    anchorMessageId: string
}

export interface ResolvedRangeCompression {
    index: number
    entry: CompressRangeEntry
    selection: SelectionResolution
    anchorMessageId: string
}

export interface ResolvedMessageCompressionsResult {
    plans: ResolvedMessageCompression[]
    skippedIssues: string[]
    skippedCount: number
}

export interface ParsedBlockPlaceholder {
    raw: string
    blockId: number
    startIndex: number
    endIndex: number
}

export interface InjectedSummaryResult {
    expandedSummary: string
    consumedBlockIds: number[]
}

export interface AppliedCompressionResult {
    compressedTokens: number
    messageIds: string[]
    newlyCompressedMessageIds: string[]
    newlyCompressedToolIds: string[]
}

export interface CompressionStateInput {
    topic: string
    batchTopic: string
    startId: string
    endId: string
    mode: CompressionMode
    runId: number
    compressMessageId?: string
    compressCallId?: string
    summaryTokens: number
}
