# Briefer core reuse contract

`src/briefer/core/` is host-agnostic: no `obsidian` import, no `document` /
`window`. A different host (OpenCode, an IDE plugin, a CLI) reuses it by
implementing a **capture** step and a **render** step only.

```
captureTurn() ──► DeliverableTurn + user model ──► engine.handleTurn(delta)
                                                     ├─ summary()  (one call, no --cid)
                                                     └─ decision() (continuous --cid)
                                                              │
render(state) ◄── BrieferConversationState ◄──────────────────┘
```

## What the core owns

- `prompts/summary.md` + `prompts/decision.md` loading, variable rendering,
  SHA-256 prompt versions, and readable fallback if a file is broken.
- Two independent `llm` CLI calls: summary (single, `--no-log`, no cid) and
  decision (one continuous `--cid` conversation per host conversation).
- Schema validation (`normalizeTurnBrief` / `normalizeDecisionBrief`) and
  deterministic fallbacks. Bad model JSON never throws and never blanks a card.
- Persisted card state (`BrieferConversationState`) and history rules
  (`visibleCards`, `cardTitle`, `buildCardRenderModel`).
- Input contract: tool calls, tool output, intermediate assistant messages,
  thinking and errors never enter either prompt.

## What a host implements

```ts
import type { BrieferAdapter, BrieferAdapterCapture } from './core/types';

interface MyHostAdapter extends BrieferAdapter {
  // 1. capture: read YOUR conversation's final assistant text + user request.
  captureTurn(): Promise<BrieferAdapterCapture | null>;
  // 2. render: paint the cards the core persists (any UI toolkit).
  render(state: BrieferConversationState): void;
}
```

SmartPi's implementation is `src/briefer/smartpi/BrieferBridge.ts` plus
`capture.ts` / `VaultBrieferStore.ts`; it is the reference adapter.

## Node usage (no Obsidian)

```ts
import { BrieferEngine, NodeFsBrieferStore, CliLlmRunner, resolveBrieferConfig } from './core';

const config = resolveBrieferConfig({ promptsDir: '<repo>/src/briefer/core/prompts' });
const engine = new BrieferEngine({
  store: new NodeFsBrieferStore('/tmp/briefer-state'),
  runner: new CliLlmRunner(config),
  config,
});
await engine.handleTurn({ conversationId, lastMessageId, userText, events, finalText });
```

`scripts/briefer-reuse-test.mjs` proves this path with a fake runner (zero
network, zero Obsidian). The output is the same `BrieferConversationState` a
host renders.