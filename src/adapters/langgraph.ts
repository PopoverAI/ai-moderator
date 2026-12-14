import type {
  EgocentricMessagesOptions,
  MessagePart,
  ModerationResult,
  RoomMessage,
  SenderInfo,
  SenderKind,
} from "../types.js";
import {
  downgradeAssistantContent,
  fileFallbackText,
  isSupportedRasterImage,
  materializeFileBytes,
  parseDataUri,
  uint8ArrayToBase64,
} from "./shared.js";

export interface LangGraphMessageLike {
  id?: string;
  type?: string;
  role?: string;
  _getType?: () => string;
  getType?: () => string;
  content: unknown;
  name?: string;
  tool_calls?: ReadonlyArray<unknown>;
  additional_kwargs?: Record<string, unknown>;
}

export interface FromLangGraphOptions<TMsg extends LangGraphMessageLike = LangGraphMessageLike> {
  getSender?: (msg: TMsg) => SenderInfo;
  getReplyToId?: (msg: TMsg) => string | undefined;
}

export type StructuralLangGraphContentBlock =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "image"; source_type: "base64"; mime_type: string; data: string }
  | { type: "image"; source_type: "url"; mime_type: string; url: string }
  | { type: "file"; source_type: "base64"; mime_type: string; data: string; filename?: string }
  | { type: "file"; source_type: "url"; mime_type: string; url: string; filename?: string };

export interface StructuralLangGraphMessage {
  id: string;
  role: "user" | "assistant";
  content: string | StructuralLangGraphContentBlock[];
  [key: string]: unknown;
}

export interface ToLangGraphOptions extends EgocentricMessagesOptions {
  /** "core" (default): LangChain Core v1 blocks; "sdk": LangGraph Server wire `image_url`. */
  dialect?: "core" | "sdk";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resolveLangGraphType(msg: LangGraphMessageLike): string {
  if (typeof msg._getType === "function") return msg._getType();
  if (typeof msg.getType === "function") return msg.getType();
  if (typeof msg.type === "string") return msg.type;
  if (typeof msg.role === "string") return msg.role;
  return "human";
}

function extractLangGraphVisibleParts(content: unknown): MessagePart[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const parts: MessagePart[] = [];
  for (const block of content) {
    if (!isRecord(block) || typeof block.type !== "string") continue;

    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length > 0) parts.push({ type: "text", text: block.text });
    } else if (block.type === "image_url") {
      const url =
        typeof block.image_url === "string"
          ? block.image_url
          : isRecord(block.image_url) && typeof block.image_url.url === "string"
            ? block.image_url.url
            : undefined;
      if (url) {
        const parsed = parseDataUri(url);
        parts.push({
          type: "file",
          mediaType: parsed?.mediaType ?? "image/png",
          url,
        });
      }
    } else if (block.type === "image" || block.type === "file") {
      const mediaType =
        typeof block.mime_type === "string"
          ? block.mime_type
          : typeof block.mediaType === "string"
            ? block.mediaType
            : block.type === "image"
              ? "image/png"
              : "application/octet-stream";
      const filePart: Extract<MessagePart, { type: "file" }> = {
        type: "file",
        mediaType,
        ...(typeof block.filename === "string" ? { filename: block.filename } : {}),
      };
      if (typeof block.url === "string") filePart.url = block.url;
      if (typeof block.data === "string") filePart.data = block.data;
      parts.push(filePart);
    }
  }
  return parts;
}

export function fromLangGraphMessages<TMsg extends LangGraphMessageLike = LangGraphMessageLike>(
  messages: ReadonlyArray<TMsg>,
  opts?: FromLangGraphOptions<TMsg>,
): RoomMessage[] {
  const out: RoomMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const kindTag = resolveLangGraphType(msg).toLowerCase();

    // Strip private tool results, system prompts, and internal LangGraph markers
    if (kindTag === "tool" || kindTag === "system" || kindTag === "function" || kindTag === "remove") {
      continue;
    }

    const visible = extractLangGraphVisibleParts(msg.content);
    // Drop pure tool-call-only AIMessages (no visible room text/files)
    if (visible.length === 0) continue;

    const isAgent = kindTag === "ai" || kindTag === "assistant";
    const senderInfo: SenderInfo = opts?.getSender
      ? opts.getSender(msg)
      : {
          senderId: msg.name ?? (isAgent ? "assistant" : "human"),
          name: msg.name,
          kind: isAgent ? "agent" : "human",
        };
    const senderKind: SenderKind = senderInfo.kind ?? (isAgent ? "agent" : "human");
    const hasFiles = visible.some((p) => p.type === "file");
    const content: string | MessagePart[] = hasFiles
      ? visible
      : visible
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");

    const replyToId = opts?.getReplyToId ? opts.getReplyToId(msg) : undefined;

    out.push({
      id: msg.id ?? `lg-${i}`,
      senderId: senderInfo.senderId,
      sender: {
        name: senderInfo.name ?? senderInfo.senderId,
        kind: senderKind,
      },
      content,
      ...(replyToId !== undefined ? { replyToId } : {}),
      raw: msg,
    });
  }

  return out;
}

async function convertPartToLangGraph(
  part: MessagePart,
  dialect: "core" | "sdk",
): Promise<StructuralLangGraphContentBlock> {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }

  const lowerMime = part.mediaType.toLowerCase();
  const isImage = isSupportedRasterImage(lowerMime);
  const isPdf = lowerMime === "application/pdf";

  if (!isImage && !isPdf) {
    return { type: "text", text: fileFallbackText(part) };
  }

  const bytes = await materializeFileBytes(part);
  const base64Data = bytes
    ? uint8ArrayToBase64(bytes)
    : typeof part.data === "string"
      ? (parseDataUri(part.data)?.base64 ?? part.data)
      : part.url
        ? parseDataUri(part.url)?.base64
        : undefined;

  if (dialect === "sdk") {
    if (isImage) {
      if (base64Data) {
        return { type: "image_url", image_url: { url: `data:${lowerMime};base64,${base64Data}` } };
      }
      if (part.url) {
        return { type: "image_url", image_url: { url: part.url } };
      }
    }
    return { type: "text", text: fileFallbackText(part) };
  }

  // dialect === "core" (LangChain v1 ContentBlock)
  if (isImage) {
    if (base64Data) {
      return { type: "image", source_type: "base64", mime_type: lowerMime, data: base64Data };
    }
    if (part.url) {
      return { type: "image", source_type: "url", mime_type: lowerMime, url: part.url };
    }
  } else if (isPdf) {
    if (base64Data) {
      return {
        type: "file",
        source_type: "base64",
        mime_type: lowerMime,
        data: base64Data,
        ...(part.filename ? { filename: part.filename } : {}),
      };
    }
    if (part.url) {
      return {
        type: "file",
        source_type: "url",
        mime_type: lowerMime,
        url: part.url,
        ...(part.filename ? { filename: part.filename } : {}),
      };
    }
  }

  return { type: "text", text: fileFallbackText(part) };
}

export async function toLangGraphMessages(
  result: ModerationResult,
  opts?: ToLangGraphOptions,
): Promise<StructuralLangGraphMessage[]> {
  const dialect = opts?.dialect ?? "core";
  const ego = result.toEgocentricMessages({ mode: "full", ...opts });
  const out: StructuralLangGraphMessage[] = [];

  for (const msg of ego) {
    if (msg.role === "assistant") {
      out.push({
        id: msg.id,
        role: "assistant",
        content: downgradeAssistantContent(msg.content),
      });
      continue;
    }

    if (typeof msg.content === "string") {
      out.push({
        id: msg.id,
        role: "user",
        content: msg.content,
      });
      continue;
    }

    const parts = await Promise.all(msg.content.map((p) => convertPartToLangGraph(p, dialect)));
    out.push({
      id: msg.id,
      role: "user",
      content: parts,
    });
  }

  return out;
}
