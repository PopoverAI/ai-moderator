import type {
  AgentParticipant,
  DecisionScorer,
  DecisionScores,
  HumanParticipant,
  MessagePart,
  RoomMessage,
  ScorerInput,
} from "./types.js";

const DEFAULT_GATEWAY_URL = "https://ai-gateway.vercel.sh/v1/decisions";

export interface GatewayScorerOptions {
  model: string;
  apiKey?: string;
  baseUrl?: string;
}

interface GatewayProbability {
  value: string;
  probability: number;
}

interface GatewayAnswer {
  name: string;
  probabilities: GatewayProbability[];
}

interface GatewayResponse {
  answers?: GatewayAnswer[];
  provider_metadata?: {
    gateway?: {
      cost?: string | number;
    };
  };
}

function summarizeContentForScorer(content: string | MessagePart[]): string {
  if (typeof content === "string") return content;
  const pieces: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text.length > 0) pieces.push(part.text);
    } else {
      const label = part.filename ? `${part.filename} (${part.mediaType})` : part.mediaType;
      pieces.push(`[attached: ${label}]`);
    }
  }
  return pieces.join(" ");
}

function resolveDisplayName(
  msg: RoomMessage,
  agentMap: Map<string, AgentParticipant>,
  humanMap: Map<string, HumanParticipant>,
): string {
  return (
    agentMap.get(msg.senderId)?.name ??
    humanMap.get(msg.senderId)?.name ??
    msg.sender?.name ??
    msg.senderId
  );
}

function formatScorerInput(input: ScorerInput): string {
  const agentMap = new Map(input.agents.map((a) => [a.id, a]));
  const humanMap = new Map(input.humans.map((h) => [h.id, h]));

  const lines: string[] = [`Channel: ${input.room.name ?? input.room.id}`];
  if (input.room.description) {
    lines.push(`Description: ${input.room.description}`);
  }

  lines.push("", "Participants:");
  for (const h of input.humans) {
    lines.push(h.role ? `- ${h.name} (human) — ${h.role}` : `- ${h.name} (human)`);
  }
  for (const a of input.agents) {
    lines.push(`- ${a.name} (agent) — ${a.role}`);
  }

  lines.push("", "Transcript:");
  const msgById = new Map(input.messages.map((m) => [m.id, m]));
  for (const msg of input.messages) {
    const name = resolveDisplayName(msg, agentMap, humanMap);
    const replyTarget = msg.replyToId ? msgById.get(msg.replyToId) : undefined;
    const speakerLabel = replyTarget
      ? `${name} (replying to ${resolveDisplayName(replyTarget, agentMap, humanMap)})`
      : name;
    lines.push(`${speakerLabel}: ${summarizeContentForScorer(msg.content)}`);
  }

  return lines.join("\n");
}

function probOf(answer: GatewayAnswer | undefined, value: string): number {
  return answer?.probabilities.find((p) => p.value === value)?.probability ?? 0;
}

export function createGatewayScorer(options: GatewayScorerOptions): DecisionScorer {
  const endpoint = options.baseUrl ?? DEFAULT_GATEWAY_URL;

  return {
    async score(input: ScorerInput, opts?: { signal?: AbortSignal }): Promise<DecisionScores> {
      const apiKey =
        options.apiKey ??
        (typeof process !== "undefined" ? process.env?.AI_GATEWAY_API_KEY : undefined);
      if (!apiKey) {
        throw new Error(
          "ai-moderator: missing API key for Vercel AI Gateway. Pass `apiKey` or set AI_GATEWAY_API_KEY.",
        );
      }

      const payload = {
        model: options.model,
        input: formatScorerInput(input),
        questions: [
          {
            type: "choice",
            name: "respondent",
            instructions:
              "Is the latest message eliciting a response from an AI agent in attendance, rather than a human participant or no participant at all?",
            choices: [
              {
                value: "agent",
                description:
                  "An AI agent in attendance should respond right now (it fits an agent's role/expertise and an agent should take the floor).",
              },
              {
                value: "human",
                description:
                  "A human participant in attendance should respond (a human in the room is the better respondent, or it is human-to-human conversation).",
              },
              {
                value: "none",
                description:
                  "No response is needed right now (e.g. a casual reaction, closing remark, incomplete thought, or nothing anyone's role covers).",
              },
            ],
          },
          {
            type: "choice",
            name: "best_agent",
            instructions: "Which eligible AI agent in attendance, if any, should respond next?",
            choices: [
              ...input.eligibleAgents.map((a) => ({
                value: a.id,
                description: `${a.name} — ${a.role}`,
              })),
              { value: "none", description: "No AI agent in attendance should respond next." },
            ],
          },
        ],
      };

      const t0 = Date.now();
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: opts?.signal,
      });
      const latencyMs = Date.now() - t0;

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(
          `ai-moderator: Gateway decision request failed (${response.status}): ${bodyText.slice(0, 300)}`,
        );
      }

      const data = (await response.json()) as GatewayResponse;
      const respondentAns = data.answers?.find((a) => a.name === "respondent");
      const bestAgentAns = data.answers?.find((a) => a.name === "best_agent");

      const bestAgent: Record<string, number> & { none: number } = {
        none: probOf(bestAgentAns, "none"),
      };
      for (const a of input.eligibleAgents) {
        bestAgent[a.id] = probOf(bestAgentAns, a.id);
      }

      const rawCost = data.provider_metadata?.gateway?.cost;
      const costUsd = rawCost !== undefined ? Number(rawCost) : undefined;

      return {
        respondent: {
          agent: probOf(respondentAns, "agent"),
          human: probOf(respondentAns, "human"),
          none: probOf(respondentAns, "none"),
        },
        bestAgent,
        model: options.model,
        latencyMs,
        ...(costUsd !== undefined && !Number.isNaN(costUsd) ? { costUsd } : {}),
      };
    },
  };
}
