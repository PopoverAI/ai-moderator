import { describe, expect, it } from "vitest";
import { toOpenAIInput, type StructuralOpenAIInputItem } from "../../src/adapters/openai.js";
import { createModerator } from "../../src/index.js";
import { createMockScorer, runOutboundAdapterSuite } from "../../src/testing/index.js";

const runner = { describe, it };

runOutboundAdapterSuite<StructuralOpenAIInputItem>({
  name: "ai-moderator/openai (toOpenAIInput)",
  runner,
  format: (result, opts) => toOpenAIInput(result, opts),
  inspect: {
    getRole: (m) => m.role,
    getText: (m) => {
      if (typeof m.content === "string") return m.content;
      return m.content
        .filter((p) => p.type === "input_text")
        .map((p) => p.text)
        .join("\n");
    },
    hasFileOrImagePart: (m) =>
      Array.isArray(m.content) &&
      m.content.some((p) => p.type === "input_image" || p.type === "input_file"),
  },
});

describe("ai-moderator/openai specifics", () => {
  it("maps raster images to input_image (with required detail) and PDFs to input_file (with default filename)", async () => {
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
            { type: "text", text: "Review these" },
            { type: "file", mediaType: "image/png", data: new Uint8Array([137, 80, 78, 71]) },
            { type: "file", mediaType: "application/pdf", data: new Uint8Array([37, 80, 68, 70]) },
          ],
        },
      ],
    });

    const out = await toOpenAIInput(turn);
    expect(out).toHaveLength(1);
    const content = out[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      const img = content.find((p) => p.type === "input_image");
      const pdf = content.find((p) => p.type === "input_file");
      expect(img).toMatchObject({ type: "input_image", detail: "auto" });
      expect(img?.image_url?.startsWith("data:image/png;base64,")).toBe(true);
      expect(pdf).toMatchObject({ type: "input_file", filename: "attachment.pdf" });
      expect(pdf?.file_data?.startsWith("data:application/pdf;base64,")).toBe(true);
    }
  });
});
