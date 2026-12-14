import { describe, expect, it, vi } from "vitest";
import {
  fromChatSDK,
  type ChatSDKMessageLike,
  type ChatSDKThreadLike,
} from "../../src/adapters/chat-sdk.js";
import { runInboundAdapterSuite } from "../../src/testing/index.js";

const runner = { describe, it };

function makeThread(
  messages: ChatSDKMessageLike[],
  channelName: string | null = "#eng-checkout",
  metaName?: string,
): ChatSDKThreadLike<ChatSDKMessageLike> {
  return {
    id: "slack:C123:1700.1",
    channel: {
      name: channelName,
      fetchMetadata: async () => ({ name: metaName ?? channelName }),
    },
    adapter: {
      fetchMessages: async () => ({ messages }),
    },
  };
}

let lazyCalled = false;

runInboundAdapterSuite<ChatSDKThreadLike<ChatSDKMessageLike>>({
  name: "ai-moderator/chat-sdk (fromChatSDK)",
  runner,
  convert: async (thread) => (await fromChatSDK(thread)).messages,
  fixtures: {
    chronological: {
      // Chat SDK fetchMessages defaults to newest-first ("backward")
      raw: makeThread([
        {
          id: "m2",
          text: "Second",
          author: { userId: "u_noah", userName: "noah", fullName: "Noah", isBot: false, isMe: false },
          metadata: { dateSent: new Date("2026-12-12T10:02:00Z") },
        },
        {
          id: "m1",
          text: "First",
          author: { userId: "u_maya", userName: "maya", fullName: "Maya", isBot: false, isMe: false },
          metadata: { dateSent: new Date("2026-12-12T10:01:00Z") },
        },
      ]),
      expectedIds: ["m1", "m2"],
    },
    withLazyFile: {
      raw: makeThread([
        {
          id: "m1",
          text: "See trace",
          author: { userId: "u_maya", userName: "maya", fullName: "Maya", isBot: false, isMe: false },
          attachments: [
            {
              type: "image",
              name: "trace.png",
              mimeType: "image/png",
              fetchData: async () => {
                lazyCalled = true;
                return new Uint8Array([137, 80, 78, 71]);
              },
            },
          ],
          metadata: { dateSent: new Date("2026-12-12T10:01:00Z") },
        },
      ]),
      wasFetchCalled: () => lazyCalled,
      expectedMediaType: "image/png",
    },
    withSystemOrUnrosteredSender: {
      raw: makeThread([
        {
          id: "m1",
          text: "Alert triggered",
          author: { userId: "USLACK", userName: "slackbot", fullName: "Slack", isBot: true, isMe: false, isSystem: true },
          metadata: { dateSent: new Date("2026-12-12T10:01:00Z") },
        },
      ]),
      expectedSenderId: "USLACK",
    },
    withReplyTo: {
      raw: makeThread([
        {
          id: "m2",
          text: "Yes, ship it",
          author: { userId: "u_maya", userName: "maya", fullName: "Maya", isBot: false, isMe: false },
          replyTo: { id: "m1" },
          metadata: { dateSent: new Date("2026-12-12T10:02:00Z") },
        },
      ]),
      expectedReplyToId: "m1",
    },
  },
});

describe("ai-moderator/chat-sdk specifics", () => {
  it("hydrates null channel.name via channel.fetchMetadata(), appends missing trigger, and supports resolveSender", async () => {
    const fetchMeta = vi.fn(async () => ({ name: "#release-management" }));
    const thread: ChatSDKThreadLike<ChatSDKMessageLike> = {
      id: "slack:C999:1700.2",
      channel: { name: null, fetchMetadata: fetchMeta },
      adapter: {
        fetchMessages: async () => ({
          messages: [
            {
              id: "m1",
              text: "I checked PR #418.",
              author: { userId: "B_TEAM", userName: "teambot", fullName: "Team Bot", isBot: true, isMe: true },
              metadata: { dateSent: new Date("2026-12-12T10:00:00Z") },
            },
          ],
        }),
      },
    };
    const trigger: ChatSDKMessageLike = {
      id: "m2",
      text: "What about Datadog?",
      author: { userId: "u_maya", userName: "maya", fullName: "Maya", isBot: false, isMe: false },
      metadata: { dateSent: new Date("2026-12-12T10:01:00Z") },
    };

    const senderMap: Record<string, string> = { m1: "alex" };
    const result = await fromChatSDK(thread, {
      trigger,
      resolveSender: (m) => {
        const mapped = senderMap[m.id];
        return mapped ? { senderId: mapped, kind: "agent" } : undefined;
      },
    });

    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(result.room).toEqual({ id: "slack:C999:1700.2", name: "#release-management" });
    expect(result.messages.map((m) => [m.id, m.senderId])).toEqual([
      ["m1", "alex"],
      ["m2", "u_maya"],
    ]);
  });

  it("wraps Blob attachment data lazily without reading it during fromChatSDK()", async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "application/pdf" });
    const arrayBufferSpy = vi.spyOn(blob, "arrayBuffer");
    const thread = makeThread([
      {
        id: "m1",
        text: "Spec attached",
        author: { userId: "u_maya", userName: "maya", fullName: "Maya", isBot: false, isMe: false },
        attachments: [{ type: "file", name: "spec.pdf", data: blob }],
      },
    ]);

    const { messages } = await fromChatSDK(thread);
    expect(arrayBufferSpy).toHaveBeenCalledTimes(0);
    const content = messages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      const file = content.find((p) => p.type === "file");
      expect(file?.mediaType).toBe("application/pdf");
      expect(typeof file?.fetchData).toBe("function");
      const bytes = await file!.fetchData!();
      expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
    }
  });
});
