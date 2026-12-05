# Changelog

## 0.4.1 — 2026-12-05

Distribution safety patch.

- **Do not execute a same-named npm package.** The plugin hook and MCP wrapper
  no longer fall back to `npx -y context-canvas@latest`. The unscoped npm name
  `context-canvas` belongs to a different project, so that fallback could run
  unrelated code. Use a local `dist/`, a global `ccanvas`, or opt in explicitly
  with `CCANVAS_NPX_SPEC` pointing at a package you control.
- **Accurate install docs.** GitHub-only plugin installs have no `dist/` or
  `node_modules`; the README now says to build a local checkout and add that
  path. Removed a local Windows path from the public instructions.
- Tests and both deterministic checks are unchanged and pass.

## 0.4.0 — 2026-12-05

Live-cache pass: context keeps arriving while a session runs, but saved tokens
must not be spent back.

- **Pack cache** — `bundle` and the MCP `context_bundle` tool reuse a
  precomputed pack keyed by project, normalized query, budget, per-node size,
  hops, language and task shaping. The key is invalidated by a graph stamp
  (node/edge counts and newest node timestamp), so newly captured content can
  never be served from a stale pack. Entries expire after 24 hours and the cache
  is LRU-pruned to 200 entries. `ccanvas cache` reports size; `--clear` empties
  it; `ccanvas bundle --no-cache` and `CCANVAS_CACHE=0` bypass it. Delta and
  freshness-aware packs are never cached.
- **Session deltas replace the second pack** — the first injected pack is the
  session's full base. Later prompts get a compact delta containing only nodes
  created after that base by *other* surfaces (browser extension, another AI
  session, a manual note). Nodes captured by the current session — its prompts
  and the answers it already produced — are excluded by session id, as are repo
  file paths. A delta must match the current prompt (long phrase, 60% term
  coverage, or a CJK term overlap) and fits the remaining session budget.
  `CCANVAS_SESSION_TOKEN_BUDGET` (default 3000) caps total injected tokens per
  session, first pack included; `=0` disables deltas after the first pack.
- **Watermarks** — session markers now record `watermark` (the node timestamp
  when the base pack was built), `injected_tokens` and `delta_packs`. A delta
  that is skipped does not advance the watermark, so content is not lost.
- **Pack pagination** — `ccanvas bundle --page-size 3000 --page 2` and the MCP
  `context_bundle` tool's `page_size`/`page` return one page at a time. Pages are
  greedy by rendered characters over the ranked nodes; only page 1 carries the
  answer contract. Headers and JSON expose `page`/`pages`; out-of-range pages
  clamp to the last page. Each page is cached separately; `page_size` is opt-in,
  so existing whole-pack behavior is unchanged.
- **Tests** — 49 tests: cache hit/miss/invalidation/clear, delta inclusion and
  same-session exclusion, budget refusal, page splitting/clamping and per-page
  caching, and the evidence helper. Gate check remains 32/32; the offline
  retrieval check is unchanged.
- **Measurement record** — `docs/measurements.md` records a three-pair real
  `claude -p` benchmark on this project (46 → 24 tool calls, 460,635 → 315,569
  input tokens, $0.844 → $0.630), a non-win case where the answer is one grep
  away, and the deterministic pack/offline numbers. It states the caveats rather
  than turning one question into a general claim.

## 0.3.0 — 2026-12-05

Upload-readiness pass: correctness, cost visibility and first-run experience.

- **Task-aware injection gate** — packs are no longer injected unconditionally
  at session start. Before each prompt the gate classifies the task: code work
  (fix/implement/refactor/debug/run/test/edit, file paths, shell commands,
  stack traces) is skipped because the repo and tools are cheaper; context work
  (decisions, rationale, plans, status, back-references, pure continuation) is
  injected only when the prompt strongly matches the graph. File-only matches
  count as code work even without code keywords; "is it fixed yet?" counts as a
  status question, not a fix request. Bare code nouns and library names are weak
  evidence, while verbs, paths and shell commands are strong. Weak matches inject
  nothing and skip pack construction entirely. At most two automatic packs per
  session; the second needs a much stronger, non-overlapping match. Inspect with
  `ccanvas gate "<prompt>"`; log decisions with `CCANVAS_GATE_LOG=1`.
- **Gate check** — `ccanvas gate-eval` (also `npm run bench:gate`) runs 32
  labelled prompts against a fixed graph and reports task classification and
  inject/skip agreement. It is deterministic, needs no model calls and runs in
  CI. The fixture is maintained with the code: a regression net, not an
  independent study.
- **Task-shaped packs** — decision questions prefer `decision`/`note` nodes;
  status and plan questions prefer recent `intent`/`decision` nodes, use shorter
  per-node text and a smaller default budget.
- **Retrieval fixes** — punctuation no longer sticks to Latin terms ("FTS5？"
  now matches `FTS5`); English and Chinese function words no longer inflate the
  gate's coverage denominator; long CJK questions fall back to content bigrams
  when no phrase clears the span threshold; context words inside filenames
  ("why.md") no longer classify a file edit as a decision question.
- **Smaller packs** — summaries are generated for AI outputs over 800 characters
  (was 1,200), and a long line repeated across nodes is charged once.
- **Offline retrieval check** — `ccanvas bench --offline` (also `npm run bench:offline`)
  runs 10 questions over a synthetic 80-message history with no model calls and
  reports recall and tokens per question. It runs in CI.
- **Bilingual packs** — the answer contract and section labels switch between
  Chinese and English based on the query; force with `--lang zh|en` or
  `CCANVAS_LANG`.
- **`ccanvas doctor`** — prints node version, platform, project root, canvas
  size, transcript freshness, plugin detection and the registry path.
- **Faster cold ingest** — metadata and tool-result records (about 60% of
  transcript bytes) are skipped before `JSON.parse`. A 340 MB history went from
  22.3 s to about 10 s; node, edge and usage counts are identical to a full parse.
- **No empty resume packs** — when the last prompt is noise ("继续", "停吧"),
  the session-start pack falls back to recent activity; if nothing usable
  remains, nothing is injected. Navigation-only prompts and outputs are kept out
  of the graph.
- **Cleaner titles** — Markdown emphasis, links and images are stripped; long
  titles are truncated with an ellipsis.
- **Privacy by default** — `init` writes `.canvas/.gitignore`, so conversation
  text cannot be committed by accident. Sync is an explicit opt-in documented in
  the README.
- **Release readiness** — `docs/why.md` explains where the tool helps and where
  it does not; `RELEASING.md` and `SECURITY.md` document the publish path and the
  threat model; `npm run release:check` verifies version agreement, builds, runs
  the tests and both deterministic checks, and previews `npm pack`.
- **Test hygiene** — 45 tests; temp canvases and SQLite handles are closed and
  removed after the run.

## 0.2.0 — 2026-12-05

- Claude Code plugin: marketplace manifest, hooks, MCP server, commands, skill.
- Incremental ingest with per-file byte offsets, `--full` reset and state file.
- Freshness tracking with a warning in stale packs; `bundle --fresh`.
- Secret redaction before capture; `CCANVAS_NO_REDACT=1` opt-out.
- Multi-project registry (`~/.ccanvas/projects.json`) and `ccanvas home`.
- Paired benchmark (`ccanvas bench`) and tool-call-rate report (`ccanvas ab`).
- Browser-extension pairing codes; token in headers, never query strings.
- Hybrid token estimate, near-duplicate output collapsing, answer contract.

## 0.1.0 — 2026-12-04

- Event-sourced canvas: `.canvas/events/*.jsonl`, replayable SQLite projection.
- CLI, MCP server, context packs, search, auto-linking, resume, canvas UI.
- Claude Code transcript ingest and browser extension capture.
