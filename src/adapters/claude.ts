import type { EgocentricMessagesOptions, MessagePart, ModerationResult } from "../types.js";
import {
  downgradeAssistantContent,
  fileFallbackText,
  isSupportedRasterImage,
  materializeFileBytes,
  parseDataUri,
  uint8ArrayToBase64,
} from "./shared.js";

export type ClaudeImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export type StructuralClaudeContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source:
        | { type: "base64"; media_type: ClaudeImageMediaType; data: string }
        | { type: "url"; url: string };
    }
  | {
      type: "document";
      source:
        | { type: "base64"; media_type: "application/pdf"; data: string }
        | { type: "url"; url: string };
    };

export interface StructuralClaudeUserMessage {
  type: "user";
  session_id?: string;
  parent_tool_use_id: null;
  message: {
    role: "user";
    content: string | StructuralClaudeContentBlock[];
  };
}

export interface ToClaudeInputOptions extends EgocentricMessagesOptions {
  /** Optional Claude Agent SDK session ID (omit on Turn 1 cold start). */
  sessionId?: string;
}

export interface ClaudeInputResult {
  /** Open AsyncIterable for `query({ prompt })`; stays open until `release()` is called. */
  prompt: AsyncIterable<StructuralClaudeUserMessage>;
  /** The single formatted user message, or `null` if delta is empty. */
  message: StructuralClaudeUserMessage | null;
  /** Call once `query()` emits its `result` (or in `finally`) to close stdin cleanly. */
  release: () => void;
}

function isPublicHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function convertPartToClaude(part: MessagePart): Promise<StructuralClaudeContentBlock> {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }

  const lowerMime = part.mediaType.toLowerCase();

  if (isSupportedRasterImage(lowerMime)) {
    const mediaType = lowerMime as ClaudeImageMediaType;
    const bytes = await materializeFileBytes(part);
    if (bytes) {
      return {
        type: "image",
        source: { type: "base64", media_type: mediaType, data: uint8ArrayToBase64(bytes) },
      };
    }
    if (typeof part.data === "string") {
      const parsed = parseDataUri(part.data);
      return {
        type: "image",
        source: { type: "base64", media_type: mediaType, data: parsed ? parsed.base64 : part.data },
      };
    }
    if (part.url) {
      const parsed = parseDataUri(part.url);
      if (parsed) {
        return {
          type: "image",
          source: { type: "base64", media_type: mediaType, data: parsed.base64 },
        };
      }
      if (isPublicHttpUrl(part.url)) {
        return { type: "image", source: { type: "url", url: part.url } };
      }
    }
    return { type: "text", text: fileFallbackText(part) };
  }

  if (lowerMime === "application/pdf") {
    const bytes = await materializeFileBytes(part);
    if (bytes) {
      return {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: uint8ArrayToBase64(bytes) },
      };
    }
    if (typeof part.data === "string") {
      const parsed = parseDataUri(part.data);
      return {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: parsed ? parsed.base64 : part.data,
        },
      };
    }
    if (part.url) {
      const parsed = parseDataUri(part.url);
      if (parsed) {
        return {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: parsed.base64 },
        };
      }
      if (isPublicHttpUrl(part.url)) {
        return { type: "document", source: { type: "url", url: part.url } };
      }
    }
    return { type: "text", text: fileFallbackText(part) };
  }

  return { type: "text", text: fileFallbackText(part) };
}

function createOpenSingleMessageStream(
  message: StructuralClaudeUserMessage | null,
): { prompt: AsyncIterable<StructuralClaudeUserMessage>; release: () => void } {
  let released = false;
  let resolveGate: (() => void) | undefined;

  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });

  const release = () => {
    if (released) return;
    released = true;
    resolveGate?.();
  };

  const prompt: AsyncIterable<StructuralClaudeUserMessage> = {
    async *[Symbol.asyncIterator]() {
      if (!message) return;
      yield message;
      if (!released) {
        await gate;
      }
    },
  };

  return { prompt, release };
}

export async function toClaudeInput(
  result: ModerationResult,
  opts?: ToClaudeInputOptions,
): Promise<ClaudeInputResult> {
  const mode = opts?.mode ?? "full";
  const ego = result.toEgocentricMessages({ ...opts, mode });

  if (ego.length === 0) {
    const { prompt, release } = createOpenSingleMessageStream(null);
    return { prompt, message: null, release };
  }

  const targetAgent =
    (opts?.agentId
      ? result.ranked.find((c) => c.agent.id === opts.agentId)?.agent
      : result.callOn) ?? result.callOn;
  const selfName = targetAgent?.name ?? opts?.agentId ?? "Assistant";

  // Claude Agent SDK `query()` deprecates assistant prompt entries, so multi-turn
  // cold-start history is folded into a single user message.
  const hasAnyFile = ego.some(
    (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "file"),
  );

  let content: string | StructuralClaudeContentBlock[];
  if (!hasAnyFile) {
    const lines: string[] = [];
    for (const msg of ego) {
      if (msg.role === "assistant") {
        const text = downgradeAssistantContent(msg.content);
        if (text.length > 0) lines.push(`[${selfName} (you)]: ${text}`);
      } else if (typeof msg.content === "string") {
        lines.push(msg.content);
      } else {
        const text = msg.content
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        if (text.length > 0) lines.push(text);
      }
    }
    content = lines.join("\n");
  } else {
    const blocks: StructuralClaudeContentBlock[] = [];
    for (const msg of ego) {
      if (msg.role === "assistant") {
        const text = downgradeAssistantContent(msg.content);
        if (text.length > 0) blocks.push({ type: "text", text: `[${selfName} (you)]: ${text}` });
      } else if (typeof msg.content === "string") {
        blocks.push({ type: "text", text: msg.content });
      } else {
        for (const p of msg.content) {
          blocks.push(await convertPartToClaude(p));
        }
      }
    }
    content = blocks;
  }

  const message: StructuralClaudeUserMessage = {
    type: "user",
    ...(opts?.sessionId !== undefined ? { session_id: opts.sessionId } : {}),
    parent_tool_use_id: null,
    message: {
      role: "user",
      content,
    },
  };

  const { prompt, release } = createOpenSingleMessageStream(message);
  return { prompt, message, release };
}
