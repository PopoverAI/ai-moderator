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
  isSupportedFileMediaType,
  materializeFileBytes,
  parseDataUri,
} from "./shared.js";

export interface UIMessageLike<TMeta = unknown> {
  id: string;
  role: string;
  parts: ReadonlyArray<unknown>;
  metadata?: TMeta;
}

export interface FromUIMessagesOptions<TMsg extends UIMessageLike = UIMessageLike> {
  /** Defaults to reading `metadata.senderId` / `metadata.participantId` + `metadata.senderName`. */
  getSender?: (msg: TMsg) => SenderInfo;
  getReplyToId?: (msg: TMsg) => string | undefined;
}

export type StructuralAiTextPart = {
  type: "text";
  text: string;
};

export type StructuralAiFilePart = {
  type: "file";
  data: string | Uint8Array | URL;
  mediaType: string;
  filename?: string;
};

export type StructuralModelMessage =
  | {
      role: "user";
      content: string | Array<StructuralAiTextPart | StructuralAiFilePart>;
    }
  | {
      role: "assistant";
      content: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function defaultGetSender(msg: UIMessageLike): SenderInfo {
  const meta = isRecord(msg.metadata) ? msg.metadata : undefined;
  const senderId =
    (typeof meta?.senderId === "string" && meta.senderId) ||
    (typeof meta?.participantId === "string" && meta.participantId) ||
    msg.role;
  const name =
    (typeof meta?.senderName === "string" && meta.senderName) ||
    (typeof meta?.name === "string" && meta.name) ||
    undefined;
  const rawKind = meta?.kind;
  const kind: SenderKind | undefined =
    rawKind === "human" || rawKind === "agent" || rawKind === "system"
      ? rawKind
      : msg.role === "system"
        ? "system"
        : undefined;
  return { senderId, name, kind };
}

function extractVisibleParts(parts: ReadonlyArray<unknown>): MessagePart[] {
  const visible: MessagePart[] = [];
  for (const part of parts) {
    if (!isRecord(part) || typeof part.type !== "string") continue;
    if (part.type === "text" && typeof part.text === "string") {
      if (part.text.length > 0) {
        visible.push({ type: "text", text: part.text });
      }
    } else if (part.type === "file" && typeof part.mediaType === "string") {
      visible.push({
        type: "file",
        mediaType: part.mediaType,
        ...(typeof part.url === "string" ? { url: part.url } : {}),
        ...(typeof part.filename === "string" ? { filename: part.filename } : {}),
      });
    }
  }
  return visible;
}

export function fromUIMessages<TMsg extends UIMessageLike = UIMessageLike>(
  messages: ReadonlyArray<TMsg>,
  opts?: FromUIMessagesOptions<TMsg>,
): RoomMessage[] {
  const result: RoomMessage[] = [];
  for (const msg of messages) {
    const visible = extractVisibleParts(msg.parts);
    if (visible.length === 0) continue;

    const senderInfo = opts?.getSender ? opts.getSender(msg) : defaultGetSender(msg);
    const hasFiles = visible.some((p) => p.type === "file");
    const content: string | MessagePart[] = hasFiles
      ? visible
      : visible
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");

    const replyToId = opts?.getReplyToId ? opts.getReplyToId(msg) : undefined;
    const defaultKind: SenderKind =
      senderInfo.kind ?? (msg.role === "system" ? "system" : msg.role === "assistant" ? "agent" : "human");

    result.push({
      id: msg.id,
      senderId: senderInfo.senderId,
      sender: {
        name: senderInfo.name ?? senderInfo.senderId,
        kind: defaultKind,
      },
      content,
      ...(replyToId !== undefined ? { replyToId } : {}),
      raw: msg,
    });
  }
  return result;
}

async function convertUserPart(
  part: MessagePart,
): Promise<StructuralAiTextPart | StructuralAiFilePart> {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }

  if (!isSupportedFileMediaType(part.mediaType)) {
    return { type: "text", text: fileFallbackText(part) };
  }

  const bytes = await materializeFileBytes(part);
  if (bytes) {
    return {
      type: "file",
      data: bytes,
      mediaType: part.mediaType,
      ...(part.filename ? { filename: part.filename } : {}),
    };
  }

  if (typeof part.data === "string") {
    const parsed = parseDataUri(part.data);
    return {
      type: "file",
      data: parsed ? parsed.base64 : part.data,
      mediaType: part.mediaType,
      ...(part.filename ? { filename: part.filename } : {}),
    };
  }

  if (part.url) {
    const parsed = parseDataUri(part.url);
    if (parsed) {
      return {
        type: "file",
        data: parsed.base64,
        mediaType: part.mediaType,
        ...(part.filename ? { filename: part.filename } : {}),
      };
    }
    try {
      const parsedUrl = new URL(part.url);
      if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
        return {
          type: "file",
          data: parsedUrl,
          mediaType: part.mediaType,
          ...(part.filename ? { filename: part.filename } : {}),
        };
      }
    } catch {
      // Relative or non-URL string: degrade cleanly to text
    }
  }

  return { type: "text", text: fileFallbackText(part) };
}

export async function toModelMessages(
  result: ModerationResult,
  opts?: EgocentricMessagesOptions,
): Promise<StructuralModelMessage[]> {
  const ego = result.toEgocentricMessages({ mode: "full", ...opts });
  const out: StructuralModelMessage[] = [];

  for (const msg of ego) {
    if (msg.role === "assistant") {
      out.push({
        role: "assistant",
        content: downgradeAssistantContent(msg.content),
      });
      continue;
    }

    if (typeof msg.content === "string") {
      out.push({ role: "user", content: msg.content });
      continue;
    }

    const parts = await Promise.all(msg.content.map((p) => convertUserPart(p)));
    out.push({ role: "user", content: parts });
  }

  return out;
}
