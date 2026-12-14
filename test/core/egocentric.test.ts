import { describe, expect, it } from "vitest";
import {
  agentRoomSummary,
  buildEgocentricMessages,
  createModerator,
  type AgentParticipant,
  type HumanParticipant,
  type RoomContext,
  type RoomMessage,
} from "../../src/index.js";
import { createMockScorer } from "../../src/testing/index.js";

const room: RoomContext = { id: "r1", name: "#eng-checkout", description: "Checkout reliability" };
const agents: AgentParticipant[] = [
  { id: "alex", name: "Alex", role: "Codebase specialist" },
  { id: "blake", name: "Blake", role: "Observability specialist" },
];
const humans: HumanParticipant[] = [
  { id: "maya", name: "Maya", role: "Product Manager" },
  { id: "noah", name: "Noah", role: "Backend Engineer" },
];

describe("buildEgocentricMessages (Format B)", () => {
  it("coalesces consecutive non-self messages into attributed user blocks and keeps own turns raw assistant", () => {
    const messages: RoomMessage[] = [
      { id: "m1", senderId: "maya", content: "Checkout 500s are spiking." },
      { id: "m2", senderId: "noah", content: "Started right around 10:14." },
      { id: "m3", senderId: "blake", content: "Datadog traces confirm NPE in tax-calc." },
      { id: "m4", senderId: "alex", content: "Looking at PR #418 now." },
      { id: "m5", senderId: "maya", content: "Should we roll back?" },
    ];

    const out = buildEgocentricMessages({ room, agents, humans, messages, agentId: "alex" });
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({
      id: "ego:r1:alex:m1..m3",
      role: "user",
      content: [
        "[Maya (human)]: Checkout 500s are spiking.",
        "[Noah (human)]: Started right around 10:14.",
        "[Blake (agent)]: Datadog traces confirm NPE in tax-calc.",
      ].join("\n"),
    });
    expect(out[1]).toEqual({
      id: "m4",
      role: "assistant",
      content: "Looking at PR #418 now.",
    });
    expect(out[2]).toEqual({
      id: "ego:r1:alex:m5..m5",
      role: "user",
      content: "[Maya (human)]: Should we roll back?",
    });
  });

  it("produces deterministic IDs across identical retries", () => {
    const messages: RoomMessage[] = [
      { id: "m1", senderId: "maya", content: "Hello" },
      { id: "m2", senderId: "noah", content: "World" },
    ];
    const a = buildEgocentricMessages({ room, agents, humans, messages, agentId: "alex" });
    const b = buildEgocentricMessages({ room, agents, humans, messages, agentId: "alex" });
    expect(a).toEqual(b);
  });

  it("preserves append-only prefix-cache stability across turns even past moderator windowSize", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.9, blake: 0.05, none: 0.05 },
    }));
    const moderator = createModerator({ scorer, agents, windowSize: 4, excludeLastSpeaker: false });

    const history: RoomMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      history.push({ id: `h${i}`, senderId: "maya", content: `Question ${i}` });
      history.push({ id: `a${i}`, senderId: "alex", content: `Answer ${i}` });
    }
    history.push({ id: "h11", senderId: "maya", content: "Question 11" });

    const turn1 = await moderator.decide({ room, humans, messages: history });
    const ego1 = turn1.toEgocentricMessages();
    // Scorer only saw windowSize (4), but onward egocentric history has all 21 messages
    expect(scorer.calls[0]?.messages).toHaveLength(4);
    expect(ego1).toHaveLength(21);

    const history2: RoomMessage[] = [
      ...history,
      { id: "a11", senderId: "alex", content: "Answer 11" },
      { id: "h12", senderId: "noah", content: "Follow-up 12" },
    ];
    const turn2 = await moderator.decide({ room, humans, messages: history2 });
    const ego2 = turn2.toEgocentricMessages();

    expect(ego2.length).toBe(ego1.length + 2);
    for (let i = 0; i < ego1.length; i++) {
      expect(ego2[i]).toEqual(ego1[i]);
    }
  });

  it("delta mode slices strictly after max(sinceMessageId, own last message) — zero self-replay", () => {
    const messages: RoomMessage[] = [
      { id: "m1", senderId: "maya", content: "Check PR #418" },
      { id: "m2", senderId: "alex", content: "Looks broken." },
      { id: "m3", senderId: "blake", content: "Confirmed rollback." },
      { id: "m4", senderId: "maya", content: "Great, thanks." },
    ];

    // Even if caller passes pre-reply m1 as sinceMessageId, alex's own m2 is NOT replayed
    const delta = buildEgocentricMessages({
      room,
      agents,
      humans,
      messages,
      agentId: "alex",
      mode: "delta",
      sinceMessageId: "m1",
    });
    expect(delta).toHaveLength(1);
    expect(delta[0]?.role).toBe("user");
    expect(delta[0]?.content).toBe(
      "[Blake (agent)]: Confirmed rollback.\n[Maya (human)]: Great, thanks.",
    );

    // Silent defer cursor at m3 -> only m4 returned
    const afterDefer = buildEgocentricMessages({
      room,
      agents,
      humans,
      messages,
      agentId: "alex",
      mode: "delta",
      sinceMessageId: "m3",
    });
    expect(afterDefer).toHaveLength(1);
    expect(afterDefer[0]?.content).toBe("[Maya (human)]: Great, thanks.");

    // Cursor at HEAD -> empty array
    const atHead = buildEgocentricMessages({
      room,
      agents,
      humans,
      messages,
      agentId: "alex",
      mode: "delta",
      sinceMessageId: "m4",
    });
    expect(atHead).toEqual([]);
  });

  it("delta mode with sinceMessageId preserves concurrent human messages that landed mid-generation without replaying self", () => {
    const messages: RoomMessage[] = [
      { id: "m1", senderId: "maya", content: "Check PR #418" },
      { id: "m2", senderId: "noah", content: "Also check staging migrations" }, // landed while alex was generating
      { id: "m3", senderId: "alex", content: "PR #418 has an NPE." }, // alex's reply
      { id: "m4", senderId: "maya", content: "Thanks, any word on staging?" },
    ];
    const delta = buildEgocentricMessages({
      room,
      agents,
      humans,
      messages,
      agentId: "alex",
      mode: "delta",
      sinceMessageId: "m1",
    });
    expect(delta).toHaveLength(1);
    expect(delta[0]?.role).toBe("user");
    expect(delta[0]?.content).toBe(
      "[Noah (human)]: Also check staging migrations\n[Maya (human)]: Thanks, any word on staging?",
    );
  });

  it("includes replyToId speaker label when target exists earlier in transcript", () => {
    const messages: RoomMessage[] = [
      { id: "m1", senderId: "alex", content: "Should I revert PR #418?" },
      { id: "m2", senderId: "noah", content: "Unrelated question about staging." },
      { id: "m3", senderId: "maya", content: "Yes, do it.", replyToId: "m1" },
    ];
    const out = buildEgocentricMessages({ room, agents, humans, messages, agentId: "alex" });
    expect(out[1]?.content).toContain("[Maya (human), replying to Alex]: Yes, do it.");
  });

  it("attributes attachment-only user messages with a preceding text part", () => {
    const messages: RoomMessage[] = [
      {
        id: "m1",
        senderId: "maya",
        content: [{ type: "file", mediaType: "image/png", url: "https://example.com/err.png", filename: "err.png" }],
      },
    ];
    const out = buildEgocentricMessages({ room, agents, humans, messages, agentId: "alex" });
    expect(out).toHaveLength(1);
    expect(Array.isArray(out[0]?.content)).toBe(true);
    const parts = out[0]!.content as Array<{ type: string; text?: string; filename?: string }>;
    expect(parts[0]).toEqual({ type: "text", text: "[Maya (human)]:" });
    expect(parts[1]?.type).toBe("file");
    expect(parts[1]?.filename).toBe("err.png");
  });

  it("agentRoomSummary formats room and other participants cleanly", () => {
    const summary = agentRoomSummary(room, { agents, humans }, agents[0]!);
    expect(summary).toContain("#eng-checkout");
    expect(summary).toContain("Alex");
    expect(summary).toContain("Maya (human, Product Manager)");
    expect(summary).toContain("Blake (agent, Observability specialist)");
  });
});
