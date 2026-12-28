---
type: tasknote
status: queued
run_state: queued
max_turns: 12
timeout_minutes: 45
workdir: ~/ExampleRepo
allow_dirs: ~/ExampleRepo
conversation_id:
---

# Task: Review an unfamiliar repository

## 目标

Read `~/ExampleRepo`, produce `notes/example-repo-review.md`, and propose one small, runnable change.

## 范围

- Map entry points, main modules, and data flow.
- Run the existing build and test commands if available.
- Suggest one small change and its verification.

## 不做

- Do not change production code in this task.
- Do not add dependencies.
- Do not commit anything.

## 验收标准

- [ ] `notes/example-repo-review.md` has architecture, build/test, risks, and change plan.
- [ ] The proposed change names the files to edit and the command to verify.
- [ ] Unknowns are marked as unknown, not guessed.

## 执行记录

（执行后填写。）

## 复盘小结

（执行后填写。）
