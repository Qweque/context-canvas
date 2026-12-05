# Contributing

Thanks for taking a look. This project is small on purpose: one event log, one
SQLite projection, a CLI, an MCP server and a browser extension.

## Setup

```bash
npm install          # also builds via the prepare script
npm test             # node:test, no extra runner
```

Requires Node 22 or newer.

## Layout

```
src/core/        events, store, ingest, bundle, autolink, bench, scrub, registry
src/cli/         the ccanvas command
src/mcp/         MCP stdio server
src/server/      local HTTP API + canvas UI host
web/             zero-dependency canvas UI
extension/       MV3 extension (ChatGPT / Claude / Gemini)
plugin/ hooks/ commands/ skills/   Claude Code plugin packaging
```

## Rules of the road

- **`.canvas/events/` is the source of truth.** Anything derived (SQLite, titles,
  summaries) must be rebuildable with `ccanvas rebuild`.
- **Writes go through `Canvas.addNode` / `addEdge`** so they are event-sourced and
  sync-safe. Do not write SQL directly except in read paths.
- **Capture must be idempotent.** Re-running ingest or capture must not duplicate
  nodes, edges or usage counts. Tests cover this; keep them green.
- **Be honest about token savings.** Numbers in the README come from
  `ccanvas bench`; do not replace them with estimates.

## Testing

Add a test for any new behavior in `src/test/core.test.ts`. Prefer temp projects
(`fs.mkdtempSync`) over fixtures committed to the repo.

```bash
npm run build && npm test
```

## Commits

Conventional-ish messages are welcome (`fix(ingest): ...`). Keep PRs focused.
