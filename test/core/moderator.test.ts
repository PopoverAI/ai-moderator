import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGatewayScorer,
  createModerator,
  type AgentParticipant,
  type DebounceStore,
  type HumanParticipant,
  type RoomContext,
  type RoomMessage,
} from "../../src/index.js";
import { createMockScorer } from "../../src/testing/index.js";

const room: RoomContext = { id: "room-1", name: "#eng-checkout" };
const alex: AgentParticipant = { id: "alex", name: "Alex", role: "Codebase specialist" };
const blake: AgentParticipant = { id: "blake", name: "Blake", role: "Observability specialist" };
const casey: AgentParticipant = { id: "casey", name: "Casey", role: "Incident tracker" };
const maya: HumanParticipant = { id: "maya", name: "Maya", role: "Product Manager" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createModerator", () => {
  it("throws synchronously if neither model nor scorer is provided", () => {
    expect(() => createModerator({ agents: [alex] })).toThrow();
  });

  it("excludes lastSpeaker when agent and short-circuits M:1 rooms with 0 scorer calls", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.99, human: 0.0, none: 0.01 },
      bestAgent: { alex: 0.99, none: 0.01 },
    }));
    const moderator = createModerator({ scorer, agents: [alex] });

    const res = await moderator.decide({
      room,
      messages: [
        { id: "m1", senderId: "maya", content: "Check PR #418" },
        { id: "m2", senderId: "alex", content: "Done." },
      ],
    });
    expect(res.callOn).toBeNull();
    expect(res.skipReason).toBe("quiet");
    expect(res.lastMessageId).toBe("m2");
    expect(scorer.calls).toHaveLength(0);
  });

  it("enforces maxConsecutiveAgentTurns circuit breaker (default 10, custom, and null disable)", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.95, human: 0.03, none: 0.02 },
      bestAgent: { alex: 0.5, blake: 0.45, none: 0.05 },
    }));

    const tenAgentTurns: RoomMessage[] = [
      { id: "h0", senderId: "maya", content: "Start" },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `a${i}`,
        senderId: i % 2 === 0 ? "alex" : "blake",
        content: `Agent turn ${i}`,
      })),
    ];

    const defaultMod = createModerator({ scorer, agents: [alex, blake] });
    const capped = await defaultMod.decide({ room, messages: tenAgentTurns });
    expect(capped.callOn).toBeNull();
    expect(capped.skipReason).toBe("capped");
    expect(scorer.calls).toHaveLength(0);

    const unlimitedMod = createModerator({
      scorer,
      agents: [alex, blake],
      maxConsecutiveAgentTurns: null,
    });
    const uncapped = await unlimitedMod.decide({ room, messages: tenAgentTurns });
    expect(uncapped.callOn?.id).toBe("alex");
    expect(scorer.calls).toHaveLength(1);
  });

  it("gates on P(respondent=agent) >= threshold AND selectionProbability > bestAgent.none (supports ties)", async () => {
    // 3-agent tie on open prompt: P(agent)=0.85, each agent 0.33, none=0.01 -> should pass 0.5 threshold!
    const tieScorer = createMockScorer(() => ({
      respondent: { agent: 0.85, human: 0.1, none: 0.05 },
      bestAgent: { alex: 0.33, blake: 0.34, casey: 0.32, none: 0.01 },
    }));
    const mod1 = createModerator({ scorer: tieScorer, agents: [alex, blake, casey] });
    const res1 = await mod1.decide({
      room,
      messages: [{ id: "m1", senderId: "maya", content: "What are our Q3 risks?" }],
    });
    expect(res1.callOn?.id).toBe("blake");
    expect(res1.ranked.map((r) => r.agent.id)).toEqual(["blake", "alex", "casey"]);
    expect(res1.ranked.every((r) => r.eligible)).toBe(true);

    // P(agent)=0.62, but best_agent prefers none (0.51) over top agent (0.27) -> quiet!
    const noneWinsScorer = createMockScorer(() => ({
      respondent: { agent: 0.62, human: 0.26, none: 0.12 },
      bestAgent: { alex: 0.27, blake: 0.22, none: 0.51 },
    }));
    const mod2 = createModerator({ scorer: noneWinsScorer, agents: [alex, blake] });
    const res2 = await mod2.decide({
      room,
      messages: [{ id: "m1", senderId: "maya", content: "Cool." }],
    });
    expect(res2.callOn).toBeNull();
    expect(res2.skipReason).toBe("quiet");
    expect(res2.ranked.every((r) => !r.eligible)).toBe(true);
  });

  it("respects per-agent threshold overrides and falls through to next eligible candidate", async () => {
    const quietAlex: AgentParticipant = { ...alex, threshold: 0.9 };
    const eagerBlake: AgentParticipant = { ...blake, threshold: 0.4 };
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.6, human: 0.3, none: 0.1 },
      bestAgent: { alex: 0.55, blake: 0.35, none: 0.1 },
    }));
    const mod = createModerator({ scorer, agents: [quietAlex, eagerBlake] });
    const res = await mod.decide({
      room,
      messages: [{ id: "m1", senderId: "maya", content: "Checkout feels slow" }],
    });
    expect(res.ranked[0]?.agent.id).toBe("alex");
    expect(res.ranked[0]?.eligible).toBe(false);
    expect(res.callOn?.id).toBe("blake");
  });

  it("auto-infers humans from messages while excluding system senders and preserving silent explicit humans", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.1, human: 0.8, none: 0.1 },
      bestAgent: { alex: 0.1, none: 0.9 },
    }));
    const mod = createModerator({ scorer, agents: [alex] });
    await mod.decide({
      room,
      humans: [maya], // silent human with role
      messages: [
        { id: "m1", senderId: "dd-alert", sender: { name: "Datadog", kind: "system" }, content: "p99 > 2s" },
        { id: "m2", senderId: "u_noah", sender: { name: "Noah", kind: "human" }, content: "Looking into it" },
      ],
    });
    const passedHumans = scorer.calls[0]?.humans ?? [];
    expect(passedHumans.map((h) => h.id)).toEqual(["maya", "u_noah"]);
    expect(passedHumans.find((h) => h.id === "u_noah")?.name).toBe("Noah");
  });

  it("never invokes lazy MessagePart.fetchData() during decide()", async () => {
    const fetchData = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.9, none: 0.1 },
    }));
    const mod = createModerator({ scorer, agents: [alex] });

    const res = await mod.decide({
      room,
      messages: [
        {
          id: "m1",
          senderId: "maya",
          content: [{ type: "file", mediaType: "image/png", filename: "err.png", fetchData }],
        },
      ],
    });
    expect(res.callOn?.id).toBe("alex");
    expect(fetchData).toHaveBeenCalledTimes(0);
  });

  it("debounces rapid human bursts, supersedes earlier calls, and evaluates agent handoff immediately in calm room", async () => {
    vi.useFakeTimers();
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.8, blake: 0.15, none: 0.05 },
    }));
    const mod = createModerator({ scorer, agents: [alex, blake], debounceMs: 500 });

    const m1: RoomMessage = { id: "m1", senderId: "maya", content: "hey" };
    const m2: RoomMessage = { id: "m2", senderId: "maya", content: "check kyoto flights" };
    const m3: RoomMessage = { id: "m3", senderId: "maya", content: "for May?" };

    const p1 = mod.decide({ room, messages: [m1] });
    await vi.advanceTimersByTimeAsync(200);
    const p2 = mod.decide({ room, messages: [m1, m2] });
    await vi.advanceTimersByTimeAsync(200);
    const p3 = mod.decide({ room, messages: [m1, m2, m3] });

    await vi.advanceTimersByTimeAsync(500);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1.callOn).toBeNull();
    expect(r1.skipReason).toBe("superseded");
    expect(r2.callOn).toBeNull();
    expect(r2.skipReason).toBe("superseded");
    expect(r3.callOn?.id).toBe("alex");
    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0]?.messages).toHaveLength(3);

    // Agent turn in calm room evaluates immediately (0ms delay)
    const pAgent = mod.decide({
      room,
      messages: [m1, m2, m3, { id: "m4", senderId: "alex", content: "Found flights, Blake check prices." }],
    });
    const rAgent = await pAgent;
    expect(rAgent.callOn?.id).toBe("blake");
    expect(scorer.calls).toHaveLength(2);
  });

  it("prevents agent handoff from killing an active human debounce window", async () => {
    vi.useFakeTimers();
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.45, blake: 0.5, none: 0.05 },
    }));
    const mod = createModerator({ scorer, agents: [alex, blake], debounceMs: 600 });

    // Human starts bursting
    const pHuman = mod.decide({
      room,
      messages: [{ id: "m1", senderId: "maya", content: "Wait hold on" }],
    });
    await vi.advanceTimersByTimeAsync(200);

    // Agent finishes mid-human-burst and triggers handoff check -> must NOT supersede human
    const rAgent = await mod.decide({
      room,
      messages: [
        { id: "m1", senderId: "maya", content: "Wait hold on" },
        { id: "m2", senderId: "alex", content: "Earlier reply landed" },
      ],
    });
    expect(rAgent.callOn).toBeNull();
    expect(rAgent.skipReason).toBe("superseded");
    expect(scorer.calls).toHaveLength(0);

    // Human debounce completes cleanly
    await vi.advanceTimersByTimeAsync(450);
    const rHuman = await pHuman;
    expect(rHuman.callOn?.id).toBe("blake");
    expect(scorer.calls).toHaveLength(1);
  });

  it("supports custom DebounceStore and isolates afterDecision errors", async () => {
    vi.useFakeTimers();
    const state = new Map<string, { epoch: number; activeUntil: number }>();
    const bumpSpy = vi.fn(async (roomId: string, activeUntil: number) => {
      const next = (state.get(roomId)?.epoch ?? 0) + 1;
      state.set(roomId, { epoch: next, activeUntil });
      return next;
    });
    const store: DebounceStore = {
      bump: bumpSpy,
      get: async (roomId) => state.get(roomId) ?? null,
    };

    const afterSpy = vi.fn(async () => {
      throw new Error("telemetry outage");
    });
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.9, none: 0.1 },
    }));
    const mod = createModerator({
      scorer,
      agents: [alex],
      debounceMs: 100,
      debounceStore: store,
      afterDecision: afterSpy,
    });

    const p = mod.decide({ room, messages: [{ id: "m1", senderId: "maya", content: "hi" }] });
    await vi.advanceTimersByTimeAsync(100);
    const res = await p;
    expect(res.callOn?.id).toBe("alex");
    expect(bumpSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(afterSpy).toHaveBeenCalledTimes(1);
  });

  it("createGatewayScorer sends unified 3-way respondent + best_agent payload without calling fetchData()", async () => {
    const fetchData = vi.fn(async () => new Uint8Array([9, 9]));
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("baseten/bison-1");
      expect(body.input).toContain("Channel: #eng-checkout");
      expect(body.input).toContain("[attached: trace.png (image/png)]");
      expect(body.input).toContain("Maya (replying to Alex): What broke here?");
      expect(body.questions).toHaveLength(2);
      expect(body.questions[0].name).toBe("respondent");
      expect(body.questions[1].name).toBe("best_agent");
      return new Response(
        JSON.stringify({
          answers: [
            {
              name: "respondent",
              probabilities: [
                { value: "agent", probability: 0.88 },
                { value: "human", probability: 0.08 },
                { value: "none", probability: 0.04 },
              ],
            },
            {
              name: "best_agent",
              probabilities: [
                { value: "alex", probability: 0.91 },
                { value: "none", probability: 0.09 },
              ],
            },
          ],
          provider_metadata: { gateway: { cost: "0.00004" } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const scorer = createGatewayScorer({ model: "baseten/bison-1", apiKey: "test-key" });
    const scores = await scorer.score({
      room,
      humans: [maya],
      agents: [alex],
      eligibleAgents: [alex],
      messages: [
        { id: "m0", senderId: "alex", content: "Want me to check?" },
        {
          id: "m1",
          senderId: "maya",
          replyToId: "m0",
          content: [
            { type: "text", text: "What broke here?" },
            { type: "file", mediaType: "image/png", filename: "trace.png", fetchData },
          ],
        },
      ],
    });

    expect(fetchData).toHaveBeenCalledTimes(0);
    expect(scores.respondent.agent).toBe(0.88);
    expect(scores.bestAgent.alex).toBe(0.91);
    expect(scores.costUsd).toBeCloseTo(0.00004);
  });
});
