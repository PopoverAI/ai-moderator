/**
 * Compile-time zero-cast assignability checks against real upstream SDKs (devDependencies only).
 * Verified by `pnpm typecheck` (`tsc --noEmit`). Zero `as` casts allowed here.
 */
import type { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
import type { BaseMessage, BaseMessageLike } from "@langchain/core/messages";
import type { ModelMessage, UIMessage } from "ai";
import type {
  Message as ChatMessage,
  SentMessage as ChatSentMessage,
  Thread as ChatThread,
} from "chat";
import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { fromUIMessages, toModelMessages } from "../../src/adapters/ai.js";
import { fromChatSDK } from "../../src/adapters/chat-sdk.js";
import { toClaudeInput } from "../../src/adapters/claude.js";
import { fromLangGraphMessages, toLangGraphMessages } from "../../src/adapters/langgraph.js";
import { toOpenAIInput } from "../../src/adapters/openai.js";
import { createModerator } from "../../src/index.js";
import { createMockScorer } from "../../src/testing/index.js";

type AppMeta = { senderId: string; senderName: string; kind: "human" | "agent" };

// Compile-only verification functions (strictly zero `as` casts)
async function checkAiSdkAssignability(uiMessages: UIMessage<AppMeta>[]) {
  const moderator = createModerator({
    scorer: createMockScorer(() => ({})),
    agents: [{ id: "alex", name: "Alex", role: "Helper" }],
  });
  const roomMessages = fromUIMessages(uiMessages, {
    getSender: (m) => ({
      senderId: m.metadata?.senderId ?? m.role,
      name: m.metadata?.senderName,
      kind: m.metadata?.kind,
    }),
  });
  const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMessages });
  const modelMessages: ModelMessage[] = await toModelMessages(turn);
  return modelMessages;
}

async function checkOpenAiAssignability(roomMessages: ReturnType<typeof fromUIMessages>) {
  const moderator = createModerator({
    scorer: createMockScorer(() => ({})),
    agents: [{ id: "alex", name: "Alex", role: "Helper" }],
  });
  const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMessages });
  const input: OpenAI.Responses.ResponseInputItem[] = await toOpenAIInput(turn);
  const params: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
    model: "gpt-4.1",
    input,
  };
  return params;
}

async function checkChatSdkAssignability(
  thread: ChatThread,
  trigger: ChatMessage,
  lastSent?: ChatSentMessage,
) {
  // Hop 0 / Hop > 0 union (`Message | SentMessage`) with zero casts
  const withTrigger = await fromChatSDK(thread, {
    trigger: lastSent ?? trigger,
    resolveSender: (m) => {
      // `m` must be inferred as ChatMessage | ChatSentMessage (with `.author.isMe` & `.id`), zero casts!
      if (m.author.isMe) return { senderId: "alex", kind: "agent" };
      return undefined;
    },
  });
  // Without `trigger`, `m` still narrows to full `ChatMessage` (including `.subject`)
  const withoutTrigger = await fromChatSDK(thread, {
    resolveSender: (m) => {
      void m.subject;
      return m.author.isMe ? { senderId: "alex", kind: "agent" } : undefined;
    },
  });
  return { withTrigger, withoutTrigger };
}

async function checkClaudeAssignability(
  q: typeof claudeQuery,
  roomMessages: ReturnType<typeof fromUIMessages>,
  sessionId?: string,
) {
  const moderator = createModerator({
    scorer: createMockScorer(() => ({})),
    agents: [{ id: "alex", name: "Alex", role: "Helper" }],
  });
  const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMessages });
  const { prompt, release } = await toClaudeInput(turn, { mode: "delta", sessionId });
  const stream = q({ prompt, options: { resume: sessionId } });
  release();
  return stream;
}

async function checkLangGraphAssignability(lcMessages: BaseMessage[]) {
  const moderator = createModerator({
    scorer: createMockScorer(() => ({})),
    agents: [{ id: "alex", name: "Alex", role: "Helper" }],
  });
  const roomMessages = fromLangGraphMessages(lcMessages, {
    getSender: (m) => ({
      // `m` must be inferred as BaseMessage (with `.name` and `._getType()`), zero casts!
      senderId: m.name ?? m._getType(),
      name: m.name,
      kind: m._getType() === "ai" ? "agent" : "human",
    }),
  });
  const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMessages });
  const out: BaseMessageLike[] = await toLangGraphMessages(turn, { mode: "delta" });
  return out;
}

describe("upstream SDK typecheck module", () => {
  it("exports compile-verified zero-cast integration checks", () => {
    expect(typeof checkAiSdkAssignability).toBe("function");
    expect(typeof checkOpenAiAssignability).toBe("function");
    expect(typeof checkChatSdkAssignability).toBe("function");
    expect(typeof checkClaudeAssignability).toBe("function");
    expect(typeof checkLangGraphAssignability).toBe("function");
  });
});
