import { describe, expect, it } from "vitest";
import {
  fromUIMessages,
  toModelMessages,
  type StructuralModelMessage,
  type UIMessageLike,
} from "../../src/adapters/ai.js";
import { createModerator } from "../../src/index.js";
import {
  createMockScorer,
  runInboundAdapterSuite,
  runOutboundAdapterSuite,
} from "../../src/testing/index.js";

const runner = { describe, it };

type DemoMeta = { senderId: string; senderName: string; kind: "human" | "agent" | "system"; replyToId?: string };

runInboundAdapterSuite<UIMessageLike<DemoMeta>[]>({
  name: "ai-moderator/ai (fromUIMessages)",
  runner,
  convert: (raw) =>
    fromUIMessages(raw, {
      getSender: (m) => ({
        senderId: m.metadata?.senderId ?? m.role,
        name: m.metadata?.senderName,
        kind: m.metadata?.kind,
      }),
      getReplyToId: (m) => m.metadata?.replyToId,
    }),
  fixtures: {
    chronological: {
      raw: [
        { id: "m1", role: "user", metadata: { senderId: "maya", senderName: "Maya", kind: "human" }, parts: [{ type: "text", text: "First" }] },
        { id: "m2", role: "user", metadata: { senderId: "noah", senderName: "Noah", kind: "human" }, parts: [{ type: "text", text: "Second" }] },
      ],
      expectedIds: ["m1", "m2"],
    },
    withLazyFile: {
      raw: [
        {
          id: "m1",
          role: "user",
          metadata: { senderId: "maya", senderName: "Maya", kind: "human" },
          parts: [
            { type: "text", text: "See screenshot" },
            { type: "file", mediaType: "image/png", url: "https://example.com/s.png", filename: "s.png" },
          ],
        },
      ],
      wasFetchCalled: () => false,
      expectedMediaType: "image/png",
    },
    withPrivateToolParts: {
      raw: [
        {
          id: "m1",
          role: "assistant",
          metadata: { senderId: "alex", senderName: "Alex", kind: "agent" },
          parts: [
            { type: "reasoning", text: "SECRET_THOUGHT" },
            { type: "tool-queryLogs", toolCallId: "t1", state: "output-available", input: { q: "SECRET_QUERY" }, output: "SECRET_JSON" },
            { type: "text", text: "Found NPE in PR #418." },
          ],
        },
      ],
      forbiddenText: "SECRET_",
      keptText: "Found NPE in PR #418.",
    },
    withSystemOrUnrosteredSender: {
      raw: [
        { id: "m1", role: "system", metadata: { senderId: "dd-alert", senderName: "Datadog", kind: "system" }, parts: [{ type: "text", text: "500 spike" }] },
      ],
      expectedSenderId: "dd-alert",
    },
    withReplyTo: {
      raw: [
        { id: "m2", role: "user", metadata: { senderId: "maya", senderName: "Maya", kind: "human", replyToId: "m1" }, parts: [{ type: "text", text: "Yes" }] },
      ],
      expectedReplyToId: "m1",
    },
  },
});

runOutboundAdapterSuite<StructuralModelMessage>({
  name: "ai-moderator/ai (toModelMessages)",
  runner,
  format: (result, opts) => toModelMessages(result, opts),
  inspect: {
    getRole: (m) => m.role,
    getText: (m) => {
      if (typeof m.content === "string") return m.content;
      return m.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
    },
    hasFileOrImagePart: (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "file"),
  },
});

describe("ai-moderator/ai specifics", () => {
  it("drops pure tool-only messages with no visible text or file parts", () => {
    const msgs = fromUIMessages([
      {
        id: "t1",
        role: "assistant",
        metadata: { senderId: "alex" },
        parts: [{ type: "tool-search", toolCallId: "c1", state: "output-available", input: {}, output: {} }],
      },
      {
        id: "m2",
        role: "user",
        metadata: { senderId: "maya", senderName: "Maya" },
        parts: [{ type: "text", text: "Hello" }],
      },
    ]);
    expect(msgs.map((m) => m.id)).toEqual(["m2"]);
  });

  it("converts FileUIPart url (http URL and data: URI) into ModelMessage FilePart.data", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.9, none: 0.1 },
    }));
    const moderator = createModerator({
      scorer,
      agents: [{ id: "alex", name: "Alex", role: "Helper" }],
    });
    const roomMsgs = fromUIMessages([
      {
        id: "m1",
        role: "user",
        metadata: { senderId: "maya", senderName: "Maya", kind: "human" },
        parts: [
          { type: "text", text: "Check both files" },
          { type: "file", mediaType: "image/png", url: "https://example.com/a.png", filename: "a.png" },
          { type: "file", mediaType: "application/pdf", url: "data:application/pdf;base64,JVBERi0=", filename: "spec.pdf" },
        ],
      },
    ]);
    const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMsgs });
    const out = await toModelMessages(turn);
    expect(out).toHaveLength(1);
    const content = out[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      const files = content.filter((p) => p.type === "file");
      expect(files).toHaveLength(2);
      expect(files[0]?.data).toBeInstanceOf(URL);
      expect(files[1]?.data).toBe("JVBERi0=");
      expect(files[1]?.filename).toBe("spec.pdf");
    }
  });
});
