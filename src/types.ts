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
      data?: string | Uint8Array;
      /**
       * Lazy byte loader (e.g. for auth-gated Slack/Teams attachments).
       * Never called during `moderator.decide()`; materialized only when an outbound
       * adapter formats messages for a called-on agent.
       */
      fetchData?: () => Promise<Uint8Array>;
      filename?: string;
    };

/**
 * Shared, room-visible message only (text + files/attachments; private agent tool traces stay private).
 */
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

export interface DebounceState {
  epoch: number;
  /** Epoch timestamp (ms) until which a human burst debounce is active. */
  activeUntil: number;
}

/**
 * Optional shared epoch store used ONLY when `debounceMs > 0` across multiple serverless instances.
 * Defaults to an in-memory store.
 */
export interface DebounceStore {
  bump(roomId: string, activeUntil: number): Promise<number>;
  get(roomId: string): Promise<DebounceState | null>;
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
  /** Agents in the room (overridable per `decide()` call for dynamic rosters or masking busy agents). */
  agents?: AgentParticipant[];
  /** Default probability cutoff when an agent omits `threshold` (default: 0.5). */
  defaultThreshold?: number;
  /**
   * Optional human-message burst debounce window in ms (default: 0 = off).
   * Handled internally on naive `decide()` calls: newer human calls supersede older sleeping calls.
   * Agent turns evaluate immediately unless a human burst window is already active.
   */
  debounceMs?: number;
  /** Optional shared epoch store for `debounceMs > 0` in multi-instance serverless (default: in-memory). */
  debounceStore?: DebounceStore;
  /**
   * Runaway-loop circuit breaker (not a politeness setting).
   * Stops after N consecutive trailing agent turns. Default: 10. Set `null` to disable.
   */
  maxConsecutiveAgentTurns?: number | null;
  /** Mechanically exclude `lastSpeaker` when it is an agent (default: true). */
  excludeLastSpeaker?: boolean;
  /**
   * Rolling window sent to the decision model ONLY (default: 20).
   * Never truncates onward egocentric messages sent to the winning agent.
   */
  windowSize?: number;
  /** Optional async fire-and-forget telemetry/logging hook. */
  afterDecision?: (event: {
    input: DecideInput;
    result: ModerationResult;
  }) => void | Promise<void>;
}

export interface DecideInput {
  room: RoomContext;
  messages: RoomMessage[];
  /** Override `config.agents` for dynamic rosters (or to mask currently busy agents). */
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

/**
 * Room transcript rewritten from one agent's 1:1 POV (own turns = assistant; everyone else = user).
 * Deterministically formatted and append-only so completed prefixes stay prompt-cache-friendly.
 */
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
   * - "delta": only messages strictly after `max(sinceMessageId, agent's own last message in messages)`.
   */
  mode?: "full" | "delta";
  /** Explicit cursor override for stateful agents (e.g. `prevTurn.lastMessageId` after a silent defer). */
  sinceMessageId?: string;
}

export interface ModerationResult {
  /** The agent chosen to speak next, or `null` if no agent should speak. */
  callOn: AgentParticipant | null;
  /** Present only when `callOn === null` (why no agent was called on). */
  skipReason?: "quiet" | "capped" | "superseded";
  /** ID of the latest message in `input.messages` (save as `sinceMessageId` on silent defer). */
  lastMessageId?: string;
  /** All scored candidates ordered by selection probability desc (filter `c.eligible` for defer fallbacks). */
  ranked: RankedCandidate[];
  /** Raw probabilities & telemetry (omitted if mechanically short-circuited or superseded). */
  scores?: DecisionScores;
  /** Format the bound room snapshot into canonical append-only egocentric 1:1 messages. */
  toEgocentricMessages(opts?: EgocentricMessagesOptions): EgocentricMessage[];
}

export interface Moderator {
  decide(input: DecideInput, opts?: DecideOptions): Promise<ModerationResult>;
}
