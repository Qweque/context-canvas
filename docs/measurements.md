# Measurements

These are single-machine measurements, not a controlled study. They exist so a
reader can see both the wins and the cases where a pack does not pay off.

## Setup

- 2026-12-05, Windows 11, Node 24. `claude` 2.1.332.
- Graph: the development transcript for this project, ingested into `.canvas/`
  (17 MB, 182 nodes, 312 edges). It contains the decisions behind the cache,
  delta and pagination work.
- `ccanvas bench` spawns `claude -p` with `Read,Grep,Glob,LS`, max 6 turns. The
  "with" arm receives the pack in the prompt; the "without" arm does not.
- Pack budget: the `bench` default, 8,000 characters. The measured pack was
  **3,206 tokens / 12 nodes**.
- Costs are the `total_cost_usd` values reported by the CLI. Input includes
  cache reads, because that is what the session paid for.
- The prompts are Chinese because the graph is Chinese.

## Result 1: answer only in history

Question:

> 最初实测真实成本是多少：每次调用多少输入 token、一次会话多少次调用、bundle 多大？

The answer (≈9.5k input tokens per call, 116 calls in one session, an 815-token
bundle) is in the development conversation, not in the repository docs.

Three paired runs (one `--runs 1` invocation, then one `--runs 2` invocation):

| arm | tools | turns | input tokens | output tokens | cost | result |
|---|---:|---:|---:|---:|---:|---|
| without | 14 | 7 | 177,214 | 1,738 | $0.305 | max turns |
| with | 4 | 5 | 59,218 | 1,570 | $0.158 | ok |
| without | 17 | 7 | 148,386 | 3,234 | $0.230 | max turns |
| with | 11 | 7 | 131,210 | 3,092 | $0.239 | max turns |
| without | 15 | 7 | 135,035 | 1,997 | $0.309 | max turns |
| with | 9 | 10 | 125,141 | 2,640 | $0.233 | ok |

Aggregate:

| | tool calls | input tokens | output tokens | cost | completed |
|---|---:|---:|---:|---:|---:|
| without | 46 | 460,635 | 6,969 | $0.844 | 0/3 |
| with | 24 | 315,569 | 7,302 | $0.630 | 2/3 |
| change | **−48%** | **−31%** | +5% | **−25%** | |

The variance is large. One pair saved 48% of cost; another pair saved about 3%.
The consistent signal is fewer tool calls. The without arm never completed
within 6 turns.

## Result 2: answer is one grep away

Question:

> 会话 token 预算默认多少，首包超过预算会怎样？

README and source contain this. One pair:

| arm | tools | turns | input tokens | cost | result |
|---|---:|---:|---:|---:|---|
| without | 8 | 5 | 85,140 | $0.184 | max turns |
| with | 6 | 5 | 90,785 | $0.180 | max turns |

Tool calls fell 25%, but cost was essentially unchanged (−2%) and neither arm
finished. This matches the design: a pack does not replace a cheap grep.

## Deterministic checks

These need no API calls and are reproducible in CI:

| check | result |
|---|---|
| `ccanvas bench --offline` | full transcript 6,163 tokens/question → pack 514 tokens/question, 100% recall (91.7% fewer) |
| `ccanvas gate-eval` | 32/32 task classification, 32/32 inject/skip |
| pack size at the 2,500-character gate budget | 1,344–1,716 tokens for four project questions |
| whole graph (sum of node summaries) | 10,540 tokens, 182 nodes |
| instrumented session | 1,277 API calls, 8.75M new input, 747k output, 154.9M cache read (94.7% of input) |

The instrumented session is the Claude Code conversation that built this repo,
not a normal user session. It shows why "injected vs total input" is not a
saving claim: the conversation itself dominates.

## Reproduce

```bash
cd /path/to/context-canvas
ccanvas init --name context-canvas
# ingest the transcript you want to test
ccanvas ingest --dir <dir-with-transcripts>
ccanvas bundle "<question>" --budget 2500 --json
ccanvas bench "<question>" --runs 3 --max-turns 6
```

`bench` uses the real API and costs money. Run one pair first; use `--runs 3`
only when the direction matters more than a single noisy result.

## Caveats

- One project, one language, one model, one machine.
- The two questions were chosen to show a win and a non-win, not sampled at
  random. Do not generalize the percentages.
- The with-pack arm sometimes still explores the repo, so pack tokens can be
  paid without reducing tool calls.
- A stale pack can answer confidently and wrongly. Ingest before measuring.
- Tool calls are counted from the CLI transcript and deduped by tool id.
- Cost is API-reported; it includes cache reads and the model's own turns.
