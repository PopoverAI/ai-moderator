import { createModerator } from "../moderator.js";
import type {
  AgentParticipant,
  DecisionScorer,
  DecisionScores,
  EgocentricMessagesOptions,
  HumanParticipant,
  ModerationResult,
  RoomContext,
  RoomMessage,
  ScorerInput,
} from "../types.js";

export interface TestRunner {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => void | Promise<void>): void;
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`Conformance assertion failed: ${message}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Conformance assertion failed: ${message}`);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  if (a instanceof URL && b instanceof URL) return a.href === b.href;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!deepEqual(aObj[k], bObj[k])) return false;
    }
    return true;
  }
  return false;
}

export interface MockScorer extends DecisionScorer {
  calls: ScorerInput[];
}

export function createMockScorer(
  fn: (
    input: ScorerInput,
    opts?: { signal?: AbortSignal },
  ) => Partial<DecisionScores> | Promise<Partial<DecisionScores>>,
): MockScorer {
  const calls: ScorerInput[] = [];
  return {
    calls,
    async score(input, opts) {
      calls.push(input);
      const partial = await fn(input, opts);
      const bestAgent: Record<string, number> & { none: number } = {
        none: 0.05,
        ...(partial.bestAgent ?? {}),
      };
      return {
        respondent: partial.respondent ?? { agent: 0.9, human: 0.05, none: 0.05 },
        bestAgent,
        model: partial.model ?? "mock/decision-1",
        latencyMs: partial.latencyMs ?? 12,
        costUsd: partial.costUsd ?? 0,
      };
    },
  };
}

export interface InboundAdapterSuiteOptions<TRaw> {
  name: string;
  runner: TestRunner;
  convert: (raw: TRaw) => Promise<RoomMessage[]> | RoomMessage[];
  fixtures: {
    /** Two+ messages (may be stored newest-first upstream) that must emerge oldest-first as [firstId, secondId]. */
    chronological: { raw: TRaw; expectedIds: string[] };
    /** Message containing text + a file attachment with an optional lazy `fetchData` spy. */
    withLazyFile: { raw: TRaw; wasFetchCalled: () => boolean; expectedMediaType: string };
    /** Optional fixture with private tool-call / reasoning parts that must be stripped. */
    withPrivateToolParts?: { raw: TRaw; forbiddenText: string; keptText: string };
    /** Message from an unrostered or system sender. */
    withSystemOrUnrosteredSender: { raw: TRaw; expectedSenderId: string };
    /** Optional fixture with reply-to metadata. */
    withReplyTo?: { raw: TRaw; expectedReplyToId: string };
  };
}

export function runInboundAdapterSuite<TRaw>(opts: InboundAdapterSuiteOptions<TRaw>): void {
  const { name, runner, convert, fixtures } = opts;

  runner.describe(`${name} — inbound conformance`, () => {
    runner.it("preserves chronological oldest-first message ordering", async () => {
      const msgs = await convert(fixtures.chronological.raw);
      const ids = msgs.map((m) => m.id);
      assert(
        deepEqual(ids, fixtures.chronological.expectedIds),
        `expected ids ${JSON.stringify(fixtures.chronological.expectedIds)}, got ${JSON.stringify(ids)}`,
      );
    });

    runner.it("preserves file attachments without eagerly calling fetchData()", async () => {
      const msgs = await convert(fixtures.withLazyFile.raw);
      assert(
        !fixtures.withLazyFile.wasFetchCalled(),
        "inbound adapter eagerly invoked fetchData() during conversion",
      );
      const hasFile = msgs.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some(
            (p) => p.type === "file" && p.mediaType === fixtures.withLazyFile.expectedMediaType,
          ),
      );
      assert(hasFile, `expected file part with mediaType "${fixtures.withLazyFile.expectedMediaType}"`);
    });

    if (fixtures.withPrivateToolParts) {
      const toolFixture = fixtures.withPrivateToolParts;
      runner.it("strips private tool-call / reasoning parts from room-visible content", async () => {
        const msgs = await convert(toolFixture.raw);
        const serialized = JSON.stringify(msgs.map((m) => m.content));
        assert(
          !serialized.includes(toolFixture.forbiddenText),
          `private tool/reasoning text "${toolFixture.forbiddenText}" leaked into RoomMessage.content`,
        );
        assert(
          serialized.includes(toolFixture.keptText),
          `expected visible text "${toolFixture.keptText}" to be preserved`,
        );
      });
    }

    runner.it("maps unrostered / system senders gracefully", async () => {
      const msgs = await convert(fixtures.withSystemOrUnrosteredSender.raw);
      const found = msgs.some((m) => m.senderId === fixtures.withSystemOrUnrosteredSender.expectedSenderId);
      assert(
        found,
        `expected senderId "${fixtures.withSystemOrUnrosteredSender.expectedSenderId}" in converted messages`,
      );
    });

    if (fixtures.withReplyTo) {
      const replyFixture = fixtures.withReplyTo;
      runner.it("preserves replyToId when present", async () => {
        const msgs = await convert(replyFixture.raw);
        const found = msgs.some((m) => m.replyToId === replyFixture.expectedReplyToId);
        assert(found, `expected replyToId "${replyFixture.expectedReplyToId}"`);
      });
    }
  });
}

export interface OutboundAdapterSuiteOptions<TItem> {
  name: string;
  runner: TestRunner;
  format: (result: ModerationResult, opts?: EgocentricMessagesOptions) => Promise<TItem[]> | TItem[];
  inspect: {
    getRole: (item: TItem) => string;
    getText: (item: TItem) => string;
    hasFileOrImagePart: (item: TItem) => boolean;
  };
}

export function runOutboundAdapterSuite<TItem>(opts: OutboundAdapterSuiteOptions<TItem>): void {
  const { name, runner, format, inspect } = opts;

  const room: RoomContext = { id: "room-1", name: "#eng-checkout" };
  const agents: AgentParticipant[] = [
    { id: "alex", name: "Alex", role: "Codebase specialist" },
    { id: "blake", name: "Blake", role: "Observability specialist" },
  ];
  const humans: HumanParticipant[] = [
    { id: "maya", name: "Maya", role: "Product Manager" },
  ];

  async function decideForAlex(messages: RoomMessage[], windowSize = 20): Promise<ModerationResult> {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.92, human: 0.05, none: 0.03 },
      bestAgent: { alex: 0.88, blake: 0.1, none: 0.02 },
    }));
    const moderator = createModerator({ scorer, agents, windowSize, excludeLastSpeaker: false });
    return moderator.decide({ room, humans, messages });
  }

  runner.describe(`${name} — outbound conformance`, () => {
    runner.it("formats Format B attribution for humans/peer agents and raw assistant for self", async () => {
      const turn = await decideForAlex([
        { id: "m1", senderId: "maya", content: "Checkout 500s are spiking." },
        { id: "m2", senderId: "blake", content: "Confirmed in Datadog at 10:14." },
        { id: "m3", senderId: "alex", content: "Checking PR #418 now." },
        { id: "m4", senderId: "maya", content: "Any update?" },
      ]);
      const out = await format(turn, { mode: "full" });
      assert(out.length === 3, `expected 3 coalesced turns, got ${out.length}`);
      assert(inspect.getRole(out[0]!) === "user", "first turn must be user");
      assert(inspect.getText(out[0]!).includes("[Maya (human)]: Checkout 500s are spiking."), "missing Maya attribution");
      assert(inspect.getText(out[0]!).includes("[Blake (agent)]: Confirmed in Datadog at 10:14."), "missing Blake attribution");
      assert(inspect.getRole(out[1]!) === "assistant", "own turn must be assistant");
      assert(inspect.getText(out[1]!) === "Checking PR #418 now.", "own turn must not be prefixed");
      assert(inspect.getRole(out[2]!) === "user", "final turn must be user");
      assert(inspect.getText(out[2]!).includes("[Maya (human)]: Any update?"), "missing follow-up attribution");
    });

    runner.it("preserves speaker attribution on attachment-only messages and materializes lazy fetchData", async () => {
      const fetchState = { count: 0 };
      const pngBytes = new Uint8Array([137, 80, 78, 71]);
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
                fetchState.count += 1;
                return pngBytes;
              },
            },
          ],
        },
      ]);
      assertEqual(fetchState.count, 0, "decide() must never invoke fetchData()");
      const out = await format(turn, { mode: "full" });
      assertEqual(fetchState.count, 1, `expected fetchData() to be invoked once on outbound format, got ${fetchState.count}`);
      assert(out.length === 1, "expected 1 user message");
      assert(inspect.getText(out[0]!).includes("[Maya (human)]"), "attachment-only message lost speaker attribution");
      assert(inspect.hasFileOrImagePart(out[0]!), "expected image/file part in formatted output");
    });

    runner.it("maintains strict append-only prefix stability across turns even past windowSize", async () => {
      const turn1Msgs: RoomMessage[] = [
        { id: "m1", senderId: "maya", content: "Turn 1 question" },
        { id: "m2", senderId: "alex", content: "Turn 1 answer" },
        { id: "m3", senderId: "maya", content: "Turn 2 question" },
      ];
      const turn1 = await decideForAlex(turn1Msgs, 2);
      const out1 = await format(turn1, { mode: "full" });

      const turn2Msgs: RoomMessage[] = [
        ...turn1Msgs,
        { id: "m4", senderId: "alex", content: "Turn 2 answer" },
        { id: "m5", senderId: "blake", content: "Extra note" },
        { id: "m6", senderId: "maya", content: "Turn 3 question" },
      ];
      const turn2 = await decideForAlex(turn2Msgs, 2);
      const out2 = await format(turn2, { mode: "full" });

      assert(out2.length > out1.length, "turn 2 should append messages");
      for (let i = 0; i < out1.length; i++) {
        assert(
          deepEqual(out2[i], out1[i]),
          `prefix mismatch at index ${i} — prompt cache broken`,
        );
      }
    });

    runner.it("downgrades agent-authored files on assistant turns to text", async () => {
      const turn = await decideForAlex([
        { id: "m1", senderId: "maya", content: "Generate a chart" },
        {
          id: "m2",
          senderId: "alex",
          content: [
            { type: "text", text: "Here is the chart:" },
            { type: "file", mediaType: "image/png", url: "https://example.com/chart.png", filename: "chart.png" },
          ],
        },
        { id: "m3", senderId: "maya", content: "Looks good, explain peak 2." },
      ]);
      const out = await format(turn, { mode: "full" });
      const assistantTurn = out.find((item) => inspect.getRole(item) === "assistant");
      assert(assistantTurn !== undefined, "expected assistant turn");
      assert(
        !inspect.hasFileOrImagePart(assistantTurn),
        "assistant turn must not emit raw file/image parts",
      );
      assert(
        inspect.getText(assistantTurn).includes("chart.png"),
        "expected downgraded filename note on assistant turn",
      );
    });

    runner.it("degrades unsupported MIME types (e.g. image/svg+xml) to text without throwing", async () => {
      const turn = await decideForAlex([
        {
          id: "m1",
          senderId: "maya",
          content: [
            { type: "text", text: "Check this diagram" },
            { type: "file", mediaType: "image/svg+xml", url: "https://example.com/arch.svg", filename: "arch.svg" },
          ],
        },
      ]);
      const out = await format(turn, { mode: "full" });
      assert(out.length === 1, "expected 1 message");
      assert(inspect.getText(out[0]!).includes("arch.svg"), "expected fallback filename text for unsupported MIME");
    });

    runner.it("enforces delta self-replay immunity and empty-delta handling", async () => {
      const turn = await decideForAlex([
        { id: "m1", senderId: "maya", content: "Check PR #418" },
        { id: "m2", senderId: "alex", content: "Looks broken." },
        { id: "m3", senderId: "blake", content: "Confirmed rollback." },
      ]);
      // Even if caller mistakenly passes pre-reply m1 as sinceMessageId, alex's own m2 must NOT be replayed
      const delta = await format(turn, { mode: "delta", sinceMessageId: "m1" });
      assert(delta.length === 1, `expected 1 delta message, got ${delta.length}`);
      assert(inspect.getRole(delta[0]!) === "user", "delta must be user role");
      assert(!inspect.getText(delta[0]!).includes("Looks broken."), "delta replayed agent's own message");
      assert(inspect.getText(delta[0]!).includes("Confirmed rollback."), "delta missing unseen message m3");

      // Cursor at HEAD -> empty array
      const empty = await format(turn, { mode: "delta", sinceMessageId: "m3" });
      assert(empty.length === 0, `expected empty delta at HEAD, got ${empty.length}`);
    });
  });
}
