# Integration Guide

`ai-moderator` turns any 1:1 agent service into a polite M:N collaborator without taking over your chat transport, message database, or agent streaming loop.

## Mental Model & Persistence Rule

Your room keeps **one canonical, room-perspective message store** (in whatever native format you already use — Postgres rows, Convex documents, Slack threads, or AI SDK `UIMessage[]`).

```text
  ┌─────────────────────────────────────────────────────────────────────┐
  │                     YOUR ROOM'S CANONICAL STORE                     │
  │   Stores BOTH human messages AND agents' final replies (w/ senderId)│
  └───────────────────┬─────────────────────────────────▲───────────────┘
                      │ 1. Read room history            │ 5. Persist single reply
                      ▼                                 │    stamped w/ senderId = turn.callOn.id
  1. Room ──▶ moderator.decide({ room, messages })      │
  2. If !turn.callOn -> stay silent                     │
  3. Format ephemeral egocentric messages (toModelMessages / toOpenAIInput / ...)
  4. Invoke winning 1:1 agent (streaming, tools, abort stay between room & agent)
  5. Persist reply -> re-run step 1 for optional agent-to-agent handoffs
```

**Key rules:**
- **Never persist egocentric messages.** They are ephemeral, per-agent views computed on demand (`role: "assistant"` = this agent; everyone else coalesced into attributed `role: "user"` blocks).
- **Never block human-to-human delivery on `moderator.decide()`.** Save and broadcast human messages immediately, then call `moderator.decide()` out-of-band (e.g., Next.js `after()`, `waitUntil()`, or a background worker).
- **Handoffs are just re-entry.** When an agent finishes and you persist its reply with `senderId = turn.callOn.id`, call `moderator.decide()` again. `excludeLastSpeaker` (default `true`) prevents self-loops, and `maxConsecutiveAgentTurns` (default `10`) acts as a runaway-loop circuit breaker.
- **Silent defer fallback.** If the chosen agent checks private tools and decides not to post, iterate through `turn.ranked.filter((c) => c.eligible)` and pass `{ agentId: candidate.agent.id }` into your outbound formatter. For stateful agents with an established session, save `turn.lastMessageId` as `sinceMessageId` so deferred messages aren't replayed on the next turn.

---

## Recipe 1: Custom Web App + Vercel AI SDK (`ai-moderator/ai`)

> **Requires Vercel AI SDK v5+** (`UIMessage<Meta>`, `ModelMessage`, `FileUIPart`).

Works with any shared room store (Postgres, Convex, Ably, Liveblocks, SSE) holding `UIMessage[]`. Stamp speaker metadata **server-side** on both human ingest and agent replies:

```ts
import { streamText, type UIMessage } from "ai";
import { after } from "next/server";
import { createModerator } from "ai-moderator";
import { fromUIMessages, toModelMessages } from "ai-moderator/ai";

type RoomMeta = {
  senderId: string;
  senderName: string;
  kind: "human" | "agent";
  replyToId?: string;
};
type RoomUIMessage = UIMessage<RoomMeta>;

const moderator = createModerator({
  model: "perplexity/pplx-decider-v1.3", // or "baseten/bison-1" for ZDR
  debounceMs: 800,
  debounceStore: createRedisDebounceStore(redis), // required in multi-instance serverless (see Production Checklist)
  agents: [
    { id: "alex", name: "Alex", role: "Codebase & deploys (GitHub PRs, commits)" },
    { id: "blake", name: "Blake", role: "Observability (Datadog logs, traces, metrics)" },
  ],
});

async function runModeration(roomId: string) {
  const history: RoomUIMessage[] = await db.loadMessages(roomId);
  // By default, fromUIMessages() reads metadata.senderId (or participantId),
  // metadata.senderName (or name), and metadata.kind. Pass getSender/getReplyToId
  // to customize or extract replyToId.
  const messages = fromUIMessages(history, {
    getReplyToId: (m) => m.metadata?.replyToId,
  });

  const turn = await moderator.decide({
    room: { id: roomId, name: "#eng-checkout" },
    messages,
    // Day-2 upgrade: pass known humans & roles (including silent members) for coverage deference
    humans: await db.loadRoomHumans(roomId),
  });
  if (!turn.callOn) return;

  // Abort in-flight agent streams when a human interrupts so built-in `debounceMs`
  // never scores a stale pre-reply snapshot (see Production Checklist §1).
  const signal = createAgentTurnSignal(roomId);
  const res = streamText({
    model: modelFor(turn.callOn.id),
    system: systemFor(turn.callOn.id),
    messages: await toModelMessages(turn),
    abortSignal: signal,
  });

  const replyText = await streamAndBroadcastToClients(roomId, turn.callOn, res.textStream);
  if (signal.aborted || !replyText.trim()) return;

  await db.appendMessage(roomId, {
    id: crypto.randomUUID(),
    role: "assistant",
    parts: [{ type: "text", text: replyText }],
    metadata: { senderId: turn.callOn.id, senderName: turn.callOn.name, kind: "agent" },
  });

  // Re-evaluate for multi-agent handoff (e.g. Blake -> Alex)
  await runModeration(roomId);
}

// Next.js 15+ App Router: `params` is a Promise
export async function POST(
  req: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  const { roomId } = await params;
  const { user, message } = await req.json();
  const stamped: RoomUIMessage = {
    ...message,
    metadata: { senderId: user.id, senderName: user.name, kind: "human" },
  };
  await db.appendAndBroadcast(roomId, stamped);
  abortInFlightAgent(roomId);
  after(async () => {
    try {
      await runModeration(roomId);
    } catch (err) {
      console.error("moderation failed", err);
    }
  });
  return new Response(null, { status: 202 });
}
```

> **Why `POST` returns `202` (not a streamed response):** Unlike stock 1:1 `useChat`, an M:N room decouples message ingestion from agent generation. Human messages persist and fan out immediately over your room's realtime channel (SSE, WebSocket, Convex, Ably), and `after()` runs moderation + any agent reply out-of-band so human-to-human delivery is never blocked.
>
> **Default `fromUIMessages` metadata & multi-step tools:** When `getSender` is omitted, `fromUIMessages()` reads `metadata.senderId` (or `metadata.participantId`), `metadata.senderName` (or `metadata.name`), and `metadata.kind`. If an agent runs multi-step tools, you can persist the full `UIMessage` (including `tool-*` and `reasoning` parts) for your UI to render — `fromUIMessages()` preserves only `text` and `file` (`FileUIPart`) parts and strips private `tool-*`, `reasoning`, and `step-start` parts before peer agents or the decision scorer see them.

---

## Recipe 2: Vercel Chat SDK (`ai-moderator/chat-sdk`)

`fromChatSDK(thread, opts)` is `async` and thread-native: it sorts history chronologically, hydrates `channel.fetchMetadata()` when `channel.name` is `null`, and wraps Slack/Teams attachments lazily so `fetchData()` is never called on quiet turns.

Leave `debounceMs: 0` on `createModerator` when Chat SDK owns `concurrency: "burst" | "queue"`.

```ts
import { Chat, type Message, type SentMessage, type Thread } from "chat";
import { streamText } from "ai";
import { createModerator } from "ai-moderator";
import { toModelMessages } from "ai-moderator/ai";
import { fromChatSDK } from "ai-moderator/chat-sdk";

type ThreadState = { senderMap?: Record<string, string> };
const MAX_SENDER_MAP_ENTRIES = 100;

const moderator = createModerator({
  model: "baseten/bison-1",
  agents: [
    { id: "alex", name: "Alex", role: "Codebase & deploys (GitHub)" },
    { id: "blake", name: "Blake", role: "Observability (Datadog)" },
  ],
});

const bot = new Chat<{ slack: typeof slackAdapter }, ThreadState>({
  userName: "team-bot",
  // configure your Slack/Teams/Discord adapters & state store here
  adapters: { slack: slackAdapter },
  state: stateAdapter,
});

// 1-bot-fronting-N-agents pattern: map sent message IDs -> agentId in thread.state
async function handleTurn(thread: Thread<ThreadState>, trigger: Message) {
  const senderMap = { ...((await thread.state)?.senderMap ?? {}) };
  let lastSent: SentMessage | undefined;

  for (let hop = 0; hop < 3; hop++) {
    const input = await fromChatSDK(thread, {
      // Pass `lastSent` on hops > 0 so Slack history lag cannot omit the just-posted reply
      // and accidentally re-call the same agent.
      trigger: hop === 0 ? trigger : lastSent,
      limit: 50,
      resolveSender: (m) => {
        const mapped = senderMap[m.id];
        return mapped ? { senderId: mapped, kind: "agent" } : undefined;
      },
    });

    // input.room.name passes channel.name through verbatim (no leading "#" added or stripped)
    const humans = await loadKnownHumans(input.room.name);
    const turn = await moderator.decide({ ...input, humans }, { signal: thread.signal });
    if (!turn.callOn) return;

    const res = streamText({
      model: modelFor(turn.callOn.id),
      system: systemFor(turn.callOn.id),
      messages: await toModelMessages(turn),
      abortSignal: thread.signal,
    });

    // Use `res.textStream` for clean text streaming; use `res.fullStream` only if
    // your Chat SDK adapter explicitly handles tool/reasoning stream parts.
    const sent = await thread.post(res.textStream);
    lastSent = sent;

    // Bound `senderMap` so thread.state does not grow without limit in long threads
    senderMap[sent.id] = turn.callOn.id;
    const entries = Object.entries(senderMap).slice(-MAX_SENDER_MAP_ENTRIES);
    await thread.setState({ senderMap: Object.fromEntries(entries) });
  }
}

async function safeHandleTurn(thread: Thread<ThreadState>, message: Message) {
  try {
    await handleTurn(thread, message);
  } catch (err) {
    console.error("moderation failed", err);
  }
}

bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await safeHandleTurn(thread, message);
});

bot.onSubscribedMessage(async (thread, message) => {
  await safeHandleTurn(thread, message);
});

// For ambient / unmentioned monitoring in designated channels, also wire:
// bot.onNewMessage(regex, async (thread, message) => { ... });
```

> **Chat SDK & Slack notes:**
> - **`limit` vs. prompt caching:** Passing a small `limit` (e.g. `20`) bounds `fetchMessages` latency, but once a thread grows past `limit`, the sliding window shifts the head of `messages` on every turn and reduces provider prompt-cache hits. Use a higher `limit` (or omit it for moderate threads) when prompt-cache stability matters more than fetch size.
> - **Multi-agent display in Slack:** With one Slack app fronting N agents, you can distinguish speakers by prefixing messages (e.g. `**Alex:** ...`), posting with custom username/icon via the `chat:write.customize` scope, or running separate Slack bot apps (in which case `author.userId` distinguishes agents natively).
> - **Required Slack scopes:** Grant `files:read` (for lazy attachment hydration via `fetchData()`), `channels:read` / `groups:read` (for `channel.fetchMetadata()` in public/private channels), `channels:history` / `groups:history` (for `thread.adapter.fetchMessages()`), and `users:read` (for author display names).
> - **Human roster IDs:** `HumanParticipant.id` must match Slack's `author.userId` (unless remapped via `resolveSender`) so incoming messages bind to your human roles instead of auto-inferring duplicates.
> - **Webhook error handling:** `moderator.decide()` throws on transient Gateway errors or `thread.signal` aborts — wrap `handleTurn` in `try/catch` so Slack webhooks still return `200` instead of retrying on `500`.

---

## Recipe 3: Stateful OpenAI Responses API (`ai-moderator/openai`)

Each agent keeps its own isolated `previous_response_id` per `(roomId, agentId)`. Pass `mode: "full"` on Turn 1 (or if a 30-day session expired) and `mode: "delta"` once `previous_response_id` exists.

```ts
import OpenAI from "openai";
import {
  agentRoomSummary,
  type AgentParticipant,
  type RoomContext,
  type RoomMessage,
} from "ai-moderator";
import { toOpenAIInput } from "ai-moderator/openai";

const openai = new OpenAI();

// Compute a static room summary from the fixed agent roster (avoid injecting
// dynamically changing human rosters into `instructions` on every turn, which
// busts provider prompt caches).
const staticSummaryFor = (room: RoomContext, agent: AgentParticipant) =>
  agentRoomSummary(room, { agents }, agent);

async function onRoomMessage(room: RoomContext, messages: RoomMessage[]) {
  const turn = await moderator.decide({ room, messages });
  if (!turn.callOn) return;

  // Iterate eligible candidates (starts with `turn.callOn` at index 0) to support
  // silent defer fallback if the top agent decides not to post.
  for (const candidate of turn.ranked.filter((c) => c.eligible)) {
    const agent = candidate.agent;
    const session = await sessionStore.get(room.id, agent.id); // { prevResponseId?: string; cursorId?: string }
    const mode = session?.prevResponseId ? "delta" : "full";
    const input = await toOpenAIInput(turn, {
      agentId: agent.id,
      mode,
      sinceMessageId: session?.cursorId,
    });
    if (input.length === 0) continue;

    const res = await openai.responses.create({
      model: "gpt-4.1",
      // OpenAI does not persist `instructions` across previous_response_id turns
      instructions: `${systemFor(agent.id)}\n\n${staticSummaryFor(room, agent)}`,
      previous_response_id: session?.prevResponseId,
      input,
    });

    // Gate session advancement, DB persist, and broadcast strictly on completed success.
    // Never advance `cursorId` on failed/incomplete/aborted turns.
    if (res.status !== "completed") return;

    const replyText = res.output_text.trim();
    if (!replyText) {
      // Agent silently deferred: advance cursor for this established session, then try next eligible candidate
      await sessionStore.set(room.id, agent.id, {
        prevResponseId: res.id,
        cursorId: turn.lastMessageId,
      });
      continue;
    }

    await sessionStore.set(room.id, agent.id, {
      prevResponseId: res.id,
      cursorId: turn.lastMessageId,
    });

    const nextMessages = await db.appendAndBroadcast(room.id, {
      id: res.id,
      senderId: agent.id,
      content: replyText,
    });

    // Re-enter for natural agent-to-agent handoffs (e.g. Blake -> Alex)
    await onRoomMessage(room, nextMessages);
    return;
  }
}
```

> **Delta safety:** When `sinceMessageId` is provided (e.g. `turn.lastMessageId`), `mode: "delta"` slices starting after `sinceMessageId` and filters out this agent's own messages — preventing self-replay while still preserving concurrent human messages that landed mid-generation.

---

## Recipe 4: Anthropic Claude Agent SDK (`ai-moderator/claude`)

`toClaudeInput(turn, opts)` returns `{ prompt, message, release }` where `prompt` is an open `AsyncIterable<SDKUserMessage>` held open until `release()` is called — preventing `Error: Stream closed` when Claude runs MCP tools or hooks. `release()` is **idempotent**, so calling it both when `ev.type === "result"` arrives and inside `finally` is safe and recommended.

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { RoomContext, RoomMessage } from "ai-moderator";
import { toClaudeInput } from "ai-moderator/claude";

async function onRoomMessage(room: RoomContext, messages: RoomMessage[]) {
  const turn = await moderator.decide({ room, messages });
  if (!turn.callOn) return;

  for (const candidate of turn.ranked.filter((c) => c.eligible)) {
    const agent = candidate.agent;
    const session = await sessionStore.get(room.id, agent.id); // { sessionId?: string; cursorId?: string }
    const mode = session?.sessionId ? "delta" : "full";

    const { prompt, message, release } = await toClaudeInput(turn, {
      agentId: agent.id,
      mode,
      sessionId: session?.sessionId, // omit on Turn 1 cold start
      sinceMessageId: session?.cursorId,
    });
    if (!message) {
      release();
      continue;
    }

    let sid = session?.sessionId;
    let reply = "";
    let succeeded = false;
    try {
      for await (const ev of query({ prompt, options: { resume: sid } })) {
        if (ev.type === "system" && ev.subtype === "init") sid = ev.session_id;
        if (ev.type === "result") {
          sid = ev.session_id;
          if (ev.subtype === "success") {
            succeeded = true;
            reply = ev.result;
          }
          release(); // idempotent: closes stdin cleanly once result arrives
        }
      }
    } finally {
      release(); // idempotent: guarantees cleanup on throw/abort
    }

    // Never advance cursorId on error/abort or without an established sessionId
    if (!succeeded || !sid) return;

    await sessionStore.set(room.id, agent.id, {
      sessionId: sid,
      cursorId: turn.lastMessageId,
    });

    if (!reply.trim()) {
      // Agent silently deferred: try next eligible candidate
      continue;
    }

    const nextMessages = await db.appendAndBroadcast(room.id, {
      id: crypto.randomUUID(),
      senderId: agent.id,
      content: reply.trim(),
    });

    // Re-enter for natural agent-to-agent handoffs
    await onRoomMessage(room, nextMessages);
    return;
  }
}
```

---

## Recipe 5: LangGraph (`ai-moderator/langgraph`)

Give each agent its own isolated `thread_id` (`${room.id}:${agent.id}`) so peer graphs never clobber checkpoints. `toLangGraphMessages` attaches deterministic `id`s for idempotent `messagesStateReducer` retries, and `fromLangGraphMessages` strips `ToolMessage`, `SystemMessage`, and tool-call-only `AIMessage`s.

Always pass the **full room agent roster** to `moderator.decide()` so the moderator recognizes every agent's historical turns (for `excludeLastSpeaker`, trailing-turn counting, and participant attribution). Handle HITL `interrupt()` pauses or busy locks host-side before invoking the winning agent:

```ts
import { fromLangGraphMessages, toLangGraphMessages } from "ai-moderator/langgraph";

const turn = await moderator.decide({
  room,
  agents: allAgents, // keep full room roster so history attribution & turn counting stay accurate
  messages: fromLangGraphMessages(roomHistory),
});
if (!turn.callOn) return;

for (const candidate of turn.ranked.filter((c) => c.eligible)) {
  const agent = candidate.agent;
  const threadId = `${room.id}:${agent.id}`;

  // Host-side check: skip agents currently paused on a HITL interrupt()
  const st = await graphs[agent.id].getState({ configurable: { thread_id: threadId } });
  if (st.tasks?.some((t) => t.interrupts?.length)) continue;

  const session = await sessionStore.get(room.id, agent.id);
  const input = await toLangGraphMessages(turn, {
    agentId: agent.id,
    mode: session?.initialized ? "delta" : "full",
    sinceMessageId: session?.cursorId,
    dialect: "core", // or "sdk" for LangGraph Server wire `image_url`
  });
  if (input.length === 0) continue;

  await graphs[agent.id].invoke(
    { messages: input },
    { configurable: { thread_id: threadId } },
  );
  break;
}
```

---

## Production Checklist

### 1. Multi-instance serverless `DebounceStore` (Redis example)
The default in-memory `createMemoryDebounceStore()` works in single-process Node/Bun/Durable Objects. Across multiple serverless instances (e.g., Vercel Functions with `after()`), pass a shared `DebounceStore`:

```ts
import type { DebounceStore } from "ai-moderator";

function createRedisDebounceStore(redis: RedisClient): DebounceStore {
  return {
    async bump(roomId, activeUntil) {
      const key = `aimod:debounce:${roomId}`;
      const epoch = await redis.hincrby(key, "epoch", 1);
      await redis.hset(key, "activeUntil", String(activeUntil));
      await redis.pexpire(key, 60_000);
      return epoch;
    },
    async get(roomId) {
      const raw = await redis.hgetall(`aimod:debounce:${roomId}`);
      if (!raw?.epoch) return null;
      return { epoch: Number(raw.epoch), activeUntil: Number(raw.activeUntil ?? 0) };
    },
  };
}
```

> **Built-in `debounceMs` vs. host-side debouncing:** Because `messages` is loaded before `decide()` sleeps, built-in `debounceMs` assumes you either abort/discard in-flight agent replies when a human interrupts or don't persist concurrent agent turns mid-burst. If an in-flight agent can persist a reply while a human debounce is sleeping, the agent's handoff call yields `skipReason: "superseded"` without bumping the epoch and the waking human `decide()` scores its pre-reply `messages` snapshot (missing the agent reply and bypassing `excludeLastSpeaker` for it). In that architecture, leave `debounceMs: 0` and debounce in your host *before* loading `messages` from your store.

### 2. Day-1 vs. Day-2 human rosters
- **Day 1:** Omit `humans` on `decide()`. Humans are auto-inferred from `messages` — clear agent questions, bursts, stack traces, sarcasm, and banter work immediately with zero profile refactoring.
- **Day 2:** Pass `humans: [{ id, name, role }]` (including silent room members like a Release Manager or Frontend Lead) to unlock human-coverage deference (e.g., staying quiet in `#release-management` while answering in `#slt`).

### 3. Stateful session serialization & busy agents
Because `ai-moderator` stops right at invoking the winning agent, protect stateful per-agent sessions (`previous_response_id`, Claude `resume`, library-mode LangGraph `thread_id`) with a per-`(roomId, agentId)` lock/mutex in your host. Keep `agents` on `decide()` as the full room roster (omitting a busy or paused agent from `agents` causes its prior messages to be misclassified as human turns and breaks `excludeLastSpeaker` / `maxConsecutiveAgentTurns`), and handle busy/paused state host-side (e.g., queuing behind the per-`(roomId, agentId)` lock or skipping to the next eligible candidate in `turn.ranked`).

### 4. Telemetry & eval flywheel (`afterDecision`)
Pass `afterDecision({ input, result })` to `createModerator()` to log `result.callOn`, `result.skipReason`, `result.ranked`, `result.scores?.respondent`, `result.scores?.latencyMs`, and `result.scores?.costUsd` asynchronously. Errors thrown inside `afterDecision` are caught and never affect `decide()`.

### 5. Prompt caching
`windowSize` (default `20`) only limits how many messages are sent to the decision model. Onward `toEgocentricMessages` / `toModelMessages` / `toOpenAIInput` / `toLangGraphMessages` are strictly append-only and deterministic so provider prompt caches hit on every turn. Do not inject mutable per-turn text (such as a dynamically changing human roster via `agentRoomSummary`) into your agent's `system` prompt or `instructions` on every turn.
