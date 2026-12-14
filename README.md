# `ai-moderator`

Lean, zero-dependency TypeScript SDK that lets a 1:1 agent service participate in many-to-many (M:N) human + agent conversations — at the cost of one decision-model call per turn.

## Design Invariants

- **Never on the human-to-human delivery path.** Your room owns storage, fan-out, presence, and streaming.
- **Stops right at invoking the winning agent.** Streaming, tool loops, mid-stream abort, and persisting replies back to the room stay strictly between your room and your agent.
- **Zero runtime dependencies.** All 5 ecosystem adapters (`ai`, `openai`, `chat-sdk`, `claude`, `langgraph`) emit structurally compatible types verified at compile time against the real upstream SDKs (installed as `devDependencies` only).
- **Prompt-cache friendly.** Egocentric messages (`role: "assistant"` = self; everyone else coalesced into attributed `role: "user"` blocks) are deterministic and strictly append-only. `windowSize` only limits what goes to the decision model.

## Install & Auth

Requires **Node.js `>= 22.0.0`** (ESM-only, zero runtime dependencies):

```bash
pnpm add ai-moderator
```

Set `AI_GATEWAY_API_KEY` in your environment (or pass `apiKey` / a custom `scorer: DecisionScorer` to `createModerator()`).

## Quick Start

```ts
import { streamText } from "ai";
import { createModerator } from "ai-moderator";
import { fromUIMessages, toModelMessages } from "ai-moderator/ai";

const moderator = createModerator({
  model: "perplexity/pplx-decider-v1.3", // or "baseten/bison-1" for ZDR
  debounceMs: 800,                       // optional internal human-burst debounce
  agents: [
    { id: "alex", name: "Alex", role: "Codebase & deploys (GitHub)" },
    { id: "blake", name: "Blake", role: "Observability (Datadog)" },
  ],
});

// Run out-of-band after persisting & broadcasting a message to your room store
async function onRoomMessage(roomId: string) {
  const uiMessages = await db.loadMessages(roomId);
  const turn = await moderator.decide({
    room: { id: roomId, name: "#eng-checkout" },
    // Reads metadata.senderId (or participantId), metadata.senderName (or name), and metadata.kind by default
    messages: fromUIMessages(uiMessages),
  });

  if (!turn.callOn) return;

  const res = streamText({
    model: modelFor(turn.callOn.id),
    system: systemFor(turn.callOn.id),
    messages: await toModelMessages(turn),
  });

  // Persist the single reply back to your canonical room store stamped with senderId = turn.callOn.id
  const replyText = await streamToRoom(roomId, turn.callOn, res.textStream);
  await db.appendAgentMessage(roomId, turn.callOn.id, replyText);

  // Re-run to allow natural agent-to-agent handoffs (e.g. Blake -> Alex)
  await onRoomMessage(roomId);
}
```

## Documentation

- **[API Reference](docs/api-reference.md)** — Exact TypeScript interfaces, defaults, runtime semantics (`debounceMs`, Format B, `delta` mode, attachment MIME types, `ranked` ordering), and all 5 adapter signatures.
- **[Integration Guide](docs/integration-guide.md)** — Turn-2+ persistence model, copy-paste drop-in recipes for **Vercel AI SDK**, **Vercel Chat SDK**, **OpenAI Responses**, **Claude Agent SDK**, and **LangGraph**, plus Redis `DebounceStore`, Day-2 human roles, and production checklist.
- **[Writing Adapters](docs/writing-adapters.md)** — How to add a new zero-dep inbound/outbound adapter and validate it with `ai-moderator/testing` + zero-cast `tsc --noEmit`.

## Subpath Exports

| Import | Purpose |
|---|---|
| `ai-moderator` | `createModerator`, `createGatewayScorer`, `createMemoryDebounceStore`, `buildEgocentricMessages`, `agentRoomSummary`, core types |
| `ai-moderator/ai` | `fromUIMessages`, `toModelMessages` (Vercel AI SDK) |
| `ai-moderator/openai` | `toOpenAIInput` (OpenAI Responses API — stateless `"full"` or stateful `"delta"`) |
| `ai-moderator/chat-sdk` | `fromChatSDK` (Vercel Chat SDK — async, thread-native, lazy attachment hydration) |
| `ai-moderator/claude` | `toClaudeInput` (Claude Agent SDK — open `AsyncIterable` + `release()`, cold-start history folding) |
| `ai-moderator/langgraph` | `fromLangGraphMessages`, `toLangGraphMessages` (LangGraph — `ToolMessage` filtering, deterministic IDs, `core`/`sdk` dialects) |
| `ai-moderator/testing` | `createMockScorer`, `runInboundAdapterSuite`, `runOutboundAdapterSuite` (reusable OSS conformance suites) |

## Decision-Model Benchmark (`pnpm bench`)

Reproducible 24-case workplace benchmark across cross-functional rooms, human-coverage flips (`#slt` vs. `#release-management`), Day-1 no-human-roles, watchdogs, messy Slack bursts/attachments/`replyToId`, and multi-turn handoffs (run via `AI_GATEWAY_API_KEY=... pnpm bench`):

| Model | Score | ZDR | p50 / p95 | Est $/1M | cross-functional | coverage-flips | day1-no-roles | watchdog | messy-slack | multi-turn |
|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `perplexity/pplx-decider-v1.3` | **24/24** (100%) | No | 178 / 242ms | $9 | 6/6 | 4/4 | 4/4 | 2/2 | 5/5 | 3/3 |
| `baseten/bison-1` | **24/24** (100%) | Yes | 355 / 446ms | $47 | 6/6 | 4/4 | 4/4 | 2/2 | 5/5 | 3/3 |
| `liquid/d1.3-ultra` | **23/24** (96%) | No | 262 / 347ms | $16 | 6/6 | 3/4 | 4/4 | 2/2 | 5/5 | 3/3 |
| `microsoft/decision-1.1` | **23/24** (96%) | Yes | 337 / 383ms | $16 | 6/6 | 3/4 | 4/4 | 2/2 | 5/5 | 3/3 |
| `baseten/groundhog-1` | **23/24** (96%) | Yes | 208 / 279ms | $16 | 6/6 | 3/4 | 4/4 | 2/2 | 5/5 | 3/3 |
| `typesafe-ai/jev-1.14.0` | **22/24** (92%) | Yes | 174 / 218ms | $30 | 6/6 | 3/4 | 3/4 | 2/2 | 5/5 | 3/3 |
| `perplexity/pplx-decider-flash-v1.3` | **20/24** (83%) | No | 147 / 167ms | $4 | 6/6 | 2/4 | 4/4 | 2/2 | 4/5 | 2/3 |

## Live 2-Tab Example (`examples/live-chat`)

Zero-framework Node + SSE multiplayer room (`#eng-checkout`) with Maya/Noah/Priya human tabs, 3 streaming 1:1 agents (`Alex`, `Blake`, `Casey`), live decision inspector, `debounceMs` selector, and Day-1/Day-2 human-roles toggle:

```bash
AI_GATEWAY_API_KEY=... pnpm example:live-chat
# Open http://127.0.0.1:3456/?as=maya and http://127.0.0.1:3456/?as=noah
```

## Development

```bash
pnpm check      # typecheck (incl. zero-cast upstream compat) + unit/conformance tests + build
pnpm typecheck  # tsc --noEmit
pnpm test       # vitest run (<200ms, zero network calls)
pnpm build      # tsup ESM + .d.ts
pnpm bench      # opt-in live Gateway benchmark (requires AI_GATEWAY_API_KEY)
```
