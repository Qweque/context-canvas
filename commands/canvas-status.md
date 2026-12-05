---
description: Show project canvas status: graph size, ingest freshness, token ledger
---

Report the project canvas state. Run these with Bash and summarize in a few lines:

1. `ccanvas status` — nodes, edges, ingest freshness
2. `ccanvas stats` — injected vs real token usage

If the CLI is missing, call the `project_status` MCP tool instead. If ingest is
stale, tell the user to run `ccanvas ingest`.
