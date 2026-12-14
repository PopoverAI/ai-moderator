import { buildEgocentricMessages } from "./egocentric.js";
import { createGatewayScorer } from "./gateway-scorer.js";
import type {
  AgentParticipant,
  DebounceState,
  DebounceStore,
  DecideInput,
  DecideOptions,
  DecisionScorer,
  DecisionScores,
  HumanParticipant,
  ModerationResult,
  Moderator,
  ModeratorConfig,
  RankedCandidate,
  RoomMessage,
} from "./types.js";

export function createMemoryDebounceStore(): DebounceStore {
  const rooms = new Map<string, DebounceState>();
  return {
    async bump(roomId: string, activeUntil: number): Promise<number> {
      const next = (rooms.get(roomId)?.epoch ?? 0) + 1;
      rooms.set(roomId, { epoch: next, activeUntil });
      return next;
    },
    async get(roomId: string): Promise<DebounceState | null> {
      return rooms.get(roomId) ?? null;
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function inferHumans(
  explicitHumans: HumanParticipant[] | undefined,
  messages: RoomMessage[],
  agentIds: Set<string>,
): HumanParticipant[] {
  const seen = new Set<string>();
  const humans: HumanParticipant[] = [];

  for (const h of explicitHumans ?? []) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    humans.push(h);
  }

  for (const msg of messages) {
    if (agentIds.has(msg.senderId) || seen.has(msg.senderId)) continue;
    if (msg.sender?.kind === "system" || msg.sender?.kind === "agent") continue;
    seen.add(msg.senderId);
    humans.push({
      id: msg.senderId,
      name: msg.sender?.name ?? msg.senderId,
    });
  }

  return humans;
}

function countTrailingAgentTurns(messages: RoomMessage[], agentIds: Set<string>): number {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (agentIds.has(messages[i]!.senderId)) count += 1;
    else break;
  }
  return count;
}

export function createModerator(config: ModeratorConfig): Moderator {
  if (!config.scorer && !config.model) {
    throw new Error("ai-moderator: createModerator requires either `model` or `scorer`.");
  }

  const scorer: DecisionScorer =
    config.scorer ??
    createGatewayScorer({
      model: config.model!,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });

  const defaultThreshold = config.defaultThreshold ?? 0.5;
  const debounceMs = config.debounceMs ?? 0;
  const debounceStore: DebounceStore = config.debounceStore ?? createMemoryDebounceStore();
  const maxConsecutiveAgentTurns =
    config.maxConsecutiveAgentTurns === undefined ? 10 : config.maxConsecutiveAgentTurns;
  const excludeLastSpeaker = config.excludeLastSpeaker ?? true;
  const windowSize = config.windowSize ?? 20;

  function fireAfterDecision(input: DecideInput, result: ModerationResult): void {
    if (!config.afterDecision) return;
    Promise.resolve()
      .then(() => config.afterDecision?.({ input, result }))
      .catch(() => {});
  }

  function makeResult(params: {
    input: DecideInput;
    agents: AgentParticipant[];
    humans: HumanParticipant[];
    callOn: AgentParticipant | null;
    skipReason?: "quiet" | "capped" | "superseded";
    ranked: RankedCandidate[];
    scores?: DecisionScores;
  }): ModerationResult {
    const { input, agents, humans, callOn, skipReason, ranked, scores } = params;
    const lastMessageId = input.messages[input.messages.length - 1]?.id;

    const result: ModerationResult = {
      callOn,
      ...(skipReason !== undefined ? { skipReason } : {}),
      ...(lastMessageId !== undefined ? { lastMessageId } : {}),
      ranked,
      ...(scores !== undefined ? { scores } : {}),
      toEgocentricMessages(egOpts) {
        const targetAgentId = egOpts?.agentId ?? callOn?.id;
        if (!targetAgentId) {
          throw new Error(
            "ai-moderator: toEgocentricMessages() requires `callOn` or an explicit `agentId`.",
          );
        }
        return buildEgocentricMessages({
          room: input.room,
          agents,
          humans,
          messages: input.messages,
          agentId: targetAgentId,
          mode: egOpts?.mode,
          sinceMessageId: egOpts?.sinceMessageId,
        });
      },
    };

    fireAfterDecision(input, result);
    return result;
  }

  return {
    async decide(input: DecideInput, opts?: DecideOptions): Promise<ModerationResult> {
      const agents = input.agents ?? config.agents ?? [];
      const agentIds = new Set(agents.map((a) => a.id));
      const humans = inferHumans(input.humans, input.messages, agentIds);
      const lastMsg = input.messages[input.messages.length - 1];
      const lastSpeakerIsAgent = lastMsg !== undefined && agentIds.has(lastMsg.senderId);

      // Optional internal human-burst debounce
      let myEpoch: number | undefined;
      if (debounceMs > 0) {
        if (!lastSpeakerIsAgent) {
          myEpoch = await debounceStore.bump(input.room.id, Date.now() + debounceMs);
          await sleep(debounceMs, opts?.signal);
          const afterSleep = await debounceStore.get(input.room.id);
          if (afterSleep && afterSleep.epoch !== myEpoch) {
            return makeResult({
              input,
              agents,
              humans,
              callOn: null,
              skipReason: "superseded",
              ranked: [],
            });
          }
        } else {
          // Agent turn: do NOT bump epoch; yield if a human burst debounce is currently active
          const current = await debounceStore.get(input.room.id);
          if (current && current.activeUntil > Date.now()) {
            return makeResult({
              input,
              agents,
              humans,
              callOn: null,
              skipReason: "superseded",
              ranked: [],
            });
          }
        }
      }

      if (input.messages.length === 0 || agents.length === 0) {
        return makeResult({
          input,
          agents,
          humans,
          callOn: null,
          skipReason: "quiet",
          ranked: [],
        });
      }

      if (
        maxConsecutiveAgentTurns !== null &&
        countTrailingAgentTurns(input.messages, agentIds) >= maxConsecutiveAgentTurns
      ) {
        return makeResult({
          input,
          agents,
          humans,
          callOn: null,
          skipReason: "capped",
          ranked: [],
        });
      }

      const eligibleAgents =
        excludeLastSpeaker && lastSpeakerIsAgent && lastMsg
          ? agents.filter((a) => a.id !== lastMsg.senderId)
          : agents;

      if (eligibleAgents.length === 0) {
        return makeResult({
          input,
          agents,
          humans,
          callOn: null,
          skipReason: "quiet",
          ranked: [],
        });
      }

      const scorerMessages =
        windowSize > 0 && input.messages.length > windowSize
          ? input.messages.slice(-windowSize)
          : input.messages;

      const scores = await scorer.score(
        {
          room: input.room,
          humans,
          agents,
          eligibleAgents,
          messages: scorerMessages,
        },
        opts,
      );

      // Post-score superseding check for debounced human calls
      if (myEpoch !== undefined) {
        const afterScore = await debounceStore.get(input.room.id);
        if (afterScore && afterScore.epoch !== myEpoch) {
          return makeResult({
            input,
            agents,
            humans,
            callOn: null,
            skipReason: "superseded",
            ranked: [],
            scores,
          });
        }
      }

      const pAgent = scores.respondent.agent;
      const pBestNone = scores.bestAgent.none ?? 0;

      const ranked: RankedCandidate[] = eligibleAgents
        .map((agent) => {
          const selectionProbability = scores.bestAgent[agent.id] ?? 0;
          const threshold = agent.threshold ?? defaultThreshold;
          const eligible = pAgent >= threshold && selectionProbability > pBestNone;
          return { agent, selectionProbability, threshold, eligible };
        })
        .sort((a, b) => b.selectionProbability - a.selectionProbability);

      const winner = ranked.find((c) => c.eligible)?.agent ?? null;

      return makeResult({
        input,
        agents,
        humans,
        callOn: winner,
        skipReason: winner ? undefined : "quiet",
        ranked,
        scores,
      });
    },
  };
}
