import { describe, expect, it } from "vitest";
import {
  fromLangGraphMessages,
  toLangGraphMessages,
  type LangGraphMessageLike,
  type StructuralLangGraphMessage,
} from "../../src/adapters/langgraph.js";
import { createModerator } from "../../src/index.js";
import {
  createMockScorer,
  runInboundAdapterSuite,
  runOutboundAdapterSuite,
} from "../../src/testing/index.js";

const runner = { describe, it };

runInboundAdapterSuite<LangGraphMessageLike[]>({
  name: "ai-moderator/langgraph (fromLangGraphMessages)",
  runner,
  convert: (raw) => fromLangGraphMessages(raw),
  fixtures: {
    chronological: {
      raw: [
        { id: "m1", type: "human", name: "maya", content: "First" },
        { id: "m2", type: "human", name: "noah", content: "Second" },
      ],
      expectedIds: ["m1", "m2"],
    },
    withLazyFile: {
      raw: [
        {
          id: "m1",
          type: "human",
          name: "maya",
          content: [
            { type: "text", text: "See screenshot" },
            { type: "image", source_type: "url", mime_type: "image/png", url: "https://example.com/a.png" },
          ],
        },
      ],
      wasFetchCalled: () => false,
      expectedMediaType: "image/png",
    },
    withPrivateToolParts: {
      raw: [
        { id: "t0", type: "ai", name: "alex", content: "", tool_calls: [{ id: "tc1", name: "query", args: { q: "SECRET_QUERY" } }] },
        { id: "t1", type: "tool", content: "SECRET_TOOL_RESULT" },
        { id: "s0", type: "system", content: "SECRET_SYSTEM_PROMPT" },
        { id: "m1", type: "ai", name: "alex", content: "Found NPE in PR #418." },
      ],
      forbiddenText: "SECRET_",
      keptText: "Found NPE in PR #418.",
    },
    withSystemOrUnrosteredSender: {
      raw: [
        { id: "m1", type: "human", name: "guest_user", content: "Drive-by question" },
      ],
      expectedSenderId: "guest_user",
    },
  },
});

runOutboundAdapterSuite<StructuralLangGraphMessage>({
  name: "ai-moderator/langgraph (toLangGraphMessages)",
  runner,
  format: (result, opts) => toLangGraphMessages(result, opts),
  inspect: {
    getRole: (m) => m.role,
    getText: (m) => {
      if (typeof m.content === "string") return m.content;
      return m.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
    },
    hasFileOrImagePart: (m) =>
      Array.isArray(m.content) &&
      m.content.some((p) => p.type === "image" || p.type === "file" || p.type === "image_url"),
  },
});

describe("ai-moderator/langgraph specifics", () => {
  it("preserves deterministic id on coalesced turns and supports core vs sdk multimodal dialects", async () => {
    const scorer = createMockScorer(() => ({
      respondent: { agent: 0.9, human: 0.05, none: 0.05 },
      bestAgent: { alex: 0.9, none: 0.1 },
    }));
    const moderator = createModerator({
      scorer,
      agents: [{ id: "alex", name: "Alex", role: "Helper" }],
    });
    const turn = await moderator.decide({
      room: { id: "r1" },
      humans: [{ id: "maya", name: "Maya" }],
      messages: [
        {
          id: "m1",
          senderId: "maya",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", mediaType: "image/png", data: new Uint8Array([137, 80, 78, 71]), filename: "a.png" },
          ],
        },
      ],
    });

    const core1 = await toLangGraphMessages(turn, { dialect: "core" });
    const core2 = await toLangGraphMessages(turn, { dialect: "core" });
    expect(core1[0]?.id).toBe(core2[0]?.id);
    expect(core1[0]?.id).toBe("ego:r1:alex:m1..m1");
    expect(Array.isArray(core1[0]?.content)).toBe(true);
    if (Array.isArray(core1[0]?.content)) {
      expect(core1[0]!.content[1]).toMatchObject({
        type: "image",
        source_type: "base64",
        mime_type: "image/png",
      });
    }

    const sdkOut = await toLangGraphMessages(turn, { dialect: "sdk" });
    if (Array.isArray(sdkOut[0]?.content)) {
      expect(sdkOut[0]!.content[1]).toMatchObject({
        type: "image_url",
        image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
      });
    }
  });
});
