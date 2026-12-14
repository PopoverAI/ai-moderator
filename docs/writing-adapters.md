# Writing Adapters

`ai-moderator` uses a **bowtie** architecture: a tiny zero-dependency canonical core (`RoomMessage` → `EgocentricMessage`) with thin, structurally typed subpath adapters on the inbound (room) and outbound (1:1 agent SDK) edges.

An adapter is valid when **it passes the conformance suite and `pnpm typecheck` passes with zero `as` casts.**

---

## Core Rules for All Adapters

1. **Zero runtime or peer dependencies.** Never import upstream SDKs (`ai`, `openai`, `chat`, `@anthropic-ai/*`, `@langchain/*`, etc.) inside `src/`. Declare minimal structurally compatible interfaces in `src/adapters/<name>.ts` and install the real upstream SDK strictly in `devDependencies` for compile-time verification. (`test/core/zero-deps.test.ts` enforces this in CI.)
2. **Web/Edge compatible.** Do not import Node-only built-ins (`node:buffer`, `node:fs`, etc.) inside `src/`. Use the helpers in `src/adapters/shared.ts`.
3. **Generic callbacks, zero casts.** Make `getSender` / `resolveSender` generic over `<TMsg extends YourMessageLike>` so callers get full type inference on their native message type without casting.
4. **ESM `.js` relative imports.** All relative imports inside `src/` and `test/` must include the `.js` extension (e.g., `import type { RoomMessage } from "../types.js";`).

---

## Shared Helpers (`src/adapters/shared.ts`)

Use these Web/Edge-safe helpers inside `src/adapters/<name>.ts`:

```ts
// True for image/jpeg, image/png, image/gif, image/webp (case-insensitive)
export function isSupportedRasterImage(mediaType: string): boolean;

// True for supported raster images OR application/pdf (case-insensitive)
export function isSupportedFileMediaType(mediaType: string): boolean;

// Chunked btoa() encoder (no Node Buffer dependency)
export function uint8ArrayToBase64(bytes: Uint8Array): string;

// Parses `data:<mediaType>;base64,<base64>` URIs, or returns null
export function parseDataUri(
  uri: string,
): { mediaType: string; base64: string } | null;

// Returns `[attached: <filename> (<mediaType>)]` or `[attached: <mediaType>]`
export function fileFallbackText(
  part: Extract<MessagePart, { type: "file" }>,
): string;

// Flattens assistant content to plain text, replacing file parts with `[shared file: <filename|mediaType>]`
export function downgradeAssistantContent(content: string | MessagePart[]): string;

// Returns `part.data` if Uint8Array, else awaits `part.fetchData()`, else undefined
export async function materializeFileBytes(
  part: Extract<MessagePart, { type: "file" }>,
): Promise<Uint8Array | undefined>;
```

---

## Inbound Adapter Contract (`Room → RoomMessage[]`)

An inbound adapter translates a room transport or message store into canonical `RoomMessage[]`:

- **Chronological oldest-first order:** Reverse or sort by timestamp if the platform returns newest-first (e.g., Slack/Chat SDK `fetchMessages`).
- **Room-visible content only:** Preserve `text` and `file` (`MessagePart`) attachments; strip private `tool-*`, `ToolMessage`, `reasoning`, `step-start`, and LLM system-instruction prompts (like LangGraph `SystemMessage`). Drop messages that have zero visible text or files after stripping.
- **Lazy binary hydration:** Never download attachment bytes or read `Blob`s during inbound conversion. Attach `fetchData?: () => Promise<Uint8Array>` so quiet turns (`callOn === null`) do zero network/IO work.
- **Unrostered & platform system senders:** Populate `sender: { name, kind }` gracefully (`"human" | "agent" | "system"`). Room-visible platform/integration events (e.g., Datadog alert webhooks, Slack's `USLACK`, or `UIMessage` with `metadata.kind: "system"`) should be preserved as `kind: "system"` rather than stripped.
- **Conversational metadata:** Map `replyToId` and `createdAt` when present, and preserve the original object on `raw`.

---

## Outbound Adapter Contract (`ModerationResult → 1:1 Agent Input`)

An outbound adapter turns `ModerationResult` into the target 1:1 SDK's input shape:

- **Default to `mode: "full"`** unless explicitly opted into `"delta"`, so cold-start or expired stateful sessions never silently truncate history.
- **Preserve Format B attribution** (including on attachment-only messages, where `toEgocentricMessages` already emits a leading `{ type: "text", text: "[Name (kind)]:" }` part).
- **Strict append-only prefix stability:** Never drop messages from the head of the transcript or inject mutable per-turn text into historical turns.
- **Downgrade agent-authored files on `assistant` turns** via `downgradeAssistantContent(msg.content)` — OpenAI, Anthropic, and several AI SDK providers reject raw file/image parts on `assistant` messages.
- **Materialize lazy `fetchData()` / `Uint8Array`** only here (when formatting for a called-on agent), and degrade unsupported MIME types (e.g., `image/svg+xml`) to text via `fileFallbackText(part)` instead of throwing.
- **Preserve deterministic `id`** on stateful stores that deduplicate by ID (e.g., LangGraph `messagesStateReducer`).

---

## Validating Your Adapter (`ai-moderator/testing`)

Exported from `ai-moderator/testing` with zero test-framework lock-in (works with Vitest, Jest, or `node:test`). Both `convert` and `format` accept either synchronous return values or `Promise`s.

### Conformance Interfaces

```ts
export interface MockScorer extends DecisionScorer {
  calls: ScorerInput[];
}

/** Imported from "ai-moderator/testing" (or "../../src/testing/index.js" inside this repo). */
export function createMockScorer(
  fn: (
    input: ScorerInput,
    opts?: { signal?: AbortSignal },
  ) => Partial<DecisionScores> | Promise<Partial<DecisionScores>>,
): MockScorer;

export interface TestRunner {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => void | Promise<void>): void;
}

export interface InboundAdapterSuiteOptions<TRaw> {
  name: string;
  runner: TestRunner;
  convert: (raw: TRaw) => Promise<RoomMessage[]> | RoomMessage[];
  fixtures: {
    /** Required: 2+ messages (may be newest-first upstream) that must emerge oldest-first as expectedIds. */
    chronological: { raw: TRaw; expectedIds: string[] };
    /**
     * Required: message with a file attachment and a spy proving fetchData() was not eagerly invoked.
     * Asserts `wasFetchCalled() === false` and presence of `expectedMediaType` (for SDKs whose
     * native attachments only carry URL/base64, passing `wasFetchCalled: () => false` suffices).
     */
    withLazyFile: { raw: TRaw; wasFetchCalled: () => boolean; expectedMediaType: string };
    /** Optional: fixture containing private tool-call / reasoning parts that must be stripped. */
    withPrivateToolParts?: { raw: TRaw; forbiddenText: string; keptText: string };
    /** Required: message from an unrostered or system sender. */
    withSystemOrUnrosteredSender: { raw: TRaw; expectedSenderId: string };
    /** Optional: fixture containing reply-to metadata. */
    withReplyTo?: { raw: TRaw; expectedReplyToId: string };
  };
}

export function runInboundAdapterSuite<TRaw>(opts: InboundAdapterSuiteOptions<TRaw>): void;

export interface OutboundAdapterSuiteOptions<TItem> {
  name: string;
  runner: TestRunner;
  format: (
    result: ModerationResult,
    opts?: EgocentricMessagesOptions,
  ) => Promise<TItem[]> | TItem[];
  /**
   * Inspection callbacks used by the conformance assertions:
   * - getRole: return "user" or "assistant" (as emitted by your adapter)
   * - getText: return all concatenated text content in the emitted item
   * - hasFileOrImagePart: return true iff the emitted item carries a native file/image block
   */
  inspect: {
    getRole: (item: TItem) => string;
    getText: (item: TItem) => string;
    hasFileOrImagePart: (item: TItem) => boolean;
  };
}

export function runOutboundAdapterSuite<TItem>(opts: OutboundAdapterSuiteOptions<TItem>): void;
```

### What `runOutboundAdapterSuite` Asserts

`runOutboundAdapterSuite` runs 6 conformance cases against your `format` function:

1. **Format B attribution & raw self turns (`mode: "full"`):** Coalesces `[Maya (human), Blake (agent), Alex (self), Maya (human)]` into 3 turns (`user` → `assistant` → `user`), with `[Maya (human)]: ...` and `[Blake (agent)]: ...` prefixes on `user` turns and raw unprefixed text on the `assistant` turn.
2. **Attachment-only attribution + lazy `fetchData()` (`image/png`):** Asserts `decide()` calls `fetchData()` `0` times, `format()` calls it `1` time, preserves `[Maya (human)]` attribution text, and reports `inspect.hasFileOrImagePart(item) === true`.
3. **Strict append-only prefix stability past `windowSize`:** Runs two turns with `windowSize: 2` (3 → 6 messages) and asserts `out2.length > out1.length` with deep equality for every prefix index `0 .. out1.length - 1`.
4. **Assistant-authored file downgrade (`image/png` on self turn):** Asserts the emitted `assistant` turn has `inspect.hasFileOrImagePart(item) === false` and preserves the filename (`chart.png`) in text.
5. **Unsupported MIME graceful degradation (`image/svg+xml`):** Asserts `format()` does not throw and preserves the filename (`arch.svg`) in text.
6. **`delta` self-replay immunity & empty-delta handling:** With `[m1 (maya), m2 (alex), m3 (blake)]`, asserts `format(turn, { mode: "delta", sinceMessageId: "m1" })` emits 1 `user` turn containing `m3` without replaying `m2`, and `sinceMessageId: "m3"` (at HEAD) returns `[]`.

> **Applicability notes:**
> - Native `application/pdf` handling is **not** asserted by `runOutboundAdapterSuite` (it exercises `image/png` and `image/svg+xml`), so adapters that degrade PDFs to text (such as `ai-moderator/langgraph` with `dialect: "sdk"`) pass cleanly.
> - Distinct `assistant` turns **are** required by `runOutboundAdapterSuite` (cases 1 and 4); adapters that fold history into a single non-array user payload (such as `ai-moderator/claude`, which returns `{ prompt, message, release }`) should write targeted unit tests directly instead of calling `runOutboundAdapterSuite`.

### Example Test File (`test/adapters/<name>.test.ts`)

```ts
import { describe, it } from "vitest";
import { runInboundAdapterSuite, runOutboundAdapterSuite } from "../../src/testing/index.js";
import { fromMyRoom, toMyAgentInput } from "../../src/adapters/my-sdk.js";

const runner = { describe, it };

runInboundAdapterSuite({
  name: "ai-moderator/my-sdk (inbound)",
  runner,
  convert: (raw) => fromMyRoom(raw),
  fixtures: {
    chronological: { raw: /* ... */, expectedIds: ["m1", "m2"] },
    withLazyFile: { raw: /* ... */, wasFetchCalled: () => lazyCalled, expectedMediaType: "image/png" },
    withPrivateToolParts: { raw: /* ... */, forbiddenText: "SECRET_", keptText: "Visible text" },
    withSystemOrUnrosteredSender: { raw: /* ... */, expectedSenderId: "alert-bot" },
    withReplyTo: { raw: /* ... */, expectedReplyToId: "m1" },
  },
});

runOutboundAdapterSuite({
  name: "ai-moderator/my-sdk (outbound)",
  runner,
  format: (result, opts) => toMyAgentInput(result, opts),
  inspect: {
    getRole: (item) => item.role,
    getText: (item) =>
      typeof item.content === "string"
        ? item.content
        : item.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n"),
    hasFileOrImagePart: (item) =>
      Array.isArray(item.content) && item.content.some((p) => p.type !== "text"),
  },
});
```

---

## PR Wiring Checklist

1. **Create `src/adapters/<name>.ts`** using only relative `.js` imports (e.g., `../types.js`, `./shared.js`).
   - `test/core/zero-deps.test.ts` automatically scans every `src/**/*.ts` file and fails if any import specifier does not start with `.`, and also verifies `package.json` declares zero `dependencies` and zero `peerDependencies`.
2. **Add the subpath export in `package.json`:**

```json
"exports": {
  "./<name>": {
    "types": "./dist/adapters/<name>.d.ts",
    "import": "./dist/adapters/<name>.js"
  }
}
```

3. **Add the build entry in `tsup.config.ts`:**

```ts
entry: {
  "adapters/<name>": "src/adapters/<name>.ts",
}
```

4. **Add conformance tests in `test/adapters/<name>.test.ts`** using `runInboundAdapterSuite` and/or `runOutboundAdapterSuite` plus any SDK-specific edge-case tests.
5. **Install the upstream SDK in `devDependencies` only** and add a non-executing zero-cast check to `test/typechecks/upstream-compat.test.ts`:

```ts
import type { UpstreamInputItem, UpstreamMessage } from "my-upstream-sdk";
import { fromMyRoom, toMyAgentInput } from "../../src/adapters/my-sdk.js";

// Compile-only verification function (strictly zero `as` casts)
async function checkMySdkAssignability(raw: UpstreamMessage[]) {
  const moderator = createModerator({
    scorer: createMockScorer(() => ({})),
    agents: [{ id: "alex", name: "Alex", role: "Helper" }],
  });
  const roomMessages = fromMyRoom(raw, {
    getSender: (m) => ({ senderId: m.authorId, name: m.authorName }),
  });
  const turn = await moderator.decide({ room: { id: "r1" }, messages: roomMessages });
  const out: UpstreamInputItem[] = await toMyAgentInput(turn);
  return out;
}

// Inside describe("upstream SDK typecheck module", ...)
expect(typeof checkMySdkAssignability).toBe("function");
```

6. **Verify everything locally:**

```bash
pnpm check   # tsc --noEmit + vitest run (incl. zero-deps) + tsup build
```
