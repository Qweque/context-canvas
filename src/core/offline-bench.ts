import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBundle, estimateTokens } from "./bundle.js";
import { Canvas } from "./store.js";
import type { NodeType } from "./types.js";

// Deterministic retrieval check. No model calls, no API keys: it measures
// whether a fixed question is answered by the context handed to the model,
// and how many tokens that context costs. Synthetic, so it is a coverage
// check, not a study of model behaviour.

interface Fixture {
  type: NodeType;
  title: string;
  content: string;
}

const MESSAGES: Fixture[] = [
  { type: "note", title: "Deployment target", content: "The canvas UI and HTTP API listen on 127.0.0.1. The web UI uses PORT=4317 by default; serve --port overrides it." },
  { type: "note", title: "Port environment", content: "Every service reads PORT from the environment. Production is behind a reverse proxy on 443; do not expose 4317 publicly." },
  { type: "decision", title: "Multi-project registry", content: "Registered projects are listed from CCANVAS_HOME/projects.json, falling back to ~/.ccanvas/projects.json." },
  { type: "note", title: "Registry cache", content: "The registry is a plain JSON file, not a database. Deleting it only loses the home listing, never canvas data." },
  { type: "decision", title: "Event log layout", content: "The source of truth is events/<device>.jsonl. SQLite is a rebuildable projection; ccanvas rebuild replays the log." },
  { type: "note", title: "Event ordering", content: "Events carry a lamport clock and a uuid. Merging takes the union by event id, then replays in lamport order." },
  { type: "decision", title: "SQLite driver", content: "The projection uses better-sqlite3. It is a native module, so the CLI needs node-gyp prebuilds on install." },
  { type: "note", title: "Storage alternative", content: "We evaluated sql.js and lowdb; better-sqlite3 stayed because synchronous reads keep hooks fast." },
  { type: "decision", title: "Pairing codes", content: "ccanvas serve --pair prints a one-time code. PAIR_TTL_MS = 600000 means codes expire after ten minutes." },
  { type: "note", title: "Extension auth", content: "The browser extension sends x-ccanvas-token in a request header. The canvas page reads the token from the URL fragment." },
  { type: "note", title: "Token exposure", content: "Tokens never go in query strings, so they do not land in server logs or browser history." },
  { type: "decision", title: "Near-duplicate output", content: "Two captures of the same idea are dropped when Jaccard > 0.9 on title and content tokens; the newest one wins." },
  { type: "note", title: "Dedup limits", content: "Near-duplicate detection only applies to ai_output and note nodes. Files and decisions are always kept." },
  { type: "decision", title: "CJK token estimate", content: "CJK is charged about one token per character for the ranges 0x2e80-0x9fff; Latin text is about one token per four characters." },
  { type: "note", title: "Search prefilter", content: "CJK search uses bigrams as a SQL prefilter, then scores by the longest contiguous match, with a title boost." },
  { type: "decision", title: "Bundle budget", content: "Bundles default to budgetChars 8000 and perNodeChars 700. A smaller budget is still a valid pack, just shorter." },
  { type: "note", title: "Answer contract", content: "Every pack starts with an answer contract: no restating, delta only, conclusion first, one clarifying question max." },
  { type: "decision", title: "事件溯源", content: "事件日志是唯一真相源。所有写入先追加事件，SQLite 只是可重建投影，丢失后可以重放恢复。" },
  { type: "note", title: "跨设备同步", content: "同步只传 events 目录和 canvas.json，canvas.db 和 server.json 是机器本地状态，不要同步。" },
  { type: "note", title: "隐私默认", content: "采集前会抹掉常见密钥形状；.canvas 目录默认被嵌套 .gitignore 忽略，避免对话内容误提交。" },
];

// Real project histories are thousands of messages, not twenty. Add filler
// with overlapping vocabulary so the cost comparison reflects that scale.
const FILLER_TOPICS = [
  "hook latency",
  "CI matrix",
  "extension pairing",
  "event replay",
  "search ranking",
  "token ledger",
  "canvas UI",
  "demo data",
  "secret redaction",
  "MCP tools",
  "incremental ingest",
  "freshness warning",
  "registry cache",
  "bundle budget",
  "title quality",
  "near duplicates",
  "CJK segmentation",
  "sync conflict",
  "benchmark noise",
  "privacy defaults",
];
const FILLER_KEYWORDS = [
  "port",
  "registry",
  "sqlite",
  "token",
  "budget",
  "cjk",
  "duplicate",
  "pairing",
  "event log",
];

const FILLER_TEMPLATES = [
  (topic: string, n: number, a: string, b: string) =>
    `During iteration ${n} we revisited ${topic}. The observation was that ${topic} changes startup time and the cost of a context pack; the ${a} path also interacts with ${b}. We measured the obvious variants and kept the simpler one. Follow-up ${n} records that the change held under repeated runs. The next step is to leave it alone unless a real regression appears.`,
  (topic: string, n: number, a: string, b: string) =>
    `Field note ${n}: ${topic} looked like a local detail until it met ${a} and ${b}. In practice the interaction matters more than either piece alone, which is why the decision is written down here instead of in a commit message. Nothing in this note is a product claim; it is background that a future reader can use to avoid repeating the investigation.`,
  (topic: string, n: number, a: string, b: string) =>
    `We compared two approaches to ${topic} on run ${n}. The first kept ${a} simple and left ${b} alone; the second moved work earlier but made failures harder to explain. The first won because it is easier to reason about when a ${a} result looks wrong. This paragraph exists so the pack has to rank real prose, not one-line labels.`,
  (topic: string, n: number, a: string, b: string) =>
    `Retro ${n} on ${topic}: the ${a} behaviour was surprising at first, then obvious. ${b} is the reason it is not configurable today; a flag would hide the problem rather than fix it. We agreed to revisit only if a user reports a concrete case where the default is wrong. Until then the trade-off stands.`,
  (topic: string, n: number, a: string, b: string) =>
    `Note ${n} on ${topic}: keep the ${a} path boring. The ${b} code is where bugs concentrate, so it should stay small and synchronous. That choice costs a little throughput but makes the hook predictable, which matters more for an interactive tool. This is background rationale, not a benchmark result.`,
  (topic: string, n: number, a: string, b: string) =>
    `Open question ${n}: does ${topic} still matter once ${a} is cached? We tested ${b} with repeated runs and saw no meaningful difference in the pack size. The conclusion was to stop optimising this path and spend the effort on retrieval quality instead. Revisit if the scale changes by an order of magnitude.`,
];

for (let i = 0; i < 60; i++) {
  const topic = FILLER_TOPICS[i % FILLER_TOPICS.length];
  const a = FILLER_KEYWORDS[i % FILLER_KEYWORDS.length];
  const b = FILLER_KEYWORDS[(i * 3 + 1) % FILLER_KEYWORDS.length];
  MESSAGES.push({
    type: i % 3 === 0 ? "note" : "decision",
    title: `${topic} — field note ${i + 1}`,
    content: FILLER_TEMPLATES[i % FILLER_TEMPLATES.length](topic, i + 1, a, b),
  });
}

const QUESTIONS: { q: string; gold: string }[] = [
  { q: "Which port does the web UI use by default?", gold: "PORT=4317" },
  { q: "Where is the multi-project registry stored?", gold: "CCANVAS_HOME" },
  { q: "How is the event log stored on disk?", gold: "events/<device>.jsonl" },
  { q: "Which SQLite driver does the projection use?", gold: "better-sqlite3" },
  { q: "How long do pairing codes stay valid?", gold: "PAIR_TTL_MS" },
  { q: "How does the browser extension authenticate?", gold: "x-ccanvas-token" },
  { q: "How are near-duplicate outputs detected?", gold: "Jaccard" },
  { q: "Which Unicode ranges count as CJK for token estimates?", gold: "0x2e80" },
  { q: "What is the default bundle character budget?", gold: "budgetChars 8000" },
  { q: "事件日志和 SQLite 的关系是什么？", gold: "唯一真相源" },
];

export interface RetrievalRow {
  strategy: string;
  hits: number;
  questions: number;
  recall: number;
  tokens: number;
  tokens_per_hit: number | null;
}

export interface OfflineBench {
  questions: number;
  messages: number;
  fixture_tokens: number;
  rows: RetrievalRow[];
}

export function runOfflineBench(): OfflineBench {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccanvas-offline-"));
  const canvas = Canvas.init(root, "offline");
  try {
    for (const m of MESSAGES) {
      canvas.addNode({ type: m.type, title: m.title, content: m.content });
    }
  } catch (err) {
    canvas.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    throw err;
  }

  const fullText = MESSAGES.map((m) => `${m.title}\n${m.content}`).join("\n\n");
  const fullTokens = estimateTokens(fullText);

  const rows: RetrievalRow[] = [];
  const hit = (text: string, gold: string) => (text.includes(gold) ? 1 : 0);

  let fullHits = 0;
  let canvasHits = 0;
  let canvasTokens = 0;

  for (const { q, gold } of QUESTIONS) {
    fullHits += hit(fullText, gold);

    // 1800 chars is a deliberately tight pack: retrieval must rank, not dump.
    const pack = buildBundle(canvas, q, { budgetChars: 1800, lang: "en" });
    canvasHits += hit(pack.markdown, gold);
    canvasTokens += pack.tokens;
  }

  try {
    canvas.db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }

  const n = QUESTIONS.length;
  const row = (strategy: string, hits: number, tokens: number): RetrievalRow => ({
    strategy,
    hits,
    questions: n,
    recall: hits / n,
    tokens,
    tokens_per_hit: hits ? Math.round(tokens / hits) : null,
  });

  rows.push(row("none", 0, 0));
  rows.push(row("full transcript", fullHits, fullTokens * n));
  rows.push(row("canvas pack", canvasHits, canvasTokens));

  return { questions: n, messages: MESSAGES.length, fixture_tokens: fullTokens, rows };
}

export function formatOfflineBench(report: OfflineBench): string {
  const lines = [
    `Offline retrieval check — ${report.questions} questions, ${report.messages} fixture messages, ${report.fixture_tokens.toLocaleString("en-US")} tokens, no model calls`,
    "",
    "strategy          recall   tokens/question   tokens / hit",
  ];
  for (const r of report.rows) {
    const recall = `${Math.round(r.recall * 100)}%`.padStart(5);
    const perQuestion = Math.round(r.tokens / r.questions).toLocaleString("en-US");
    const tokens = perQuestion.padStart(15);
    const perHit = r.tokens_per_hit === null ? "—" : r.tokens_per_hit.toLocaleString("en-US");
    lines.push(`${r.strategy.padEnd(17)}${recall}${tokens}${perHit.padStart(15)}`);
  }
  lines.push("", "Synthetic and deterministic: it measures coverage per token, not answer quality.");
  return lines.join("\n");
}
