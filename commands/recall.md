---
description: Build a context pack for the current task from the project canvas
---

Build a context pack for: $ARGUMENTS

Use the `context_bundle` tool from the `context-canvas` MCP server with the query
"$ARGUMENTS". If MCP is unavailable, run `ccanvas bundle "$ARGUMENTS"` with Bash.

Treat the pack as background: do not repeat it back, use it to answer, and say so
if the pack warns that transcripts changed after the last ingest.
