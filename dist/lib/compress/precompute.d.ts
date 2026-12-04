import type { PluginConfig } from "../config";
import type { CompressionMode, WithParts } from "../state";
import type { CompressMessageEntry, CompressRangeEntry, SearchContext, ToolContext } from "./types";
export interface BackgroundCompressionPlan {
    sessionID: string;
    mode: CompressionMode;
    topic: string;
    /** Explicit user request: bypass automatic background gating. */
    manual?: boolean;
    /** Optional focus supplied to `/dc` or `/dcp-compress`. */
    focus?: string;
    modelKey?: string;
    firstMessageId?: string;
    lastMessageId?: string;
    createdAt: number;
    status: "running" | "ready" | "failed";
    entries?: CompressRangeEntry[] | CompressMessageEntry[];
    error?: string;
    failures: number;
    retryAt?: number;
    /** Aborts an in-flight planner request when foreground compression takes over. */
    abortController?: AbortController;
}
export interface StartBackgroundCompressionInput {
    ctx: ToolContext;
    sessionID: string;
    messages: WithParts[];
    searchContext: SearchContext;
    modelKey?: string;
    currentTokens: number;
    /** Explicit user request from `/dc` or `/dcp-compress`; ignores automatic thresholds and manual mode. */
    manual?: boolean;
    topic?: string;
    focus?: string;
    /** Called in the background as soon as the plan is ready, so it can be applied while idle. */
    onReady?: () => void;
}
export declare function backgroundCompressionEnabled(config: PluginConfig): boolean;
/**
 * Explicit foreground compression wins over speculative background work.
 * Abort the in-flight planner so it stops competing for the provider and delete
 * the plan so a late result cannot be applied after the foreground pass.
 */
export declare function cancelBackgroundCompression(sessionID: string): void;
export declare function beginForegroundCompression(sessionID: string): void;
export declare function endForegroundCompression(sessionID: string): void;
export declare function foregroundCompressionActive(sessionID: string): boolean;
export interface BackgroundCompressionSnapshot {
    status: "idle" | "running" | "ready" | "failed";
    manual?: boolean;
    failures?: number;
    error?: string;
    /** Token count at which background planning starts for this session. */
    startsAt?: number;
    /** Current provider-reported context usage. */
    currentTokens?: number;
}
export declare function backgroundCompressionStatus(sessionID: string): BackgroundCompressionSnapshot;
/**
 * A manual `/dc` or `/dcp-compress` plan is allowed to apply even when manual mode is on,
 * because the user explicitly asked for this compression.
 */
export declare function backgroundCompressionIsManual(sessionID: string): boolean;
/**
 * A ready plan can still fail when it is applied (for example because it would
 * not remove more context than its summaries add). Keep a failed entry so the
 * next idle turn does not immediately repeat the same deterministic mistake.
 */
export declare function recordBackgroundCompressionFailure(sessionID: string, mode: CompressionMode, error: string, failedPlan?: BackgroundCompressionPlan): void;
export declare function startBackgroundCompression(input: StartBackgroundCompressionInput): boolean;
export declare function takeBackgroundCompressionPlan(sessionID: string): BackgroundCompressionPlan | undefined;
export declare function discardBackgroundCompressionPlan(sessionID: string): void;
export declare function isBackgroundCompressionPlanCurrent(plan: BackgroundCompressionPlan, messages: WithParts[], modelKey: string | undefined): boolean;
//# sourceMappingURL=precompute.d.ts.map