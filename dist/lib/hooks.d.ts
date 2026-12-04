import type { SessionState, WithParts } from "./state";
import type { Logger } from "./logger";
import type { PluginConfig } from "./config";
import { type PromptStore } from "./prompts";
import type { ManualCommandContext } from "./commands/manual";
import { type HostPermissionSnapshot } from "./host-permissions";
export declare function createSystemPromptHandler(state: SessionState, logger: Logger, config: PluginConfig, prompts: PromptStore): (input: {
    sessionID?: string;
    model: {
        limit: {
            context: number;
        };
    };
}, output: {
    system: string[];
}) => Promise<void>;
export declare function createChatMessageTransformHandler(client: any, state: SessionState, logger: Logger, config: PluginConfig, prompts: PromptStore, hostPermissions: HostPermissionSnapshot): (input: {}, output: {
    messages: WithParts[];
}) => Promise<void>;
export interface CommandExecuteOptions {
    /**
     * When this returns true, `/dc` or `/dcp-compress` has been handled without
     * asking the main model to run a foreground compression.
     */
    onManualCompress?: (ctx: ManualCommandContext, focus: string) => Promise<boolean>;
}
export declare function createCommandExecuteHandler(client: any, state: SessionState, logger: Logger, config: PluginConfig, workingDirectory: string, hostPermissions: HostPermissionSnapshot, options?: CommandExecuteOptions): (input: {
    command: string;
    sessionID: string;
    arguments: string;
}, output: {
    parts: any[];
}) => Promise<void>;
export declare function createTextCompleteHandler(): (_input: {
    sessionID: string;
    messageID: string;
    partID: string;
}, output: {
    text: string;
}) => Promise<void>;
export declare function createEventHandler(state: SessionState, logger: Logger): (input: {
    event: any;
}) => Promise<void>;
//# sourceMappingURL=hooks.d.ts.map