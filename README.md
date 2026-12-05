# context-canvas

**A project context canvas for AI.** Local-first, cross-device, shared by CLI agents and web AI.

It turns your intents, AI outputs, decisions, files and links into a typed, relational graph. Next time you open the project, you don't re-explain or re-search — you get a budgeted **Context Pack**: the relevant subgraph, rendered as Markdown, ready to paste into any AI.

English | [简体中文](README.zh-CN.md)

![canvas](docs/canvas.png)

- **Save tokens** — inject only the relevant subgraph; long outputs are stored with extractive summaries; an answer contract trims filler.
- **Save turns** — precomputed bundles plus graph navigation replace round after round of grep/read exploration.
- **Save quota** — web bundles carry an output contract (no restating, delta only, length limits), so chat replies stop wasting your message quota.
- **Cross-AI** — Claude Code, Codex, ChatGPT, Claude and Gemini write into one graph.
- **Local-first** — data lives in `.canvas/`; no account, no cloud.

## Why

While building with AI, context scatters across CLI sessions, browser chats, files, notes and links. Switch AI and you explain again; reopen the same AI and it searches again. `context-canvas` makes it one graph:

```
capture ──▶ typed nodes + edges ──▶ budgeted bundle ──▶ any AI
                 ▲                        │
                 └──── answer capture ◀────┘
```

Whether it fits your work, and how it differs from `CLAUDE.md`/grep/RAG, is in
[docs/why.md](docs/why.md).

## Features

| Capability | What it does |
|---|---|
| Event sourcing | `.canvas/events/*.jsonl` is the source of truth; SQLite is a rebuildable projection |
| Cross-device sync | events are plain text — git / Syncthing / OneDrive; union by event id, replay by lamport order |
| CLI capture | Parses Claude Code transcripts; `UserPromptSubmit` hook captures prompts live |
| Web capture | Browser extension captures ChatGPT / Claude / Gemini conversations |
| Context Pack | query → activation spread → budget trim → Markdown with token estimate |
| Pack cache | per query/budget; invalidated by graph changes; `ccanvas cache` |
| Session deltas | first pack full; later prompts only new external context, capped by a token budget |
| Pagination | `--page-size` / `--page` and MCP `page_size` / `page`; page 1 has the contract |
| Answer contract | no restating, delta only, conclusion first, one clarifying question max |
| Search | CJK bigrams as a prefilter, longest shared phrase scoring, title boost, phrase bonus |
| Canvas UI | zero-dependency force-directed graph, click for content and neighbors, one-click bundle |
| Token ledger | **real** input/output/cache usage from transcripts, per session; `ccanvas ab` compares tool-call rate with vs without a bundle |
| Paired benchmark | `ccanvas bench` runs the same question with and without a pack through `claude -p`, counting tools and cost |
| Freshness | incremental ingest, per-node timestamps, and a warning in the pack when transcripts changed since the last ingest |
| Auto-linking | deterministic token-overlap similarity adds `similar_to` edges |
| Warm start | `ccanvas resume` restores the last task and resources; `--open` opens files/links |
| Claude Code plugin | hooks auto-ingest sessions, gate a context pack on the first prompt, and expose MCP tools |
| Bilingual pack | answer contract and section labels in Chinese or English, inferred from the query |
| Offline check | `ccanvas bench --offline` reports retrieval coverage and token cost; `ccanvas gate-eval` reports gate accuracy; both need no model calls |
| Doctor | `ccanvas doctor` checks node, canvas, transcript and ingest state |
| Privacy guard | common API keys and private keys are redacted before capture; `.canvas/` ignores itself in git |
| MCP | search, neighbors, bundle, add node, link, recent — for any MCP client |

## Architecture

```
CLI / hooks / MCP ──write──▶ .canvas/events/<device>.jsonl   source of truth (syncable)
                                      │ replay
                                      ▼
                               .canvas/canvas.db            SQLite projection (rebuildable)
                                      │
             ┌────────────────────────┼────────────────────────┐
             ▼                        ▼                        ▼
         bundle / MCP          HTTP API (127.0.0.1)       canvas UI
                                      ▲
                                      │
                             browser extension (web AI capture / inject)
```

Conflict semantics: node last-write-wins (lamport order), idempotent edge adds, tombstones for deletes. Lose `canvas.db`? Run `ccanvas rebuild`.

## Quick start

Requires Node 22+.

```bash
git clone <repo> && cd context-canvas
npm install
npm run build
npm link            # optional: makes `ccanvas` available globally

cd <your project>
ccanvas start       # init + ingest Claude Code transcripts + serve the canvas
ccanvas bundle "what you are working on"
```

No transcripts yet? See the demo:

```bash
ccanvas demo --serve
```

## Claude Code plugin (recommended)

The repo is also a Claude Code plugin marketplace. Once installed, every session
auto-ingests the project's transcripts, gates a context pack on the first prompt
(see [when it injects](#when-it-injects--and-when-it-doesnt)), then sends only
small deltas of new external context, records prompts, and exposes the MCP tools
— no per-project hook wiring.

```bash
# build once so the plugin has a CLI to call
cd context-canvas && npm install && npm run build
```

Then in Claude Code:

```bash
# clone and build once (the SQLite driver is per-platform, so this cannot be a
# pure text plugin)
git clone https://github.com/Qweque/context-canvas
cd context-canvas && npm install && npm run build

# then, in Claude Code
/plugin marketplace add /path/to/context-canvas
/plugin install context-canvas@context-canvas
```

A GitHub-only marketplace entry has no `dist/` and no `node_modules`, so build a
local checkout first and add that path. Do not rely on an unrelated npm package
with the same name: the `context-canvas` name on npm belongs to another project.
If you publish under a unique name later, set
`CCANVAS_NPX_SPEC=@scope/context-canvas@latest` to opt into an npx fallback.

What the plugin adds:

| Component | Behavior |
|---|---|
| `SessionStart` hook | incremental ingest; no pack by default |
| First-prompt gate | injects one full pack only when the task is context-heavy and matches history |
| Session deltas | later prompts get only new, relevant external context, within a token budget |
| `Stop` / `SessionEnd` hook | incremental ingest of the just-finished session |
| `UserPromptSubmit` hook | records the prompt; later prompts get deltas instead of a second full pack |
| MCP server | `context_bundle`, `search_nodes`, `get_neighbors`, `add_node`, … |
| Commands | `/context-canvas:recall`, `/context-canvas:remember`, `/context-canvas:canvas-status` |
| Skill | teaches the agent when to consult the graph instead of re-searching |

The first session in a project creates `.canvas/` automatically. Add `.canvas/`
to `.gitignore` unless you want to sync it.

Environment switches:

- `CCANVAS_INJECT=0` — never inject any pack. `=1` restores the unconditional
  session-start pack (old behavior).
- `CCANVAS_INJECT_PROMPT=1` — inject on every prompt (expensive). `=0` disables
  prompt injection entirely.
- `CCANVAS_NPX_SPEC` — opt-in npx fallback for the plugin wrapper, e.g.
  `@scope/context-canvas@latest`. Off by default because the unscoped npm name
  belongs to another project.
- `CCANVAS_SESSION_TOKEN_BUDGET=3000` — total tokens a session may inject,
  first pack included. `=0` disables deltas after the first pack.
- `CCANVAS_CACHE=0` — disable the precomputed pack cache. Tune it with
  `CCANVAS_CACHE_TTL_HOURS` (default 24) and `CCANVAS_CACHE_MAX` (default 200).
- `CCANVAS_GATE_LOG=1` — append gate decisions to `.canvas/gate-log.jsonl`.
- `CCANVAS_AUTO_INIT=0` — never create `.canvas/` automatically from a hook.
- `CCANVAS_NO_REDACT=1` — disable secret scrubbing (not recommended).
- `CCANVAS_LANG=zh|en` — force the pack language (default: infer from the query).
- `CCANVAS_ROOT` / `CLAUDE_PROJECT_DIR` — override the project root.

### When it injects — and when it doesn't

The gate runs before each prompt is recorded, so a prompt cannot match itself.

- **Code work is skipped.** Prompts that ask to fix, implement, refactor, debug,
  run, test or edit code — or that name a path, shell command or stack trace —
  go to the repo and tools, where the answer actually is. A bare code noun
  (`sql`, `function`) or a library name (`sql.js`) is weak evidence: "why did we
  pick sql.js?" is a decision, "edit sql.js" is work. If every strong match is a
  file node, the prompt is treated as code work too.
- **Context work is considered.** Decisions, rationale ("why did we…"), plans,
  status (including "is it fixed yet?"), requirements, trade-offs and
  back-references are evaluated against the graph. It injects only when the match
  is strong: at least half the prompt's content terms appear in the top nodes, or
  a long phrase matches verbatim.
- **Task-shaped packs.** Rationale questions prefer decisions and notes; status
  questions prefer recent intents and decisions, use shorter node text and a
  smaller default budget, so a status pack does not balloon.
- **Pure continuation** ("继续", "pick up where we left off") gets recent
  activity, which is exactly the warm-start case.
- **Only the first pack is full.** After it, prompts get a compact delta — new
  nodes created after the pack by *other* surfaces (browser extension, another
  AI session, a manual note), never the prompts and answers this session already
  produced. A delta must also match the current prompt, and the whole session
  stays under `CCANVAS_SESSION_TOKEN_BUDGET`. This is what keeps a live session
  from spending back the tokens the first pack saved.
- **Weak matches are skipped.** If the graph has nothing specific, nothing is
  injected. The default errs toward not spending tokens.

Inspect any decision locally:

```bash
ccanvas gate "why did we pick better-sqlite3?"          # decision + scores
ccanvas gate "继续" --show                              # also print the pack
ccanvas gate-eval                                       # 32 labelled prompts, no model calls
```

The graph is not frozen. Packs are cached per query and budget, and a cache
entry is invalidated as soon as nodes or edges change, so new content is never
served from a stale pack. `ccanvas cache` shows the cache; `--clear` empties it.
The first pack is the stable base for a session; deltas are not cached because
they depend on the session watermark and on what that session has already seen.

### Paginating a pack

A large pack can be fetched one page at a time. Pagination is opt-in; without
`--page-size` the pack is returned whole.

```bash
ccanvas bundle "architecture" --page-size 3000 --page 1
ccanvas bundle "architecture" --page-size 3000 --page 2
```

Pages are greedy by rendered characters over the already-ranked nodes, so each
page has a predictable size. Only page 1 carries the answer contract; later
pages spend their budget on content. The header and footer show `page N/M`, and
`--json` exposes `page` and `pages`. The MCP `context_bundle` tool takes
`page_size` and `page`, so an agent can pull more only when it needs it. Each
page has its own cache entry.

The hook wrapper prefers a local `dist/`, then `ccanvas` on `PATH`, and exits
quietly if none is available, so a broken install never breaks your session. It
does **not** auto-run `npx context-canvas@latest`: that npm name belongs to a
different project. Set `CCANVAS_NPX_SPEC` to a package you control if you want
an npx fallback.

## Commands

```
ccanvas start [--port 4173] [--pair] [--no-open]  init + ingest + serve
ccanvas demo [--serve]                    seed a demo project, print a bundle
ccanvas init [--name <name>]              create .canvas/
ccanvas ingest [--dir <path>] [--link] [--full] [--no-redact]
ccanvas bundle [query] [--budget 8000] [--since 24h|ISO] [--fresh] [--no-cache] [--lang zh|en] [--json] [--copy]
ccanvas bench "<question>" [--query <q>] [--runs 1] [--max-turns 6] [--model <id>]
ccanvas bench --offline                   deterministic retrieval check, no model calls
ccanvas gate "<prompt>" [--budget 2500] [--show] [--json]  decide whether a pack pays off
ccanvas gate-eval [--json]        labelled gate check, no model calls
ccanvas cache [--clear] [--json]  precomputed pack cache: size, clear
ccanvas stats                             token ledger: real usage vs injected
ccanvas usage [--limit 20] [--since 7d]  real token usage per session
ccanvas ab [--with <id>] [--without <id>] tool-call rate: with vs without a bundle
ccanvas home [--json]                     list registered projects
ccanvas autolink [--threshold 0.3]        similarity auto-linking
ccanvas resume [--limit 10] [--bundle] [--open]
ccanvas resource <file|url|app> <value>   register a resource for warm start
ccanvas serve [--port 4173] [--pair] [--open]  local canvas UI + HTTP API
ccanvas status / doctor / sync / rebuild
ccanvas note "<title>" [content]
ccanvas link <from> <to> [--type ...] [--evidence ...]
ccanvas hook [--inject] [--auto-init]     Claude Code hook entry
ccanvas mcp                               MCP server (stdio)
```

`ingest` is incremental: it stores a byte offset and only reads new lines, so
reopening a project is fast. `--full` forces a re-parse.

`bundle --since` only includes nodes updated after a time — a delta pack for "what changed since last time". `bundle --fresh` ingests first, so the pack reflects the latest transcripts. `--copy` puts the pack on the clipboard so you can paste it straight into ChatGPT / Claude / Gemini without the extension.

`bench` is the honest answer to "does this actually save anything": it runs the
same question twice through `claude -p` (with and without a pack), counts tool
calls from the transcripts, and reports tokens and cost.

`home` lists every canvas registered by `init` / `start` across directories
(`~/.ccanvas/projects.json`).

## Canvas UI

```bash
ccanvas serve --open
```

- Nodes colored by type, sized by access heat
- Search highlighting, drag to pan, wheel to zoom
- Click a node for full content and neighbors
- "Generate context pack" previews and copies the Markdown
- Listens on `127.0.0.1` only; API requires a token

## Claude Code integration

The plugin above is the zero-wiring path. Without the plugin, register the MCP
server manually:

```bash
claude mcp add canvas --scope user -- node <abs-path>/dist/cli/index.js mcp
```

MCP tools: `search_nodes`, `get_neighbors`, `context_bundle`, `recent_nodes`, `add_node`, `link_nodes`, `project_status`.

Any MCP client (Cursor, Codex, custom agents) can use the same stdio server:

```json
{
  "mcpServers": {
    "canvas": {
      "command": "node",
      "args": ["<abs-path>/dist/cli/index.js", "mcp"]
    }
  }
}
```

Run the client from the project directory: the server resolves `.canvas/` from the current working directory, or set `CCANVAS_ROOT`.

Automatic capture without the plugin (project `.claude/settings.json`):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <abs-path>/dist/cli/index.js hook"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <abs-path>/dist/cli/index.js hook"
          }
        ]
      }
    ]
  }
}
```

Adding `--inject` also injects the bundle into the current turn (costs tokens; off by default).

## Browser extension

`extension/` is a Manifest V3 extension:

1. `chrome://extensions` → Developer mode → Load unpacked
2. Run `ccanvas serve --pair` in your project and paste the printed pairing code into the extension popup (the code is one-time and expires in 10 minutes), or paste the token directly
3. Works on ChatGPT / Claude / Gemini: capture the current conversation, inject a context pack, open the canvas

The extension sends the token in a header, never in the URL, and the canvas page
reads it from the URL fragment so it stays out of server logs.

See [extension/README.md](extension/README.md).

## Cross-device sync

Pick any transport. Sync `events/` and `canvas.json`; never sync `canvas.db`:

**git**

`.canvas/.gitignore` ignores the whole directory by default (conversations are
sensitive). To sync, replace it with rules that keep the event log and metadata:

```gitignore
*
!.gitignore
!canvas.json
!events/
!events/**
```

Commit `.canvas/`, then `ccanvas sync` on the other machine. Never commit
`canvas.db`, `server.json` or `ingest-state.json`.

**Syncthing / OneDrive**
Sync the `.canvas/` folder, ignore `canvas.db`.

## Privacy

Everything stays on your machine: transcripts are parsed locally, events are plain files under `.canvas/`, and the HTTP server listens on `127.0.0.1` with a bearer token. `.canvas/` contains your conversation text, so `init` writes a nested `.canvas/.gitignore` that ignores the whole directory — it can never be committed by accident. To sync deliberately, follow the opt-in rules above.

Capture scrubs common secret shapes before writing: `sk-…` / `sk-ant-…`, GitHub
tokens (`ghp_…`, `github_pat_…`), AWS keys (`AKIA…`), Slack tokens (`xox…`),
`Bearer` tokens, private-key blocks and `password=…`. This is best-effort, not a
security boundary; use `CCANVAS_NO_REDACT=1` only if you know what you are doing.

## How tokens are saved

1. **Subgraph budget** — bundles default to 8k chars, 700 chars per node, truncated by budget.
2. **Summary first** — AI outputs over 800 characters are captured with extractive summaries; bundles render the summary, not the full text, and a repeated long line is charged once.
3. **Answer contract** — a fixed preamble suppresses restating and preamble.
4. **Cache, then deltas** — a pack is cached until the graph changes; inside a session only new, matching external nodes are sent after the first pack, capped by `CCANVAS_SESSION_TOKEN_BUDGET`.
5. **Supersession** — when a newer node `supersedes` an older one, only the current claim is injected.
6. **Less exploration** — the model doesn't need round after round of grep/read. This is the main saving.
7. **Spend only when it pays** — code tasks and weak matches inject nothing; context packs are shaped by task type, and status packs default to about 2k characters.

### Reading the ledger

`ccanvas ingest` extracts **real usage** per session from Claude Code transcripts (deduped by `message.id`, because the same message is written many times):

```bash
ccanvas usage --since 7d     # input / output / tool calls per session
ccanvas stats                # injected vs real input; tool-rate comparison when samples exist
ccanvas ab                   # tool calls per model turn, with vs without a bundle
```

Honest notes:

- **"Injected vs actual input" is not a saving** — it only says the pack is small relative to the session.
- The causal metric is **tool calls per model turn**. A bundle's value is fewer exploration rounds; `ccanvas ab` reports the comparison once you have both kinds of sessions.
- `ccanvas bench` automates a paired comparison: it runs the same question with and without a pack through `claude -p`, counts tool calls from each transcript, and reports tokens and cost. Use `--runs 3` to average out noise.
- Bundle tokens are a **hybrid estimate** (CJK ≈1 token/char, Latin ≈1 token/4 chars); ledger numbers come from API `usage` fields.
- A pack can be stale. The header shows a generated-at timestamp, each node shows its update date, and the pack warns when transcripts changed after the last ingest.

### A measured example (2026-12-05, `claude -p`, same prompt, one run each)

Reproduce with `ccanvas bench "<question>" --query "<retrieval query>"`.

Question answerable **only from project history** ("what was the measured average input per model call?"):

| | tool calls | outcome | cost |
|---|---|---|---|
| without pack | 15 | hit max turns, **no answer** | $0.164 |
| with pack | 0 | **correct** (≈9,552 input tokens/call) | $0.026 |

Question about **code constants the pack did not contain**:

| | tool calls | outcome | cost |
|---|---|---|---|
| without pack | 5 | correct | $0.140 |
| with pack | 6 | correct (pack didn't cover it) | $0.250 |

Takeaway: a pack pays off when the answer lives in conversation history, not when it is one grep away. A stale pack can also answer confidently wrong — freshness matters, so re-run `ccanvas ingest` before relying on it. These are single runs, not a controlled study.

A later **three-pair** run on the same history-only question: 46 → 24 tool calls
(−48%), 460,635 → 315,569 input tokens (−31%), $0.844 → $0.630 (−25%); the
without-pack arm completed 0/3, the with-pack arm 2/3. Per-run numbers, the
grep-able non-win case and caveats are in
[docs/measurements.md](docs/measurements.md).

## Performance (2026-12-05, Windows 11, Node 24, one machine)

| Operation | Time |
|---|---|
| `SessionStart` hook, steady state | ~170 ms |
| `SessionStart` hook, first run with a 10 MB transcript | ~0.9 s |
| `UserPromptSubmit` / `Stop` hook | ~125 ms |
| Cold ingest, 340 MB of transcripts | ~10 s (was 22 s before the prefilter) |
| Context injected when the gate fires | ~2.5k chars ≈ 1.3k tokens |

The prefilter skips metadata and tool-result records (about 60% of transcript
bytes) without parsing them; node and usage counts are identical to a full
parse. No pack is injected at session start; the gate waits for the first prompt
and injects only for context tasks with a strong match (code tasks and weak
matches are skipped). MCP tool schemas add ~750 tokens of cached prompt
overhead. These are single-machine measurements, not a benchmark suite.

### Offline retrieval check

`ccanvas bench --offline` (or `npm run bench:offline`) answers a cheaper
question: does the pack still contain the fact, and at what token cost? It is
deterministic, needs no API key, and runs in CI.

Synthetic fixture: 10 questions over 80 messages (6,163 tokens of history).

| Context given to the model | Recall | Tokens / question |
|---|---|---|
| none | 0% | 0 |
| full transcript | 100% | 6,163 |
| context pack (1.8k-char budget) | 100% | 514 |

This measures retrieval coverage per token, not answer quality. A real 340 MB
history cannot fit in any context window at all; the pack stays bounded.

### Gate check

`ccanvas gate-eval` (or `npm run bench:gate`) runs 32 labelled prompts against a
fixed graph: code vs context, and inject vs skip. Deterministic, no model calls,
run in CI.

| Metric | Result |
|---|---|
| Task classification | 32/32 |
| Inject / skip | 32/32 |

The fixture is maintained with the code. It is a regression net, not an
independent human study; it keeps retrieval or regex changes from silently
breaking known cases.

## FAQ

**Does it send my data anywhere?** No. Parsing, storage and the HTTP API are
local; the only network call is the model you already use. `.canvas/` ignores
itself in git by default.

**Does it work outside Claude Code?** Yes. Any MCP client can use the stdio
server, the CLI works on its own, and the browser extension covers ChatGPT /
Claude / Gemini.

**Will it slow my sessions down?** Steady-state hooks are ~125–170 ms on one
Windows machine; the first ingest of a multi-hundred-MB history is a one-time
~10 s. Set `CCANVAS_INJECT=0` to skip the session-start injection entirely.

**What does it cost in tokens?** Nothing unless the gate decides a pack is worth
it: code tasks are skipped and context tasks need a strong match. A session's
first pack is roughly 1.3k tokens at the default 2.5k-character gate budget
(status packs cap at about 2k characters); later prompts only add small deltas
of new external context, and the whole session stays under
`CCANVAS_SESSION_TOKEN_BUDGET` (default 3000). Deltas never re-send what the
session already saw. MCP tool schemas add ~750 cached tokens.

**Does it replace `CLAUDE.md` or memory?** No. `CLAUDE.md` holds stable
instructions; the canvas holds the evolving trail of decisions, outputs and
files. They complement each other.

**Why not just grep?** Grep wins when you know the keyword. The pack answers
"what did we decide, and where are we" — including decisions that never became
code.

## Development

```bash
npm run build
npm test              # node:test: events, bundle, ingest, freshness, redaction, registry
npm run bench:offline # deterministic retrieval check, no API calls
npm run bench:gate    # 32 labelled prompts: gate classification and inject/skip
npm run release:check # version sync + build + tests + both checks + npm pack preview
```

CI lives in `.github/workflows/ci.yml`: Node 22 and 24 on Linux, macOS and
Windows, build + tests + both deterministic checks. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md).

## Roadmap

- [x] Event-sourced store + cross-device merge
- [x] Claude Code capture + hooks + MCP
- [x] Context pack + real token ledger + auto-linking
- [x] Local canvas UI + HTTP API
- [x] Browser extension capture/inject
- [x] Answer capture: web AI replies link back to the injected pack
- [x] Claude Code plugin (marketplace, hooks, commands, skill)
- [x] Incremental ingest, freshness warnings, paired benchmark
- [x] Multi-project home and secret redaction
- [x] Offline retrieval check, bilingual packs, `doctor`, privacy-first gitignore
- [x] Summary nodes, pack caching and session deltas
- [ ] Semantic embeddings (local ONNX) instead of token overlap

## Disclaimer

Independent project, **not affiliated with Anthropic, OpenAI, Google or any AI
provider**. Provided "as is" under the MIT license, without warranty. You are
responsible for the data in `.canvas/`, for syncing it safely, and for model/API
costs. Secret redaction is best-effort, not a security boundary. Savings depend
on the task and are not guaranteed. See [DISCLAIMER.md](DISCLAIMER.md).

## License

MIT
