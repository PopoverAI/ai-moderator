import type { EgocentricMessagesOptions, MessagePart, ModerationResult } from "../types.js";
import {
  downgradeAssistantContent,
  fileFallbackText,
  isSupportedRasterImage,
  materializeFileBytes,
  parseDataUri,
  uint8ArrayToBase64,
} from "./shared.js";

export type StructuralOpenAIInputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; detail: "low" | "high" | "auto"; image_url?: string }
  | { type: "input_file"; filename?: string; file_data?: string; file_url?: string };

export type StructuralOpenAIInputItem =
  | {
      type: "message";
      role: "user";
      content: string | StructuralOpenAIInputContent[];
    }
  | {
      type: "message";
      role: "assistant";
      content: string;
    };

async function convertPartToOpenAI(part: MessagePart): Promise<StructuralOpenAIInputContent> {
  if (part.type === "text") {
    return { type: "input_text", text: part.text };
  }

  const lowerMime = part.mediaType.toLowerCase();

  if (isSupportedRasterImage(lowerMime)) {
    const bytes = await materializeFileBytes(part);
    if (bytes) {
      return {
        type: "input_image",
        detail: "auto",
        image_url: `data:${lowerMime};base64,${uint8ArrayToBase64(bytes)}`,
      };
    }
    if (typeof part.data === "string") {
      const imageUrl = part.data.startsWith("data:")
        ? part.data
        : `data:${lowerMime};base64,${part.data}`;
      return { type: "input_image", detail: "auto", image_url: imageUrl };
    }
    if (part.url) {
      return { type: "input_image", detail: "auto", image_url: part.url };
    }
    return { type: "input_text", text: fileFallbackText(part) };
  }

  if (lowerMime === "application/pdf") {
    const filename = part.filename ?? "attachment.pdf";
    const bytes = await materializeFileBytes(part);
    if (bytes) {
      return {
        type: "input_file",
        filename,
        file_data: `data:application/pdf;base64,${uint8ArrayToBase64(bytes)}`,
      };
    }
    if (typeof part.data === "string") {
      const fileData = part.data.startsWith("data:")
        ? part.data
        : `data:application/pdf;base64,${part.data}`;
      return { type: "input_file", filename, file_data: fileData };
    }
    if (part.url) {
      const parsed = parseDataUri(part.url);
      if (parsed) {
        return { type: "input_file", filename, file_data: part.url };
      }
      return { type: "input_file", filename, file_url: part.url };
    }
    return { type: "input_text", text: fileFallbackText(part) };
  }

  return { type: "input_text", text: fileFallbackText(part) };
}

export async function toOpenAIInput(
  result: ModerationResult,
  opts?: EgocentricMessagesOptions,
): Promise<StructuralOpenAIInputItem[]> {
  const ego = result.toEgocentricMessages({ mode: "full", ...opts });
  const items: StructuralOpenAIInputItem[] = [];

  for (const msg of ego) {
    if (msg.role === "assistant") {
      items.push({
        type: "message",
        role: "assistant",
        content: downgradeAssistantContent(msg.content),
      });
      continue;
    }

    if (typeof msg.content === "string") {
      items.push({
        type: "message",
        role: "user",
        content: msg.content,
      });
      continue;
    }

    const parts = await Promise.all(msg.content.map((p) => convertPartToOpenAI(p)));
    items.push({
      type: "message",
      role: "user",
      content: parts,
    });
  }

  return items;
}
