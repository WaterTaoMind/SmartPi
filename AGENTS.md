# Working on SmartPi

Use [architecture notes](docs/architecture.md) for design intent and [setup](docs/setup.md) for runtime boundaries.

## Before changing behavior

1. State the user-visible failure and the expected result. Reduce a real incident to synthetic inputs. Keep private sessions, credentials, vault data, screenshots and local configuration outside Git.
2. Identify the owner of the state. Pi or Prime owns the reasoning loop, tools and session JSONL. The host owns panel lifecycle, metadata and decisions. Briefer owns its own card history.
3. Check the backend contract. Pi emits `agent_settled`. Prime can emit several `agent_end` events per request. Model new lifecycle cases in the fake subprocess harness before changing timers.

## Invariants to test

- A detached task and its notification still point to the original conversation.
- A file-system event alone cannot establish which run produced a file.
- Historic replies cannot satisfy a new turn. A stall warning never cancels work on its own.
- A Briefer suggestion requires explicit user submission. Keep tool traces and intermediate reasoning out of model prompts for cards.
- Keep `src/briefer/core` independent of the Obsidian API. Put vault and rendering concerns in the adapter or the UI.

## Verification

Use `npm ci` with the committed lockfile. Run `npm run build`, `npm test` and the smallest reproducer for the change. `npm run demo` exercises the child-liveness regression. The optional [Pi integration check](scripts/pi-smoke.mjs) starts an installed binary in a temporary directory. State separately which checks used a fake process, a real CLI or the desktop UI.
