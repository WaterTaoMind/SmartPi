---
type: tasknote
status: queued
run_state: queued
max_turns: 8
timeout_minutes: 30
workdir: ~/ExampleVault
allow_dirs: ~/ExampleVault/papers
conversation_id:
---

# Task: Review a paper and update the wiki

## 目标

Read `papers/example-paper.md`, produce a structured review in `notes/example-paper-review.md`, and update the relevant topic page in `wiki/`.

## 范围

- Read `papers/example-paper.md` and the source link it contains.
- Produce: question, method, evidence, limitations, open questions.
- Update one wiki topic page with links to the new note.

## 不做

- Do not edit the source paper.
- Do not create more than one new wiki page.
- Do not send any external message.

## 已知线索

- The paper has three experiments and one negative result.
- The topic page currently links two related papers.

## 验收标准

- [ ] `notes/example-paper-review.md` contains all six sections from `paper-reading`.
- [ ] Every numeric claim in the note links to a figure, table, or section.
- [ ] The wiki page links to the new note and lists one unresolved question.
- [ ] No external network call was made.

## 执行记录

（执行后填写：做了什么、关键决定、改动文件、异常。）

## 复盘小结

（执行后填写：结果、踩坑、经验教训。）
