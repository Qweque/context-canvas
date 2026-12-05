# Why context-canvas

Most AI project tools assume the hard part is finding text. The hard part is
usually remembering **what was decided, why, and what is still open** — across
CLI sessions, web chats, files and time. `context-canvas` is a local, typed graph
of that trail, plus a budgeted pack the next AI can read in one shot.

This page is the honest version: where it helps, where it does not, and how to
check on your own data.

## What it is not

- **Not `CLAUDE.md`.** Stable instructions belong in `CLAUDE.md`. The canvas
  records the evolving trail: decisions, outputs, files, open questions.
- **Not a code index.** Grep, LSP and the repo answer "where is this symbol".
  The canvas answers "why is it this way, and what did we already try".
- **Not a vector database.** Retrieval is lexical and deterministic today. That
  is a limitation; synonyms and paraphrases can be missed.
- **Not a cloud service.** Data lives in `.canvas/` on your machine. There is no
  account, no server, and no sync unless you set one up.

## Where it pays

The pack is most valuable when the answer is in **conversation history**, not in
the working tree:

- "Why did we choose better-sqlite3?" — the rationale is in a past decision.
- "Where did we leave the gate work?" — status is spread across recent turns.
- "What did we already try for Chinese search?" — the rejected options matter.
- "Is the login bug fixed yet?" — the fix is in history, not in a symbol name.

In a paired check on a real project, a question answerable only from history
went from 15 tool calls and no answer ($0.164) to 0 tool calls and a correct
answer ($0.026). A second question went from 5 tools/$0.101 to 0 tools/$0.012.
These are single runs, documented in the README, not a controlled study.

For web AI, the same pack also carries an answer contract: do not restate the
context, return only the delta, lead with the conclusion, ask at most one
question. That reduces quota spent on filler.

## Where it does not

- **Code work.** "Fix the login bug", "refactor this module", "run the tests" —
  the repo and tools are cheaper. The gate skips these.
- **One-grep answers.** If a symbol or constant is one search away, a pack adds
  tokens without replacing exploration. Measured example: 5 tools without a
  pack, 6 with it.
- **No relevant history.** A new topic, a general-knowledge question, or a weak
  lexical match. The gate errs toward injecting nothing.
- **A stale pack.** The pack has a timestamp and a freshness warning, but an
  outdated pack can answer confidently and wrongly. Ingest before relying on it.

The design principle is simple: a skipped pack costs zero tokens. A wrong pack
costs tokens **and** attention. The default is therefore "do not inject".

## How it decides

Before a prompt is recorded, the gate classifies the task:

1. Code work (verbs, paths, shell commands, stack traces) → skip.
2. Context work (decisions, rationale, plans, status, back-references) → measure
   lexical evidence against the graph.
3. Strong evidence → inject a task-shaped pack. Weak evidence → skip.

A bare code noun (`sql`) or a library name (`sql.js`) is weak evidence: "why did
we pick sql.js?" is a decision; "edit sql.js" is work. File-only matches count as
code. "Is it fixed yet?" counts as a status question.

Packs are shaped by subtype: rationale questions prefer decisions and notes;
status questions prefer recent intents and decisions, use shorter node text and a
smaller budget. After the first full pack, a session receives only small deltas
of new context created by other surfaces, excluding its own prompts and answers,
and total injected tokens are capped by `CCANVAS_SESSION_TOKEN_BUDGET`.

Packs are cached until the graph changes. The cache is not a frozen snapshot:
any new node or edge invalidates the stamp, so live captures reach the next pack
while unchanged questions avoid rebuilding the same Markdown.

Large packs can be paginated: the CLI and MCP ask for a page size and a page
number, so the consumer pulls more only when it needs more. Page 1 carries the
answer contract; later pages are content only.

See the README section "When it injects — and when it doesn't" for the exact
thresholds.

## Verify it yourself

No model calls, no API key:

```bash
ccanvas bench --offline   # retrieval recall and tokens per question
ccanvas gate-eval         # 32 labelled prompts: task classification + inject/skip
```

With a model, paired:

```bash
ccanvas bench "<question only history can answer>"
```

Observational, after real sessions:

```bash
ccanvas ab                # tool calls per turn, injected vs not
```

What each number means:

- **Offline recall** measures whether the fact is still in the pack, not whether
  the model answers well.
- **Gate check** is an authored fixture maintained with the code. It is a
  regression net, not independent labelling.
- **`bench`** is a paired run; one run is noisy, use `--runs 3` when it matters.
- **`ab`** is correlational. Sessions differ; sample size matters.

## Limitations

- Retrieval is lexical. Paraphrases can miss; a local embedding model is on the
  roadmap.
- The task classifier is heuristic. It is tested against a labelled fixture, but
  it will be wrong at the edges; `ccanvas gate "<prompt>"` shows the reason.
- `better-sqlite3` is a native module. Installing from GitHub needs a build
  step; publishing to npm is what makes the `npx` fallback work.
- The canvas is local-first by design. Cross-device sync is whatever you choose:
  git, Syncthing, OneDrive, with the caveats in the README.

## Related

- [README](../README.md) — setup, commands, performance numbers.
- [README.zh-CN](../README.zh-CN.md) — 中文说明。
