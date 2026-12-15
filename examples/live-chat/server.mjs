#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { streamText } from "ai";
import { toModelMessages } from "../../dist/adapters/ai.js";
import { createMemoryDebounceStore, createModerator } from "../../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");
const PORT = Number(process.env.PORT ?? 3456);
const CHAT_MODEL = process.env.CHAT_MODEL ?? "openai/gpt-6-luna";

const API_KEY = process.env.AI_GATEWAY_API_KEY;
if (!API_KEY) {
  console.error("Missing AI_GATEWAY_API_KEY. Run with: node --env-file=.env.local examples/live-chat/server.mjs");
  process.exit(1);
}

const ROOM = { id: "eng-checkout", name: "#eng-checkout" };

const HUMANS = [
  { id: "maya", name: "Maya", role: "Product Manager" },
  { id: "noah", name: "Noah", role: "Backend Engineer (checkout service)" },
  { id: "priya", name: "Priya", role: "Release Manager" },
];

const AGENT_DEFS = [
  {
    id: "alex",
    name: "Alex",
    role: "Codebase & deployment specialist (GitHub PRs, commits, deploys)",
    system: [
      "You are Alex, a codebase and deployment specialist with access to GitHub PRs, commits, and deploy history.",
      "Known current facts: Deploy #882 shipped at 10:14 UTC containing PR #418 (promo code refactor). In src/checkout/tax.ts:84, calcTax() accesses promo.taxRate without a null check when a cart has no promo code.",
      "Reply concisely in 1-3 sentences like a helpful Slack coworker. Never prefix your reply with your own name.",
    ].join(" "),
  },
  {
    id: "blake",
    name: "Blake",
    role: "Observability & reliability specialist (Datadog logs, traces, latency, error metrics)",
    system: [
      "You are Blake, an observability and reliability specialist with access to Datadog logs, traces, latency, and error metrics.",
      "Known current facts: Starting at 10:14 UTC, /checkout p99 latency jumped from 180ms to 2.4s and 5xx error rate spiked to 4.2%, with stack traces clustering in calcTax() on null promo payloads.",
      "Reply concisely in 1-3 sentences like a helpful Slack coworker. Never prefix your reply with your own name.",
    ].join(" "),
  },
  {
    id: "casey",
    name: "Casey",
    role: "Project & incident tracking specialist (Linear issues, sprints, postmortems)",
    system: [
      "You are Casey, a project and incident tracking specialist with access to Linear issues, sprints, and postmortems.",
      "Known current facts: Linear has ENG-412 (recurring checkout tax calculation timeouts) and ENG-419 (Q3 checkout hardening sprint, currently unassigned). No active P1 incident ticket has been opened yet for today.",
      "Reply concisely in 1-3 sentences like a helpful Slack coworker. Never prefix your reply with your own name.",
    ].join(" "),
  },
];

const AGENT_BY_ID = new Map(AGENT_DEFS.map((a) => [a.id, a]));
const HUMAN_BY_ID = new Map(HUMANS.map((h) => [h.id, h]));

const settings = {
  decisionModel: "perplexity/pplx-decider-v1.3",
  chatModel: CHAT_MODEL,
  debounceMs: 800,
  includeHumanRoles: true,
  thresholds: { alex: 0.5, blake: 0.5, casey: 0.5 },
};

let messages = [];
let decisions = [];
let activeStreamController = null;
const sseClients = new Set();
const debounceStore = createMemoryDebounceStore();
let moderator = buildModerator();

function abortActiveStream() {
  if (activeStreamController) {
    activeStreamController.abort();
    activeStreamController = null;
  }
}

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function currentAgents() {
  return AGENT_DEFS.map(({ id, name, role }) => ({
    id,
    name,
    role,
    threshold: settings.thresholds[id] ?? 0.5,
  }));
}

function buildModerator() {
  return createModerator({
    model: settings.decisionModel,
    apiKey: API_KEY,
    debounceMs: settings.debounceMs,
    debounceStore,
    agents: currentAgents(),
    afterDecision({ input, result }) {
      const last = input.messages[input.messages.length - 1];
      const entry = {
        id: crypto.randomUUID(),
        at: Date.now(),
        triggerSender: last?.sender?.name ?? last?.senderId ?? "unknown",
        triggerText: typeof last?.content === "string" ? last.content.slice(0, 90) : "[attachment]",
        callOn: result.callOn ? { id: result.callOn.id, name: result.callOn.name } : null,
        skipReason: result.skipReason ?? null,
        scores: result.scores ?? null,
        ranked: result.ranked.map((r) => ({
          id: r.agent.id,
          name: r.agent.name,
          prob: r.selectionProbability,
          threshold: r.threshold,
          eligible: r.eligible,
        })),
      };
      decisions.push(entry);
      if (decisions.length > 50) decisions = decisions.slice(-50);
      broadcast({ type: "decision", entry });
    },
  });
}

async function runModeration() {
  try {
    const snapshot = [...messages];
    const turn = await moderator.decide({
      room: ROOM,
      messages: snapshot,
      ...(settings.includeHumanRoles ? { humans: HUMANS } : {}),
    });

    if (!turn.callOn) return;

    const agent = AGENT_BY_ID.get(turn.callOn.id);
    if (!agent) return;

    const streamId = `msg_${crypto.randomUUID().slice(0, 8)}`;
    abortActiveStream();
    const controller = new AbortController();
    activeStreamController = controller;
    broadcast({ type: "stream-start", streamId, agentId: agent.id, agentName: agent.name });

    const modelMessages = await toModelMessages(turn);
    let fullText = "";
    try {
      const result = streamText({
        model: settings.chatModel,
        system: agent.system,
        messages: modelMessages,
        abortSignal: controller.signal,
      });

      for await (const delta of result.textStream) {
        if (controller.signal.aborted) break;
        fullText += delta;
        broadcast({ type: "stream-delta", streamId, delta });
      }
    } catch (streamErr) {
      if (controller.signal.aborted) {
        broadcast({ type: "stream-done", streamId, message: null });
        return;
      }
      throw streamErr;
    } finally {
      if (activeStreamController === controller) {
        activeStreamController = null;
      }
    }

    const trimmed = fullText.trim();
    if (controller.signal.aborted || !trimmed) {
      broadcast({ type: "stream-done", streamId, message: null });
      return;
    }

    const agentMsg = {
      id: streamId,
      senderId: agent.id,
      sender: { name: agent.name, kind: "agent" },
      content: trimmed,
      createdAt: Date.now(),
    };
    messages.push(agentMsg);
    broadcast({ type: "stream-done", streamId, message: agentMsg });

    // Re-evaluate for possible multi-agent handoff (e.g. Blake -> Alex)
    void runModeration();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[live-chat] moderation/stream error:", msg);
    broadcast({ type: "error", message: msg });
  }
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(HTML_PATH).pipe(res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    sseClients.add(res);
    res.write(
      `data: ${JSON.stringify({
        type: "init",
        room: ROOM,
        humans: HUMANS,
        agents: currentAgents(),
        settings,
        messages,
        decisions,
      })}\n\n`,
    );
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(keepalive);
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/messages") {
    try {
      const body = await readJsonBody(req);
      const senderId = String(body.senderId ?? "maya");
      const text = String(body.text ?? "").trim();
      const replyToId = typeof body.replyToId === "string" && body.replyToId ? body.replyToId : undefined;
      if (!text) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "empty text" }));
        return;
      }

      const human = HUMAN_BY_ID.get(senderId) ?? { id: senderId, name: senderId };
      const msg = {
        id: `msg_${crypto.randomUUID().slice(0, 8)}`,
        senderId: human.id,
        sender: { name: human.name, kind: "human" },
        content: text,
        ...(replyToId ? { replyToId } : {}),
        createdAt: Date.now(),
      };

      // Human-to-human delivery happens immediately; abort any in-flight agent stream and run moderator out-of-band
      abortActiveStream();
      messages.push(msg);
      broadcast({ type: "message", message: msg });
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: msg.id }));

      void runModeration();
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = await readJsonBody(req);
      if (typeof body.decisionModel === "string") settings.decisionModel = body.decisionModel;
      if (typeof body.debounceMs === "number") settings.debounceMs = body.debounceMs;
      if (typeof body.includeHumanRoles === "boolean") settings.includeHumanRoles = body.includeHumanRoles;
      if (body.thresholds && typeof body.thresholds === "object") {
        for (const id of Object.keys(settings.thresholds)) {
          if (typeof body.thresholds[id] === "number") {
            settings.thresholds[id] = body.thresholds[id];
          }
        }
      }
      moderator = buildModerator();
      broadcast({ type: "config", settings, agents: currentAgents() });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, settings }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/reset") {
    abortActiveStream();
    messages = [];
    decisions = [];
    broadcast({ type: "reset" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`ai-moderator live-chat listening on http://127.0.0.1:${PORT}`);
  console.log(`  Tab 1 (Maya): http://127.0.0.1:${PORT}/?as=maya`);
  console.log(`  Tab 2 (Noah): http://127.0.0.1:${PORT}/?as=noah`);
});
