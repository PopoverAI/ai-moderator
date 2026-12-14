# API Reference

Complete reference for `ai-moderator` core types, runtime semantics, and all five subpath adapters.

---

## Install & Auth

- **Runtime:** Node.js `>= 22.0.0` (ESM-only, zero runtime dependencies)
- **Install:**

```bash
pnpm add ai-moderator
```

- **Authentication:** By default, passing `model` to `createModerator()` uses `createGatewayScorer()`, which calls the Vercel AI Gateway Decisions API (`https://ai-gateway.vercel.sh/v1/decisions`) and reads `process.env.AI_GATEWAY_API_KEY` unless `apiKey` is passed explicitly.

```ts
import { createGatewayScorer, createModerator } from "ai-moderator";

// Option 1: Vercel AI Gateway via AI_GATEWAY_API_KEY env var
const mod1 = createModerator({
  model: "perplexity/pplx-decider-v1.3", // or "baseten/bison-1" for ZDR
});

// Option 2: Explicit Gateway scorer configuration
const mod2 = createModerator({
  scorer: createGatewayScorer({
    model: "baseten/bison-1",
    apiKey: process.env.MY_GATEWAY_KEY,
    baseUrl: "https://ai-gateway.vercel.sh/v1/decisions", // default
  }),
});

// Option 3: Custom or mock DecisionScorer (no Gateway key required)
const mod3 = createModerator({
  scorer: myCustomScorer,
});
```

`createModerator()` throws if neither `model` nor `scorer` is provided.

---

## Core Package (`ai-moderator`)

### Functions

```ts
export function createModerator(config: ModeratorConfig): Moderator;

export function createGatewayScorer(options: GatewayScorerOptions): DecisionScorer;

export function createMemoryDebounceStore(): DebounceStore;

export function buildEgocentricMessages(input: BuildEgocentricInput): EgocentricMessage[];

export function agentRoomSummary(
  room: RoomContext,
  participants: { agents: AgentParticipant[]; humans?: HumanParticipant[] },
  agent: AgentParticipant,
): string;
```

`agentRoomSummary()` formats a concise one-line participant roster string for system prompts, e.g.:
`You are Alex (Codebase specialist) in #eng-checkout — Checkout service ops. Other participants: Maya (human, PM), Blake (agent, Observability specialist).`

### Core Interfaces

```ts
export interface RoomContext {
  id: string;
  /** Bare channel/room name, e.g. "#eng-checkout" or "#release-management". */
  name?: string;
  /** Optional short room purpose (never required; bare name + roles often suffices). */
  description?: string;
}

export interface HumanParticipant {
  id: string;
  name: string;
  /** Optional human role/title (e.g. "Release Manager", "CPO") — improves coverage judgment. */
  role?: string;
}

export interface AgentParticipant {
  id: string;
  name: string;
  /** What this agent owns / can do (e.g. "Observability specialist — Datadog logs & traces"). */
  role: string;
  /** Static probability cutoff in [0, 1] to take a turn (default: 0.5). Higher = quieter. */
  threshold?: number;
}

export type SenderKind = "human" | "agent" | "system";

export interface SenderInfo {
  senderId: string;
  name?: string;
  kind?: SenderKind;
}

export type MessagePart =
  | { type: "text"; text: string }
  | {
      type: "file";
      mediaType: string;
      url?: string;
      /** Raw bytes (`Uint8Array`), raw base64 string, or a `data:<mime>;base64,...` URI. */
      data?: string | Uint8Array;
      /**
       * Lazy byte loader (e.g. for auth-gated Slack/Teams attachments).
       * Never called during `moderator.decide()`; materialized only when an outbound
       * adapter formats messages for a called-on agent.
       */
      fetchData?: () => Promise<Uint8Array>;
      filename?: string;
    };

export interface RoomMessage {
  id: string;
  senderId: string;
  /** Optional inline author metadata (auto-infers humans, webhooks, and drive-by senders). */
  sender?: { name: string; kind: SenderKind };
  content: string | MessagePart[];
  /** Message ID this message directly replies to / quotes (disambiguates interleaved chat). */
  replyToId?: string;
  createdAt?: number | string | Date;
  /** Optional escape hatch for the caller's native message object (unused by core scorer). */
  raw?: unknown;
}
```

### Debounce & Scorer Interfaces

```ts
export interface DebounceState {
  epoch: number;
  /** Epoch timestamp (ms) until which a human burst debounce is active. */
  activeUntil: number;
}

export interface DebounceStore {
  bump(roomId: string, activeUntil: number): Promise<number>;
  get(roomId: string): Promise<DebounceState | null>;
}

export interface GatewayScorerOptions {
  model: string;
  apiKey?: string;
  /** Defaults to "https://ai-gateway.vercel.sh/v1/decisions". */
  baseUrl?: string;
}

export interface ScorerInput {
  room: RoomContext;
  humans: HumanParticipant[];
  agents: AgentParticipant[];
  eligibleAgents: AgentParticipant[];
  messages: RoomMessage[];
}

export interface DecisionScores {
  respondent: { agent: number; human: number; none: number };
  bestAgent: Record<string, number> & { none: number };
  model: string;
  latencyMs: number;
  costUsd?: number;
}

export interface DecisionScorer {
  score(input: ScorerInput, opts?: { signal?: AbortSignal }): Promise<DecisionScores>;
}
```

### Moderator & Result Interfaces

```ts
export interface RankedCandidate {
  agent: AgentParticipant;
  selectionProbability: number;
  threshold: number;
  /** True when P(respondent = agent) >= threshold AND agent beats best_agent = "none". */
  eligible: boolean;
}

export interface ModeratorConfig {
  /** Vercel AI Gateway decision model ID, e.g. "baseten/bison-1" or "perplexity/pplx-decider-v1.3". */
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Optional custom/mock decision scorer (alternative to `model`). */
  scorer?: DecisionScorer;
  /** Agents in the room (overridable per `decide()` call for dynamic rosters). */
  agents?: AgentParticipant[];
  /** Default probability cutoff when an agent omits `threshold` (default: 0.5). */
  defaultThreshold?: number;
  /** Optional human-message burst debounce window in ms (default: 0 = off). */
  debounceMs?: number;
  /** Optional shared epoch store for `debounceMs > 0` in multi-instance serverless (default: in-memory). */
  debounceStore?: DebounceStore;
  /** Runaway-loop circuit breaker: stops after N consecutive trailing agent turns (default: 10; `null` disables). */
  maxConsecutiveAgentTurns?: number | null;
  /** Mechanically exclude `lastSpeaker` when it is an agent (default: true). */
  excludeLastSpeaker?: boolean;
  /** Rolling window sent to the decision model ONLY (default: 20). Never truncates egocentric output. */
  windowSize?: number;
  /** Optional async fire-and-forget telemetry/logging hook (errors are swallowed). */
  afterDecision?: (event: {
    input: DecideInput;
    result: ModerationResult;
  }) => void | Promise<void>;
}

export interface DecideInput {
  room: RoomContext;
  messages: RoomMessage[];
  /** Override `config.agents` for dynamic rosters. */
  agents?: AgentParticipant[];
  /**
   * Optional known humans in attendance (including silent members & roles).
   * If omitted, humans are auto-inferred from `messages`.
   */
  humans?: HumanParticipant[];
}

export interface DecideOptions {
  /** Standard JS AbortSignal to cancel the upstream decision-model HTTP call or debounce wait. */
  signal?: AbortSignal;
}

export interface EgocentricMessage {
  id: string;
  role: "user" | "assistant";
  content: string | MessagePart[];
}

export interface EgocentricMessagesOptions {
  /** Target agent (defaults to `result.callOn.id`; pass another eligible agent from `ranked` on defer). */
  agentId?: string;
  /**
   * - "full" (default): full room history passed in `messages` from this agent's POV (never head-truncated).
   * - "delta": unseen messages since `sinceMessageId` (filtering out self-replies) or since this agent's own last message.
   */
  mode?: "full" | "delta";
  /** Explicit cursor override for stateful agents (e.g. `prevTurn.lastMessageId` after a silent defer). */
  sinceMessageId?: string;
}

export interface BuildEgocentricInput {
  room: RoomContext;
  agents: AgentParticipant[];
  humans: HumanParticipant[];
  messages: RoomMessage[];
  agentId: string;
  mode?: EgocentricMessagesOptions["mode"];
  sinceMessageId?: string;
}

export interface ModerationResult {
  /** The agent chosen to speak next, or `null` if no agent should speak. */
  callOn: AgentParticipant | null;
  /** Present only when `callOn === null` (why no agent was called on). */
  skipReason?: "quiet" | "capped" | "superseded";
  /** ID of the latest message in `input.messages` (save as `sinceMessageId` on silent defer). */
  lastMessageId?: string;
  /** All scored candidates ordered by `selectionProbability` desc (filter `c.eligible` for defer fallbacks). */
  ranked: RankedCandidate[];
  /** Raw probabilities & telemetry (omitted if mechanically short-circuited or superseded before scoring). */
  scores?: DecisionScores;
  /**
   * Format the bound room snapshot into canonical append-only egocentric 1:1 messages.
   * Throws if `callOn === null` and `opts?.agentId` is omitted.
   */
  toEgocentricMessages(opts?: EgocentricMessagesOptions): EgocentricMessage[];
}

export interface Moderator {
  decide(input: DecideInput, opts?: DecideOptions): Promise<ModerationResult>;
}
```

### `ModeratorConfig` Defaults

| Option | Default | Notes |
|---|---|---|
| `defaultThreshold` | `0.5` | Used when `agent.threshold` is omitted |
| `debounceMs` | `0` | Off by default |
| `debounceStore` | `createMemoryDebounceStore()` | In-memory; pass a shared store (e.g., Redis) for multi-instance serverless |
| `maxConsecutiveAgentTurns` | `10` | Set `null` to disable |
| `excludeLastSpeaker` | `true` | Excludes the last speaker from `eligibleAgents` when it is an agent |
| `windowSize` | `20` | Limits messages sent to the decision scorer only; never truncates `toEgocentricMessages()` |

---

## Runtime Semantics

### Debounce (`debounceMs`)

When `debounceMs > 0`:
- **Human / non-agent last message:** `decide()` calls `debounceStore.bump(room.id, Date.now() + debounceMs)`, sleeps for `debounceMs` (rejecting immediately if `opts.signal` aborts), and re-reads `debounceStore.get(room.id)`. If a newer human message bumped the epoch during the sleep, `decide()` returns `{ callOn: null, skipReason: "superseded", ranked: [] }` without calling the scorer. A second epoch check runs after `scorer.score()` completes; if superseded in flight, `decide()` returns `{ callOn: null, skipReason: "superseded", ranked: [], scores }`.
- **Agent last message:** `decide()` does **not** bump the epoch and does **not** sleep. It evaluates immediately unless `debounceStore.get(room.id)` reports `activeUntil > Date.now()` (a human burst is currently active), in which case it yields `{ callOn: null, skipReason: "superseded", ranked: [] }`.
- **Snapshot freshness caveat:** Because `messages` is passed by value before `decide()` sleeps, an in-flight agent reply persisted while a human debounce is sleeping yields `skipReason: "superseded"` without bumping the epoch — so the waking human `decide()` will score and format its stale pre-reply `messages` snapshot (missing the agent reply and bypassing `excludeLastSpeaker` for it). Hosts that allow in-flight agents to finish and persist during human bursts without aborting them should debounce *before* loading `messages` (leaving `debounceMs: 0`) rather than relying on built-in `debounceMs`.

### Egocentric Format B Syntax

`toEgocentricMessages()` (and `buildEgocentricMessages()`) rewrites `RoomMessage[]` from a single agent's 1:1 POV:

- **Own turns (`msg.senderId === agentId`):** emitted as `{ id: msg.id, role: "assistant", content: msg.content }` with raw, unprefixed content.
- **All other turns:** consecutive non-self messages are coalesced into one `role: "user"` message with deterministic ID ``ego:${room.id}:${agentId}:${firstId}..${lastId}``.
- **Speaker attribution prefix:**
  - Standard: `[Name (human)]: text`, `[Name (agent)]: text`, or `[Name (system)]: text` (speaker resolved from `agents` → `humans` → `msg.sender` → fallback `{ name: msg.senderId, kind: "human" }`).
  - With `replyToId` matching a message in `messages`: `[Name (human), replying to TargetName]: text`.
  - Text-only coalesced batches are joined with `"\n"` into a single `string`.
  - Batches containing any `file` part emit `MessagePart[]`. If a message begins with a `text` part, the prefix is prepended to that text part. On attachment-only or file-first messages, a leading `{ type: "text", text: "[Name (human)]:" }` part is emitted immediately before the file parts so attribution is never lost.

### `delta` Mode

When `mode: "delta"` is passed to `toEgocentricMessages()` or any outbound adapter:
- `lastOwnIdx` is the index of the last message in `messages` where `senderId === agentId` (or `-1` if the agent has not spoken).
- `sinceIdx` is the index of the message where `id === sinceMessageId` (or `-1` if `sinceMessageId` is omitted or not present in `messages`).
- **When `sinceMessageId` is found (`sinceIdx !== -1`):** slices starting at `sinceIdx + 1` and filters out any message where `senderId === agentId`. This prevents self-replay while still preserving concurrent human/peer messages that landed while this agent was generating.
- **When `sinceMessageId` is omitted or out-of-window (`sinceIdx === -1`):** slices starting at `lastOwnIdx + 1` (or index `0` if the agent has never spoken in the provided array).
- **At HEAD:** if no non-self messages remain after the cursor, returns `[]`.

### Attachment MIME Types & Lazy Materialization

- **Supported native MIME types:** `image/jpeg`, `image/png`, `image/gif`, `image/webp`, and `application/pdf` (note: LangGraph `dialect: "sdk"` emits native `image_url` for raster images only and degrades PDFs to text).
- **Unsupported MIME types** (e.g. `image/svg+xml`, `application/octet-stream`): degrade cleanly to `{ type: "text", text: "[attached: filename (mediaType)]" }` (or `[attached: mediaType]` if `filename` is omitted) without throwing.
- **Assistant-authored files:** outbound adapters downgrade file parts on `role: "assistant"` turns to text (`[shared file: filename]` or `[shared file: mediaType]`).
- **Decision scorer:** `createGatewayScorer()` summarizes file parts in the transcript as `[attached: filename (mediaType)]` (or `[attached: mediaType]`) and **never** calls `fetchData()`. Lazy `fetchData()` loaders are only materialized when an outbound adapter formats messages for a called-on agent.

### `turn.ranked` Ordering & Eligibility

- `turn.ranked` contains every agent in `eligibleAgents`, sorted descending by `selectionProbability` (`scores.bestAgent[agent.id] ?? 0`).
- A candidate is `eligible: true` when `scores.respondent.agent >= candidate.threshold` **and** `candidate.selectionProbability > (scores.bestAgent.none ?? 0)`.
- `turn.callOn` is the first candidate in `turn.ranked` with `eligible: true` (or `null` if none are eligible). When all agents share the same threshold — or when the top-ranked agent meets its threshold — `turn.callOn` is at `turn.ranked[0]`, and `turn.ranked.filter((c) => c.eligible)` always starts with `turn.callOn` at index `0` when granted.

### Errors & Cancellation

- `createModerator()` throws synchronously if neither `model` nor `scorer` is provided.
- `decide()` rejects (throws) on missing `AI_GATEWAY_API_KEY`, non-2xx Gateway responses, network errors, or `opts.signal` aborts (`AbortError`). It intentionally does **not** fail quiet — wrap `decide()` in `try/catch` in webhook handlers or background jobs so transient outages are logged without crashing or triggering webhook retries.
- `afterDecision` runs fire-and-forget; errors thrown inside `afterDecision` are caught and never reject `decide()`.

---

## Subpath Adapters

### Vercel AI SDK (`ai-moderator/ai`)

> Targets **Vercel AI SDK v5+** (`UIMessage<Meta>`, `ModelMessage`, `FileUIPart`).

```ts
export interface UIMessageLike<TMeta = unknown> {
  id: string;
  role: string;
  parts: ReadonlyArray<unknown>;
  metadata?: TMeta;
}

export interface FromUIMessagesOptions<TMsg extends UIMessageLike = UIMessageLike> {
  /** Defaults to reading `metadata.senderId` / `metadata.participantId`, `metadata.senderName` / `metadata.name`, and `metadata.kind`. */
  getSender?: (msg: TMsg) => SenderInfo;
  getReplyToId?: (msg: TMsg) => string | undefined;
}

export type StructuralAiTextPart = { type: "text"; text: string };
export type StructuralAiFilePart = {
  type: "file";
  data: string | Uint8Array | URL;
  mediaType: string;
  filename?: string;
};
export type StructuralModelMessage =
  | { role: "user"; content: string | Array<StructuralAiTextPart | StructuralAiFilePart> }
  | { role: "assistant"; content: string };

export function fromUIMessages<TMsg extends UIMessageLike = UIMessageLike>(
  messages: ReadonlyArray<TMsg>,
  opts?: FromUIMessagesOptions<TMsg>,
): RoomMessage[];

export async function toModelMessages(
  result: ModerationResult,
  opts?: EgocentricMessagesOptions, // defaults to { mode: "full" }
): Promise<StructuralModelMessage[]>;
```

- **`fromUIMessages` default metadata convention:** when `getSender` is omitted, reads `metadata.senderId` (or `metadata.participantId`, falling back to `msg.role`), `metadata.senderName` (or `metadata.name`), and `metadata.kind` (`"human" | "agent" | "system"`, falling back to `msg.role === "system" ? "system" : msg.role === "assistant" ? "agent" : "human"`). Preserves `text` and `file` parts; strips `tool-*`, `reasoning`, `step-start`, and other non-visible parts; drops messages with no visible parts.
- **`toModelMessages`:** defaults to `mode: "full"`. Materializes lazy `fetchData()` bytes into `Uint8Array`, parses `data:` URIs to base64 strings, wraps `http:`/`https:` URLs in `URL`, degrades unsupported MIME types or relative URLs to text, and downgrades assistant files to text.

### Vercel Chat SDK (`ai-moderator/chat-sdk`)

```ts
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
  /** Escape hatch for 1-bot-fronting-N-agents (or platform userId -> agent.id mapping). */
  resolveSender?: (msg: TMsg | TTrigger) => SenderInfo | undefined;
}

export async function fromChatSDK<
  TMsg extends ChatSDKMessageLike = ChatSDKMessageLike,
  TTrigger extends ChatSDKMessageLike = TMsg,
>(
  thread: ChatSDKThreadLike<TMsg>,
  opts?: FromChatSDKOptions<TMsg, TTrigger>,
): Promise<Pick<DecideInput, "room" | "messages">>;
```

- **Return shape:** `Promise<Pick<DecideInput, "room" | "messages">>` (merge additional fields like `{ ...input, humans }` when calling `moderator.decide()`).
- **Author mapping:** defaults to `senderId = author.userId`, `name = author.fullName || author.userName || senderId`, and `kind = author.isSystem ? "system" : (author.isBot === true || author.isMe) ? "agent" : "human"`. `resolveSender` can override any of `senderId`, `name`, or `kind`.
- **History, replies & attachments:** hydrates `thread.channel.fetchMetadata()` when `thread.channel.name` is `null` and passes the returned channel name through verbatim (without adding or stripping a leading `#`; `room.name` is omitted if `null` or empty), appends `opts.trigger` if absent from fetched history, sorts chronologically by `metadata.dateSent` when dates are present, forwards `replyTo?.id` to `RoomMessage.replyToId`, and wraps `Blob` / `fetchData` attachments lazily so no bytes are fetched during `fromChatSDK()` or `decide()`.

### OpenAI Responses API (`ai-moderator/openai`)

```ts
export type StructuralOpenAIInputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; detail: "low" | "high" | "auto"; image_url?: string }
  | { type: "input_file"; filename?: string; file_data?: string; file_url?: string };

export type StructuralOpenAIInputItem =
  | { type: "message"; role: "user"; content: string | StructuralOpenAIInputContent[] }
  | { type: "message"; role: "assistant"; content: string };

export async function toOpenAIInput(
  result: ModerationResult,
  opts?: EgocentricMessagesOptions, // defaults to { mode: "full" }
): Promise<StructuralOpenAIInputItem[]>;
```

- Emits `input_image` (`detail: "auto"`) for supported raster images and `input_file` (defaulting `filename` to `"attachment.pdf"`) for PDFs. Unsupported MIME types degrade to `input_text`.

### Anthropic Claude Agent SDK (`ai-moderator/claude`)

```ts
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
  /** Idempotent: call once `query()` emits its `result` and in `finally` to close stdin cleanly. */
  release: () => void;
}

export async function toClaudeInput(
  result: ModerationResult,
  opts?: ToClaudeInputOptions, // defaults to { mode: "full" }
): Promise<ClaudeInputResult>;
```

- Because Claude Agent SDK `query()` deprecates assistant prompt entries, multi-turn history (e.g., Turn 1 cold start) is folded into a single `user` message with own historical turns prefixed as `[${selfName} (you)]: ...`.
- `release()` is idempotent — calling it both when `ev.type === "result"` arrives and again inside `finally` is safe and recommended.

### LangGraph (`ai-moderator/langgraph`)

```ts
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

export function fromLangGraphMessages<TMsg extends LangGraphMessageLike = LangGraphMessageLike>(
  messages: ReadonlyArray<TMsg>,
  opts?: FromLangGraphOptions<TMsg>,
): RoomMessage[];

export async function toLangGraphMessages(
  result: ModerationResult,
  opts?: ToLangGraphOptions, // defaults to { mode: "full", dialect: "core" }
): Promise<StructuralLangGraphMessage[]>;
```

- **`fromLangGraphMessages` filtering:** strips `tool`, `system`, `function`, and `remove` message types (detected via `_getType()`, `getType()`, `type`, or `role`), extracts visible `text`, `image_url`, `image`, and `file` content blocks, and drops messages with zero visible parts (such as pure tool-call-only `AIMessage`s). Falls back to `id: \`lg-${i}\`` when `msg.id` is missing.
- **`toLangGraphMessages` dialects:**
  - `dialect: "core"` (default): emits LangChain Core v1 content blocks (`type: "image"` for raster images, `type: "file"` for PDFs, with `source_type: "base64" | "url"`).
  - `dialect: "sdk"`: emits LangGraph Server wire `{ type: "image_url", image_url: { url } }` for raster images and degrades PDFs/other files to text.
  - Preserves deterministic `id` on every message for idempotent `messagesStateReducer` retries.

---

## Testing Utilities (`ai-moderator/testing`)

```ts
export interface MockScorer extends DecisionScorer {
  calls: ScorerInput[];
}

export function createMockScorer(
  fn: (
    input: ScorerInput,
    opts?: { signal?: AbortSignal },
  ) => Partial<DecisionScores> | Promise<Partial<DecisionScores>>,
): MockScorer;

export function runInboundAdapterSuite<TRaw>(opts: InboundAdapterSuiteOptions<TRaw>): void;

export function runOutboundAdapterSuite<TItem>(opts: OutboundAdapterSuiteOptions<TItem>): void;
```

See [Writing Adapters](writing-adapters.md) for the full `TestRunner`, `InboundAdapterSuiteOptions`, `OutboundAdapterSuiteOptions` interfaces, fixture contracts, and asserted cases.
