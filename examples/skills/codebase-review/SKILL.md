---
name: codebase-review
description: Review a repository and produce an architecture map, risks, and a small proof-of-concept change plan.
---

# Codebase Review

## When to use

Use when asked to understand an unfamiliar codebase, review a pull request, or plan a small change before editing.

## Output

- **Architecture map**: entry points, main modules, data flow
- **Build and test**: commands that work, what they cover
- **Risks**: coupling, state ownership, missing tests, security boundaries
- **Change plan**: smallest useful change and how to verify it

## Rules

- Read before editing; do not propose changes to files you have not inspected.
- Prefer one small, runnable proof over a large speculative plan.
- Mark unknowns explicitly instead of filling gaps with assumptions.
