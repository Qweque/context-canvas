---
name: context-canvas
description: Answer questions about this project's history, past decisions, prior work or "where were we" using the local context graph instead of re-searching the repo. Use at the start of a task when a .canvas/ directory exists or the context-canvas MCP server is available.
---

# Project context canvas

The project has a local, event-sourced context graph: user intents, AI outputs,
decisions, files and links, with typed edges. It is built from Claude Code
transcripts and web AI captures, and lives in `.canvas/`.

## When to use it

- The user asks what was decided, why something is the way it is, what changed,
  or where they left off.
- You are starting a task and would otherwise grep the repo or read old files to
  recover context.
- You need to record a durable decision so a future session can find it.

## Tools (MCP server `context-canvas`)

- `context_bundle` — the main tool. One call returns a budgeted markdown pack for
  the current task. Prefer it over several searches.
- `search_nodes` — keyword lookup when you only need ids/titles.
- `get_neighbors` — walk from a node you already have instead of searching again.
- `recent_nodes` — warm start when the task is "continue what we were doing".
- `add_node` / `link_nodes` — record decisions and connect them.

## Rules

- Do not dump the pack back to the user; use it.
- A pack that warns it may be stale should be trusted only after
  `ccanvas ingest` (or `ccanvas bundle --fresh`).
- When you make a non-obvious decision, add a `decision` node with a short
  self-contained statement.
- The graph is local: no network calls, no account. Do not upload `.canvas/`.
