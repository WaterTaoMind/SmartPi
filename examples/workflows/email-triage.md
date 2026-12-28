# Workflow: Email Triage

A synthetic personal-assistant workflow for reviewing a small inbox batch without sending anything automatically.

1. Read a bounded batch of messages and produce a list: sender, topic, urgency, suggested action.
2. Classify into `reply now`, `read later`, `archive`, or `needs review`.
3. Draft replies only as text in the task output; never send automatically.
4. After user confirmation, move selected items to the requested folder.
5. Record the decisions in a short summary note for later review.

The workbench never grants send permission by default. The user confirms every outbound action.
