import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createSessionState, type WithParts } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import { buildSearchContext } from "../lib/compress/search"
import { applyResolvedRangeCompression } from "../lib/compress/apply"
import { resolveRanges } from "../lib/compress/range-utils"
import { planAutoRangeCompression } from "../lib/compress/planner"
import { Logger } from "../lib/logger"
import type { PluginConfig } from "../lib/config"

process.env.XDG_DATA_HOME = join(tmpdir(), `opencode-dcp-savings-data-${process.pid}`)
process.env.XDG_CONFIG_HOME = join(tmpdir(), `opencode-dcp-savings-config-${process.pid}`)
mkdirSync(process.env.XDG_DATA_HOME, { recursive: true })
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true })

const sessionID = "ses-compress-savings"

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: true, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            summaryBuffer: true,
            background: { enabled: true, lead: "15%" },
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }
}

function setup() {
    const longText = "The quick brown fox jumps over the lazy dog. ".repeat(240)
    const raw = [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: longText }],
        },
        {
            info: { id: "msg-assistant-1", role: "assistant", sessionID, time: { created: 2 } },
            parts: [{ type: "text", text: "A short response." }],
        },
        {
            info: {
                id: "msg-user-2",
                role: "user",
                sessionID,
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 3 },
            },
            parts: [{ type: "text", text: "Continue" }],
        },
    ] as unknown as WithParts[]

    const state = createSessionState()
    assignMessageRefs(state, raw)
    const ctx = {
        client: {},
        state,
        logger: new Logger(false),
        config: buildConfig(),
        prompts: { reload() {}, getRuntimePrompts: () => ({}) },
    }
    const startId = state.messageIds.byRawId.get("msg-user-1")!
    const endId = state.messageIds.byRawId.get("msg-assistant-1")!
    const searchContext = buildSearchContext(state, raw)

    return { raw, state, ctx, startId, endId, searchContext }
}

test("background compression rejects a summary that is larger than the context it removes", async () => {
    const { state, ctx, startId, endId, searchContext } = setup()
    const resolved = resolveRanges(
        {
            topic: "No-savings range",
            content: [
                {
                    startId,
                    endId,
                    summary: "The quick brown fox jumps over the lazy dog. ".repeat(600),
                },
            ],
        },
        searchContext,
        state,
    )

    await assert.rejects(
        () =>
            applyResolvedRangeCompression(
                ctx as never,
                searchContext,
                "No-savings range",
                resolved,
                {},
                { requireSavings: true },
            ),
        /would not reduce context/,
    )
    assert.equal(state.prune.messages.activeBlockIds.size, 0)
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("a range inside an existing block consumes the whole block instead of overlapping it", async () => {
    const { raw, state, ctx, startId, endId, searchContext } = setup()
    const resolved = resolveRanges(
        {
            topic: "Initial compression",
            content: [{ startId, endId, summary: "Initial summary." }],
        },
        searchContext,
        state,
    )
    const applied = await applyResolvedRangeCompression(
        ctx as never,
        searchContext,
        "Initial compression",
        resolved,
        {},
    )
    const blockId = applied.notifications[0]!.blockId

    const after = buildSearchContext(state, raw)
    const assistantId = state.messageIds.byRawId.get("msg-assistant-1")!
    const nested = resolveRanges(
        {
            topic: "Nested range",
            content: [{ startId: assistantId, endId: assistantId, summary: "Nested summary." }],
        },
        after,
        state,
    )

    assert.deepEqual(nested[0]?.selection.requiredBlockIds, [blockId])
})

test("automatic planning consolidates oversized active summaries into one shorter block", async () => {
    const { raw, state, ctx, startId, endId, searchContext } = setup()
    const initial = resolveRanges(
        {
            topic: "Oversized history",
            content: [
                {
                    startId,
                    endId,
                    summary: "Prior detail. ".repeat(3000),
                },
            ],
        },
        searchContext,
        state,
    )
    const first = await applyResolvedRangeCompression(
        ctx as never,
        searchContext,
        "Oversized history",
        initial,
        {},
    )
    const oldBlockId = first.notifications[0]!.blockId
    const oldSummaryTokens = state.prune.messages.blocksById.get(oldBlockId)?.summaryTokens ?? 0

    let prompt = ""
    const consolidated = await planAutoRangeCompression(
        {
            ...ctx,
            planner: async ({ prompt: plannerPrompt }: { prompt: string }) => {
                prompt = plannerPrompt
                return JSON.stringify({ summary: "Short consolidated summary." })
            },
        } as never,
        sessionID,
        "Automatic compression",
        undefined,
        buildSearchContext(state, raw),
    )

    assert.equal(consolidated.length, 1)
    assert.equal(consolidated[0]?.replaceSummaries, true)
    assert.match(prompt, /consolidating already-compressed sections/i)

    const applied = await applyResolvedRangeCompression(
        ctx as never,
        buildSearchContext(state, raw),
        "Automatic compression",
        resolveRanges(
            { topic: "Automatic compression", content: consolidated },
            buildSearchContext(state, raw),
            state,
        ),
        {},
        { requireSavings: true },
    )

    assert.equal(applied.notifications.length, 1)
    assert.equal(state.prune.messages.activeBlockIds.size, 1)
    const newBlock = state.prune.messages.blocksById.get(applied.notifications[0]!.blockId)
    assert.equal(newBlock?.consumedBlockIds.includes(oldBlockId), true)
    assert.ok((newBlock?.summaryTokens ?? 0) < oldSummaryTokens)
})

test("background compression applies a summary that removes more context than it adds", async () => {
    const { state, ctx, startId, endId, searchContext } = setup()
    const resolved = resolveRanges(
        {
            topic: "Profitable range",
            content: [
                {
                    startId,
                    endId,
                    summary: "The user asked about the release flow and the assistant replied.",
                },
            ],
        },
        searchContext,
        state,
    )

    const applied = await applyResolvedRangeCompression(
        ctx as never,
        searchContext,
        "Profitable range",
        resolved,
        {},
        { requireSavings: true },
    )

    assert.equal(applied.notifications.length, 1)
    const block = state.prune.messages.blocksById.get(applied.notifications[0]!.blockId)
    assert.equal(block?.active, true)
    assert.ok((block?.compressedTokens ?? 0) > (block?.summaryTokens ?? 0))
})
