import type { DecideInput, MessagePart, RoomMessage, SenderInfo, SenderKind } from "../types.js";

export interface ChatSDKAttachmentLike {
  type?: "image" | "file" | "video" | "audio";
  url?: string;
  data?: Uint8Array | Blob;
  fetchData?: () => Promise<Uint8Array | ArrayBuffer>;
  name?: string;
  mimeType?: string;
}

export interface ChatSDKAuthorLike {
  userId: string;
  userName: string;
  fullName: string;
  isBot: boolean | "unknown";
  isMe: boolean;
  isSystem?: boolean;
}

export interface ChatSDKMessageLike {
  id: string;
  text: string;
  author: ChatSDKAuthorLike;
  attachments?: ReadonlyArray<ChatSDKAttachmentLike>;
  replyTo?: { id: string };
  metadata?: { dateSent?: Date };
}

export interface ChatSDKChannelLike {
  readonly name: string | null;
  fetchMetadata?: () => Promise<{ name?: string | null } | unknown>;
}

export interface ChatSDKThreadLike<TMsg extends ChatSDKMessageLike = ChatSDKMessageLike> {
  readonly id: string;
  readonly channel: ChatSDKChannelLike;
  readonly adapter: {
    fetchMessages: (
      threadId: string,
      options?: { limit?: number },
    ) => Promise<{ messages: ReadonlyArray<TMsg> }>;
  };
}

export interface FromChatSDKOptions<
  TMsg extends ChatSDKMessageLike = ChatSDKMessageLike,
  TTrigger extends ChatSDKMessageLike = TMsg,
> {
  /** Optional triggering message to ensure presence if platform history lags (accepts `Message` or `SentMessage`). */
  trigger?: TTrigger;
  /** Optional pre-fetched messages (skips `thread.adapter.fetchMessages`). */
  messages?: ReadonlyArray<TMsg>;
  limit?: number;
  /** Escape hatch for 1-bot-fronting-N-agents (or Slack userId -> agent.id mapping). */
  resolveSender?: (msg: TMsg | TTrigger) => SenderInfo | undefined;
}

function inferAttachmentMediaType(att: ChatSDKAttachmentLike): string {
  if (att.mimeType) return att.mimeType;
  if (typeof Blob !== "undefined" && att.data instanceof Blob && att.data.type) {
    return att.data.type;
  }
  if (att.type === "image") return "image/png";
  return "application/octet-stream";
}

function toLazyFilePart(att: ChatSDKAttachmentLike): Extract<MessagePart, { type: "file" }> {
  const mediaType = inferAttachmentMediaType(att);
  const part: Extract<MessagePart, { type: "file" }> = {
    type: "file",
    mediaType,
    ...(att.name ? { filename: att.name } : {}),
    ...(att.url ? { url: att.url } : {}),
  };

  if (att.data instanceof Uint8Array) {
    part.data = att.data;
  } else if (typeof Blob !== "undefined" && att.data instanceof Blob) {
    const blob = att.data;
    part.fetchData = async () => new Uint8Array(await blob.arrayBuffer());
  } else if (att.fetchData) {
    const loader = att.fetchData;
    part.fetchData = async () => {
      const raw = await loader();
      return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    };
  }

  return part;
}

function sortChronologically<TMsg extends ChatSDKMessageLike>(messages: TMsg[]): TMsg[] {
  const hasAnyDate = messages.some((m) => m.metadata?.dateSent instanceof Date);
  if (!hasAnyDate) return [...messages];

  return [...messages].sort((a, b) => {
    const ta = a.metadata?.dateSent?.getTime() ?? 0;
    const tb = b.metadata?.dateSent?.getTime() ?? 0;
    return ta - tb;
  });
}

function defaultAuthorKind(author: ChatSDKAuthorLike): SenderKind {
  if (author.isSystem) return "system";
  if (author.isBot === true || author.isMe) return "agent";
  return "human";
}

export async function fromChatSDK<
  TMsg extends ChatSDKMessageLike = ChatSDKMessageLike,
  TTrigger extends ChatSDKMessageLike = TMsg,
>(
  thread: ChatSDKThreadLike<TMsg>,
  opts?: FromChatSDKOptions<TMsg, TTrigger>,
): Promise<Pick<DecideInput, "room" | "messages">> {
  let channelName: string | undefined = thread.channel.name ?? undefined;
  if (!channelName && thread.channel.fetchMetadata) {
    const meta = await thread.channel.fetchMetadata();
    if (typeof meta === "object" && meta !== null && "name" in meta) {
      const maybeName = (meta as { name?: unknown }).name;
      if (typeof maybeName === "string" && maybeName.length > 0) {
        channelName = maybeName;
      }
    }
  }

  const fetched: Array<TMsg | TTrigger> = opts?.messages
    ? [...opts.messages]
    : [...(await thread.adapter.fetchMessages(thread.id, { limit: opts?.limit })).messages];

  if (opts?.trigger && !fetched.some((m) => m.id === opts.trigger!.id)) {
    fetched.push(opts.trigger);
  }

  const ordered = sortChronologically(fetched);

  const messages: RoomMessage[] = ordered.map((msg) => {
    const resolved = opts?.resolveSender?.(msg);
    const senderId = resolved?.senderId ?? msg.author.userId;
    const name = resolved?.name ?? (msg.author.fullName || msg.author.userName || senderId);
    const kind = resolved?.kind ?? defaultAuthorKind(msg.author);

    const attachments = msg.attachments ?? [];
    let content: string | MessagePart[];
    if (attachments.length === 0) {
      content = msg.text;
    } else {
      const parts: MessagePart[] = [];
      if (msg.text.length > 0) {
        parts.push({ type: "text", text: msg.text });
      }
      for (const att of attachments) {
        parts.push(toLazyFilePart(att));
      }
      content = parts;
    }

    return {
      id: msg.id,
      senderId,
      sender: { name, kind },
      content,
      ...(msg.replyTo?.id ? { replyToId: msg.replyTo.id } : {}),
      ...(msg.metadata?.dateSent ? { createdAt: msg.metadata.dateSent } : {}),
      raw: msg,
    };
  });

  return {
    room: {
      id: thread.id,
      ...(channelName ? { name: channelName } : {}),
    },
    messages,
  };
}
