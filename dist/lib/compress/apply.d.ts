import type { NotificationEntry } from "./pipeline";
import type { ResolvedMessageCompression, ResolvedRangeCompression, SearchContext, ToolContext } from "./types";
export interface CompressionToolMeta {
    messageID?: string;
    callID?: string;
}
export interface ApplyCompressionOptions {
    /**
     * Reject a batch that would not remove more context than its summaries add.
     * Background compression uses this so a planner mistake cannot silently grow
     * the session. Interactive/manual compression may intentionally trade size for
     * a cleaner summary, so it leaves this off.
     */
    requireSavings?: boolean;
}
export interface AppliedCompression {
    notifications: NotificationEntry[];
    totalCompressedMessages: number;
}
export declare function applyResolvedRangeCompression(ctx: ToolContext, searchContext: SearchContext, topic: string, plans: ResolvedRangeCompression[], meta: CompressionToolMeta, options?: ApplyCompressionOptions): Promise<AppliedCompression>;
export declare function applyResolvedMessageCompression(ctx: ToolContext, searchContext: SearchContext, topic: string, plans: ResolvedMessageCompression[], meta: CompressionToolMeta, options?: ApplyCompressionOptions): Promise<AppliedCompression>;
//# sourceMappingURL=apply.d.ts.map