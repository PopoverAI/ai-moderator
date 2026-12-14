import type {
  AgentParticipant,
  EgocentricMessage,
  EgocentricMessagesOptions,
  HumanParticipant,
  MessagePart,
  RoomContext,
  RoomMessage,
  SenderKind,
} from "./types.js";

export interface BuildEgocentricInput {
  room: RoomContext;
  agents: AgentParticipant[];
  humans: HumanParticipant[];
  messages: RoomMessage[];
  agentId: string;
  mode?: EgocentricMessagesOptions["mode"];
  sinceMessageId?: string;
}

interface ResolvedSpeaker {
  name: string;
  kind: SenderKind;
}

function resolveSpeaker(
  msg: RoomMessage,
  agentMap: Map<string, AgentParticipant>,
  humanMap: Map<string, HumanParticipant>,
): ResolvedSpeaker {
  const agent = agentMap.get(msg.senderId);
  if (agent) return { name: agent.name, kind: "agent" };
  const human = humanMap.get(msg.senderId);
  if (human) return { name: human.name, kind: "human" };
  if (msg.sender) return { name: msg.sender.name, kind: msg.sender.kind };
  return { name: msg.senderId, kind: "human" };
}

function formatSpeakerPrefix(
  msg: RoomMessage,
  agentMap: Map<string, AgentParticipant>,
  humanMap: Map<string, HumanParticipant>,
  msgById: Map<string, RoomMessage>,
): string {
  const speaker = resolveSpeaker(msg, agentMap, humanMap);
  if (msg.replyToId) {
    const target = msgById.get(msg.replyToId);
    if (target) {
      const targetSpeaker = resolveSpeaker(target, agentMap, humanMap);
      return `[${speaker.name} (${speaker.kind}), replying to ${targetSpeaker.name}]:`;
    }
  }
  return `[${speaker.name} (${speaker.kind})]:`;
}

function hasFilePart(content: string | MessagePart[]): boolean {
  return Array.isArray(content) && content.some((p) => p.type === "file");
}

function extractPlainText(content: string | MessagePart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function flushUserBatch(
  batch: RoomMessage[],
  room: RoomContext,
  agentId: string,
  agentMap: Map<string, AgentParticipant>,
  humanMap: Map<string, HumanParticipant>,
  msgById: Map<string, RoomMessage>,
): EgocentricMessage {
  const firstId = batch[0]!.id;
  const lastId = batch[batch.length - 1]!.id;
  const id = `ego:${room.id}:${agentId}:${firstId}..${lastId}`;

  const anyFiles = batch.some((m) => hasFilePart(m.content));
  if (!anyFiles) {
    const lines = batch.map((m) => {
      const prefix = formatSpeakerPrefix(m, agentMap, humanMap, msgById);
      const text = extractPlainText(m.content);
      return text.length > 0 ? `${prefix} ${text}` : prefix;
    });
    return { id, role: "user", content: lines.join("\n") };
  }

  const parts: MessagePart[] = [];
  for (const m of batch) {
    const prefix = formatSpeakerPrefix(m, agentMap, humanMap, msgById);
    if (typeof m.content === "string") {
      parts.push({ type: "text", text: m.content.length > 0 ? `${prefix} ${m.content}` : prefix });
      continue;
    }

    const firstPart = m.content[0];
    if (firstPart && firstPart.type === "text") {
      parts.push({
        type: "text",
        text: firstPart.text.length > 0 ? `${prefix} ${firstPart.text}` : prefix,
      });
      for (let i = 1; i < m.content.length; i++) {
        parts.push(m.content[i]!);
      }
    } else {
      // Attachment-only or file-first message: emit explicit speaker prefix text part first
      parts.push({ type: "text", text: prefix });
      for (const p of m.content) {
        parts.push(p);
      }
    }
  }

  return { id, role: "user", content: parts };
}

export function buildEgocentricMessages(input: BuildEgocentricInput): EgocentricMessage[] {
  const { room, agents, humans, messages, agentId, mode = "full", sinceMessageId } = input;
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const humanMap = new Map(humans.map((h) => [h.id, h]));
  const msgById = new Map(messages.map((m) => [m.id, m]));

  let slice = messages;
  if (mode === "delta") {
    let lastOwnIdx = -1;
    let sinceIdx = -1;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.senderId === agentId) lastOwnIdx = i;
      if (sinceMessageId !== undefined && m.id === sinceMessageId) sinceIdx = i;
    }
    if (sinceIdx !== -1) {
      // Preserve any concurrent non-self messages that arrived while this agent was generating,
      // while still filtering out this agent's own reply to prevent self-replay.
      slice = messages.slice(sinceIdx + 1).filter((m) => m.senderId !== agentId);
    } else {
      slice = messages.slice(lastOwnIdx + 1);
    }
  }

  if (slice.length === 0) return [];

  const result: EgocentricMessage[] = [];
  let userBatch: RoomMessage[] = [];

  for (const msg of slice) {
    if (msg.senderId === agentId) {
      if (userBatch.length > 0) {
        result.push(flushUserBatch(userBatch, room, agentId, agentMap, humanMap, msgById));
        userBatch = [];
      }
      result.push({
        id: msg.id,
        role: "assistant",
        content: msg.content,
      });
    } else {
      userBatch.push(msg);
    }
  }

  if (userBatch.length > 0) {
    result.push(flushUserBatch(userBatch, room, agentId, agentMap, humanMap, msgById));
  }

  return result;
}

export function agentRoomSummary(
  room: RoomContext,
  participants: { agents: AgentParticipant[]; humans?: HumanParticipant[] },
  agent: AgentParticipant,
): string {
  const roomLabel = room.name ? `${room.name}` : room.id;
  const header = room.description
    ? `You are ${agent.name} (${agent.role}) in ${roomLabel} — ${room.description}.`
    : `You are ${agent.name} (${agent.role}) in ${roomLabel}.`;

  const others: string[] = [];
  for (const h of participants.humans ?? []) {
    others.push(h.role ? `${h.name} (human, ${h.role})` : `${h.name} (human)`);
  }
  for (const a of participants.agents) {
    if (a.id === agent.id) continue;
    others.push(`${a.name} (agent, ${a.role})`);
  }

  if (others.length === 0) return header;
  return `${header} Other participants: ${others.join(", ")}.`;
}
