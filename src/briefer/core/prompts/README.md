# Briefer prompts

Two independent, user-editable prompt files:

| File | Job | Calls | Input variables |
| --- | --- | --- | --- |
| `summary.md` | Explain this turn's final deliverable | one call, **no `--cid`** | `{{finalText}}` |
| `decision.md` | Continuous mini-agent that suggests the user's next line | one continuous **`--cid`** conversation per chat | `{{userModel}}`, `{{finalText}}`, `{{lastChosen}}`, `{{recentFinalTexts}}` |

The two jobs are independent: decision never receives the summary text, and
either one can fail without affecting the other.

## Variables

- `{{finalText}}` — the agent's final deliverable for this turn, nothing else.
  Tool trace, intermediate assistant messages and thinking never appear.
- `{{userModel}}` — assembled by the core, not guessed by the model:
  session goal, this turn's user message(s), and known preferences/constraints.
- `{{lastChosen}}` — the suggestion the user clicked last (`（无）` if none).
- `{{recentFinalTexts}}` — the last two turns' final deliverables, oldest first.

## Editing rules

- Keep every `{{variable}}` listed above for that file. Removing one makes the
  template invalid.
- Keep the output JSON shape (`summary` + `diagram` for summary; `explanation`
  + `suggestions` for decision). The host validates and normalizes the shape.
- Do not add task-type branches or code/research playbooks. The prompt gives a
  user persona, the mini-agent role, the purpose and general principles; the
  model decides how to apply them.

## Version + fallback

The loader hashes the effective template (SHA-256, first 12 hex chars) and the
engine records it as `promptVersionSummary` / `promptVersionDecision` in the
conversation state. JSON frontmatter `version` is informational only.

If a file is missing, empty, or no longer contains a required variable, the
loader falls back to a built-in readable template (never a blank prompt) and
records the error in the load result. A malformed model response still degrades
to the deterministic fallback card.

## Host reuse

This directory and `src/briefer/core/` have no `obsidian` or DOM imports. See
`src/briefer/README.md` for the minimal `BrieferAdapter` contract.