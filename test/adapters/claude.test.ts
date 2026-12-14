import { describe, expect, it } from "vitest";
import { toClaudeInput } from "../../src/adapters/claude.js";
import { createModerator } from "../../src/index.js";
import { createMockScorer } from "../../src/testing/index.js";

const agents = [
  { id: "alex", name: "Alex", role: "Codebase specialist" },
  { id: "blake", name: "Blake", role: "Observability specialist" },
];
const humans = [{ id: "maya", name: "Maya", role: "Product Manager" }];

async function decideForAlex(messages: Parameters<ReturnType<typeof createModerator>["decide"]>[0]["messages"]) {
  const scorer = createMockScorer(() => ({
    respondent: { agent: 0.92, human: 0.05, none: 0.03 },
    bestAgent: { alex: 0.88, blake: 0.1, none: 0.02 },
  }));
  const moderator = createModerator({ scorer, agents, excludeLastSpeaker: false });
  return moderator.decide({ room: { id: "r1", name: "#eng-checkout" }, humans, messages });
}

describe("ai-moderator/claude (toClaudeInput)", () => {
  it("keeps prompt AsyncIterable open until release() is called and omits session_id on Turn 1 cold start", async () => {
    const turn = await decideForAlex([
      { id: "m1", senderId: "maya", content: "Check PR #418 please" },
    ]);
    const { prompt, message, release } = await toClaudeInput(turn, { mode: "delta" });
    expect(message).not.toBeNull();
    expect(message?.session_id).toBeUndefined();
    expect(message?.parent_tool_use_id).toBeNull();
    expect(message?.message.content).toBe("[Maya (human)]: Check PR #418 please");

    const iter = prompt[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(message);

    // Second .next() must stay pending until release() is invoked
    let resolved = false;
    const secondPromise = iter.next().then((r) => {
      resolved = true;
      return r;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    release();
    const second = await secondPromise;
    expect(second.done).toBe(true);
  });

  it("folds multi-turn full history into a single user bootstrap block on cold start and downgrades assistant files", async () => {
    const turn = await decideForAlex([
      { id: "m1", senderId: "maya", content: "Generate latency chart" },
      {
        id: "m2",
        senderId: "alex",
        content: [
          { type: "text", text: "Here is the chart" },
          { type: "file", mediaType: "image/png", url: "https://example.com/c.png", filename: "c.png" },
        ],
      },
      { id: "m3", senderId: "blake", content: "Spike started at 10:14" },
      { id: "m4", senderId: "maya", content: "Can we revert?" },
    ]);

    const { message, release } = await toClaudeInput(turn, { mode: "full", sessionId: "sess-1" });
    release();
    expect(message).not.toBeNull();
    expect(message?.session_id).toBe("sess-1");
    expect(typeof message?.message.content).toBe("string");
    const text = message!.message.content as string;
    expect(text).toContain("[Maya (human)]: Generate latency chart");
    expect(text).toContain("[Alex (you)]: Here is the chart");
    expect(text).toContain("c.png");
    expect(text).toContain("[Blake (agent)]: Spike started at 10:14");
    expect(text).toContain("[Maya (human)]: Can we revert?");
  });

  it("maps raster images to Anthropic image blocks, PDFs to document blocks, base64-encodes Uint8Array, and degrades SVG/relative URLs", async () => {
    let fetchCalls = 0;
    const turn = await decideForAlex([
      {
        id: "m1",
        senderId: "maya",
        content: [
          {
            type: "file",
            mediaType: "image/png",
            filename: "trace.png",
            fetchData: async () => {
              fetchCalls += 1;
              return new Uint8Array([137, 80, 78, 71]);
            },
          },
          { type: "file", mediaType: "application/pdf", url: "https://example.com/spec.pdf", filename: "spec.pdf" },
          { type: "file", mediaType: "image/svg+xml", url: "https://example.com/arch.svg", filename: "arch.svg" },
          { type: "file", mediaType: "image/png", url: "/local/private.png", filename: "private.png" },
        ],
      },
    ]);

    expect(fetchCalls).toBe(0);
    const { message, release } = await toClaudeInput(turn, { mode: "delta" });
    release();
    expect(fetchCalls).toBe(1);
    expect(Array.isArray(message?.message.content)).toBe(true);
    const blocks = message!.message.content as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: "text", text: "[Maya (human)]:" });
    expect(blocks[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    expect(blocks[2]).toEqual({ type: "document", source: { type: "url", url: "https://example.com/spec.pdf" } });
    expect(JSON.stringify(blocks[3])).toContain("arch.svg");
    expect(JSON.stringify(blocks[4])).toContain("private.png");
  });

  it("handles delta self-replay immunity and empty delta cleanly", async () => {
    const turn = await decideForAlex([
      { id: "m1", senderId: "maya", content: "Check PR #418" },
      { id: "m2", senderId: "alex", content: "Found NPE." },
      { id: "m3", senderId: "blake", content: "Confirmed." },
    ]);

    const { message, release } = await toClaudeInput(turn, { mode: "delta", sinceMessageId: "m1" });
    release();
    expect(message?.message.content).toBe("[Blake (agent)]: Confirmed.");

    const empty = await toClaudeInput(turn, { mode: "delta", sinceMessageId: "m3" });
    expect(empty.message).toBeNull();
    const collected: unknown[] = [];
    for await (const item of empty.prompt) collected.push(item);
    expect(collected).toEqual([]);
    empty.release();
  });
});
