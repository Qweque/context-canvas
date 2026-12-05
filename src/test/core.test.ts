import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { autoLink } from "../core/autolink.js";
import { buildBundle, estimateTokens } from "../core/bundle.js";
import { buildBundleCached, cacheStats, clearCache } from "../core/cache.js";
import { EventLog, shortId } from "../core/events.js";
import { ingestClaudeDir, transcriptFreshness } from "../core/ingest.js";
import { listProjects, registerProject } from "../core/registry.js";
import {
  alreadyInjected,
  decideDelta,
  decideInjection,
  injectionState,
  markInjected,
  matchEvidence,
} from "../core/gate.js";
import { runGateBench } from "../core/gate-bench.js";
import { runOfflineBench } from "../core/offline-bench.js";
import { buildResumePlan } from "../core/resume.js";
import { redactSecrets } from "../core/scrub.js";
import { titleOf } from "../core/summarize.js";
import { Canvas } from "../core/store.js";
import type { Envelope } from "../core/types.js";

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function tempProject(): string {
  const root = tempDir("ccanvas-");
  const canvas = Canvas.init(root, "test");
  canvas.db.close();
  return root;
}

const openCanvases: Canvas[] = [];

/** Open a canvas and remember it, so the after-hook can close SQLite. */
function openCanvas(root: string): Canvas {
  const canvas = new Canvas(root);
  openCanvases.push(canvas);
  return canvas;
}

// Windows cannot delete a directory whose SQLite file is still open, so close
// every handle before removing the temp dirs.
test.after(() => {
  for (const canvas of openCanvases) {
    try {
      canvas.db.close();
    } catch {
      // Already closed.
    }
  }
  for (const root of tempRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Best effort: a leftover temp dir is not a test failure.
    }
  }
});

test("event log dedupes and sorts by lamport", () => {
  const make = (id: string, lamport: number): Envelope => ({
    id,
    ts: 0,
    lamport,
    device: "d",
    event: { kind: "node_touch", node_id: "n", at: 0 },
  });
  const sorted = EventLog.readSorted([
    make("b", 2),
    make("a", 1),
    make("b", 2),
    make("c", 3),
  ]);
  assert.deepEqual(sorted.map((e) => e.id), ["a", "b", "c"]);
});

test("nodes and edges are idempotent", () => {
  const canvas = openCanvas(tempProject());
  const first = canvas.addNode({ type: "note", title: "t", content: "same" });
  const second = canvas.addNode({ type: "note", title: "t", content: "same" });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(canvas.counts().nodes, 1);

  const other = canvas.addNode({ type: "note", title: "u", content: "other" });
  const edge = canvas.addEdge(first.node.id, other.node.id, "references");
  const again = canvas.addEdge(first.node.id, other.node.id, "references");
  assert.equal(edge.created, true);
  assert.equal(again.created, false);
  assert.equal(canvas.counts().edges, 1);
});

test("projection rebuilds from the event log", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const a = canvas.addNode({ type: "note", title: "a", content: "alpha" });
  const b = canvas.addNode({ type: "note", title: "b", content: "beta" });
  canvas.addEdge(a.node.id, b.node.id, "references");
  canvas.recordBundle({
    query: "alpha",
    nodes: 1,
    total_nodes: 2,
    tokens: 10,
    full_tokens: 100,
  });

  const before = canvas.counts();
  canvas.db.close();
  fs.rmSync(path.join(root, ".canvas", "canvas.db"));
  const rebuilt = openCanvas(root);
  assert.deepEqual(rebuilt.counts(), before);
  assert.equal(rebuilt.ledgerStats().bundles, 1);
});

test("sync applies events from another device", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const env: Envelope = {
    id: "evt-foreign",
    ts: Date.now(),
    lamport: 1,
    device: "other-device",
    event: {
      kind: "node_upsert",
      node: {
        id: "foreign-node",
        type: "note",
        title: "from other device",
        content: "synced",
        content_hash: "h",
        origin: "manual",
        surface: "cli",
        salience: 0,
        created_at: 1,
        updated_at: 1,
        last_accessed_at: 1,
        meta: {},
      },
    },
  };
  fs.writeFileSync(
    path.join(root, ".canvas", "events", "other-device.jsonl"),
    JSON.stringify(env) + "\n",
  );
  assert.equal(canvas.sync(), 1);
  assert.equal(canvas.nodeById("foreign-node")?.title, "from other device");
});

test("bundle respects budget, delta and the answer contract", () => {
  const canvas = openCanvas(tempProject());
  const topics = [
    "事件溯源", "跨设备同步", "浏览器扩展", "token 账本", "抽取式摘要",
    "中文检索", "画布界面", "MCP 协议", "hooks 采集", "自动连边",
    "预算裁剪", "回答约定", "delta 包", "warm start", "资源登记",
    "本地服务", "权限 token", "事件重放", "幂等写入", "墓碑删除",
  ];
  for (let i = 0; i < 20; i++) {
    canvas.addNode({
      type: "ai_output",
      title: `note ${i}`,
      content: `画布 token ${topics[i]}。`.repeat(40),
    });
  }
  const full = buildBundle(canvas, "画布 token", { budgetChars: 100000 });
  const small = buildBundle(canvas, "画布 token", { budgetChars: 1500 });
  assert.ok(small.tokens < full.tokens);
  assert.match(small.markdown, /回答约定/);
  assert.ok(small.nodeIds.length >= 1);

  const delta = buildBundle(canvas, "画布 token", {
    budgetChars: 100000,
    since: Date.now() + 60_000,
  });
  assert.equal(delta.nodeIds.length, 0);
});

test("ingest parses transcripts into intents, outputs and file edges", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const sessions = tempDir("ccanvas-sessions-");
  const file = path.join(root, "src.ts");
  fs.writeFileSync(file, "export const x = 1;");

  const lines = [
    {
      type: "user",
      sessionId: "s1",
      message: { role: "user", content: "帮我改一下 src.ts" },
    },
    {
      type: "assistant",
      sessionId: "s1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "好的，先看文件。" },
          { type: "tool_use", name: "Read", input: { file_path: file } },
        ],
      },
    },
    {
      type: "user",
      sessionId: "s1",
      message: {
        role: "user",
        content: [{ type: "tool_result", content: "export const x = 1;" }],
      },
    },
  ];
  fs.writeFileSync(
    path.join(sessions, "s1.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const stats = ingestClaudeDir(canvas, sessions);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.nodes, 3); // intent + ai_output + file
  assert.equal(stats.edges, 2); // answers + used_in
  assert.ok(canvas.nodeById(shortId(`file:${path.resolve(file)}`)));
});

test("ingest records real token usage and tool call counts", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const sessions = tempDir("ccanvas-usage-");

  const message = {
    type: "assistant",
    sessionId: "s1",
    uuid: "u1",
    timestamp: "2026-12-01T00:00:00.000Z",
    message: {
      id: "msg-1",
      role: "assistant",
      model: "test-model",
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 0,
      },
      content: [
        { type: "text", text: "hi" },
        { type: "tool_use", name: "Read", input: {} },
        { type: "tool_use", name: "Grep", input: {} },
      ],
    },
  };
  // The same message repeats across lines; it must be counted once.
  fs.writeFileSync(
    path.join(sessions, "s1.jsonl"),
    [message, message, message].map((m) => JSON.stringify(m)).join("\n") + "\n",
  );

  const stats = ingestClaudeDir(canvas, sessions);
  assert.equal(stats.usage_calls, 1);
  assert.equal(stats.usage_tool_calls, 2);

  const totals = canvas.usageTotals();
  assert.equal(totals.input_tokens, 100);
  assert.equal(totals.cache_read_tokens, 900);
  assert.equal(totals.output_tokens, 20);
  assert.equal(totals.tool_calls, 2);
});

test("ingest counts tool calls that stream on a separate line from usage", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const usage = { input_tokens: 50, output_tokens: 10 };
  const lines = [
    {
      type: "assistant",
      message: {
        id: "msg-1",
        model: "m",
        usage,
        content: [{ type: "text", text: "先看看文件。" }],
      },
    },
    {
      type: "assistant",
      message: {
        id: "msg-1",
        model: "m",
        content: [{ type: "tool_use", id: "tool-a", name: "Read", input: {} }],
      },
    },
    {
      type: "assistant",
      message: {
        id: "msg-2",
        model: "m",
        content: [
          { type: "tool_use", id: "tool-b", name: "Grep", input: {} },
          { type: "tool_use", id: "tool-b", name: "Grep", input: {} },
        ],
      },
    },
  ];
  fs.writeFileSync(
    path.join(dir, "s1.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  const canvas = openCanvas(root);
  const stats = ingestClaudeDir(canvas, dir);
  assert.equal(stats.usage_calls, 1);
  assert.equal(stats.usage_tool_calls, 2);
  assert.equal(canvas.usageTotals().tool_calls, 2);
});

test("ledger compares injection against real input and tool rate", () => {
  const canvas = openCanvas(tempProject());

  canvas.recordBundle({
    query: "q",
    nodes: 1,
    total_nodes: 5,
    tokens: 500,
    full_tokens: 5000,
    session_id: "with",
  });
  // Capture after the bundle: the ledger counts usage since the last injection.
  const now = Date.now();
  canvas.recordUsage({
    session_id: "with",
    origin: "claude-code",
    model: "m",
    calls: 10,
    tool_calls: 5,
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    first_at: now,
    last_at: now,
  });
  canvas.recordUsage({
    session_id: "without",
    origin: "claude-code",
    model: "m",
    calls: 10,
    tool_calls: 30,
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    first_at: now,
    last_at: now,
  });

  const report = canvas.ledgerReport();
  assert.equal(report.injected, 500);
  assert.ok(report.baseline && report.baseline > 0);

  const rate = canvas.toolRateReport();
  assert.equal(rate.withBundle?.per_turn, 0.5);
  assert.equal(rate.withoutBundle?.per_turn, 3);
  assert.ok(rate.withBundle!.per_turn < rate.withoutBundle!.per_turn);
});

test("search ranks rare, title-matching terms above common ones", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({ type: "note", title: "通用说明", content: "画布 画布 画布 画布 画布" });
  canvas.addNode({ type: "note", title: "上下文画布 token", content: "画布 画布" });
  canvas.addNode({ type: "note", title: "无关", content: "今天天气不错" });

  const results = canvas.searchNodes("上下文画布 token", 5);
  assert.ok(results.length >= 1);
  assert.equal(results[0].title, "上下文画布 token");

  const common = canvas.searchNodes("画布", 5);
  assert.ok(common.length >= 2);
});

test("autolink connects similar nodes deterministically", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "SQLite 事件溯源",
    content: "用 SQLite 存储事件日志，canvas.db 只是投影，可以随时重建。".repeat(3),
  });
  canvas.addNode({
    type: "note",
    title: "SQLite 投影重建",
    content: "事件日志是真相源，SQLite 投影可以重建，事件按 lamport 排序。".repeat(3),
  });
  canvas.addNode({
    type: "note",
    title: "完全无关",
    content: "今天天气不错，去公园散步。".repeat(3),
  });
  const result = autoLink(canvas, { threshold: 0.1 });
  assert.ok(result.edges >= 1);
  assert.equal(autoLink(canvas, { threshold: 0.1 }).edges, 0); // idempotent
});

test("titles prefer headings and low-signal nodes are filtered", () => {
  const canvas = openCanvas(tempProject());
  const long =
    "明白了，先说结论。\n\n## 两条采集通路\n\nCLI 走 hooks，网页走扩展，最终写进同一张图。".repeat(20);
  canvas.addNode({
    type: "ai_output",
    title: "明白了，先说结论。",
    content: long,
  });
  const low = canvas.addNode({ type: "intent", title: "1", content: "1" });
  const bundle = buildBundle(canvas, "采集通路", { budgetChars: 4000 });
  assert.ok(!bundle.nodeIds.includes(low.node.id));
  assert.ok(bundle.markdown.includes("两条采集通路"));
  assert.ok(!bundle.markdown.includes("```"));
});

test("search prefers the longest query span over incidental bigrams", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "浏览器扩展注入",
    content: "扩展通过 content script 把上下文包插入输入框。".repeat(4),
  });
  canvas.addNode({
    type: "note",
    title: "Rusted Warfare 训练",
    content: "模型先判断局面，再输出宏观动作；这属于上下文切换问题。".repeat(4),
  });
  const results = canvas.searchNodes("浏览器扩展怎么注入上下文包", 5);
  assert.equal(results[0].title, "浏览器扩展注入");
});

test("search strips trailing punctuation from Latin terms", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "decision",
    title: "Search without FTS5",
    content: "FTS5 was rejected because it segments Chinese poorly.",
  });
  const results = canvas.searchNodes("为什么不用 FTS5？", 5);
  assert.equal(results[0].title, "Search without FTS5");

  const ascii = canvas.searchNodes("Why use FTS5.", 5);
  assert.equal(ascii[0].title, "Search without FTS5");
});

test("bundle charges a repeated long line once", () => {
  const canvas = openCanvas(tempProject());
  const shared =
    "The injection gate skips code tasks and only injects when the evidence is strong enough to pay for itself.";
  canvas.addNode({
    type: "note",
    title: "Gate A",
    content: `${shared}\nUnique detail A: the budget is 2500 characters.`,
  });
  canvas.addNode({
    type: "note",
    title: "Gate B",
    content: `${shared}\nUnique detail B: at most one automatic pack per session.`,
  });

  const pack = buildBundle(canvas, "gate", {
    budgetChars: 3000,
    perNodeChars: 600,
  });
  assert.equal(pack.markdown.split(shared).length - 1, 1);
  assert.ok(pack.markdown.includes("Unique detail A"));
  assert.ok(pack.markdown.includes("Unique detail B"));
});

test("bundle drops superseded nodes", () => {
  const canvas = openCanvas(tempProject());
  const oldDecision = canvas.addNode({
    type: "decision",
    title: "错误码用数字",
    content: "决定：错误码用 1001 / 1002 这样的数字。",
  });
  const newDecision = canvas.addNode({
    type: "decision",
    title: "错误码改用短字符串",
    content: "决定：错误码改用 E_USAGE、E_NOT_FOUND 这样的短字符串。",
  });
  canvas.addEdge(newDecision.node.id, oldDecision.node.id, "supersedes", {
    evidence: "revised",
  });

  const bundle = buildBundle(canvas, "错误码", { budgetChars: 10000 });
  assert.ok(bundle.nodeIds.includes(newDecision.node.id));
  assert.ok(!bundle.nodeIds.includes(oldDecision.node.id));
});

test("ingest keeps one node per assistant message, not per turn", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "user", uuid: "u1", message: { content: "开始优化" } },
    {
      type: "assistant",
      message: {
        id: "m1",
        content: [{ type: "text", text: "## 第一步\n先改账本。" }],
      },
    },
    {
      type: "assistant",
      message: {
        id: "m2",
        content: [{ type: "text", text: "## 第二步\n再改检索。" }],
      },
    },
  ];
  fs.writeFileSync(
    path.join(dir, "s1.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const canvas = openCanvas(root);
  const stats = ingestClaudeDir(canvas, dir);
  assert.equal(stats.nodes, 3);
  const outputs = canvas
    .allNodes(50)
    .filter((n) => n.type === "ai_output")
    .map((n) => n.title)
    .sort();
  assert.deepEqual(outputs, ["第一步", "第二步"]);
});

test("incremental ingest only reads appended lines and does not double count usage", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "s1.jsonl");
  const usage = {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const first = [
    { type: "user", uuid: "u1", message: { content: "第一轮问题" } },
    {
      type: "assistant",
      message: {
        id: "m1",
        model: "m",
        usage,
        content: [{ type: "text", text: "第一轮回答" }],
      },
    },
  ];
  fs.writeFileSync(file, first.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const canvas = openCanvas(root);
  const s1 = ingestClaudeDir(canvas, dir);
  assert.equal(s1.nodes, 2);
  assert.equal(s1.usage_calls, 1);
  assert.equal(canvas.usageTotals().input_tokens, 100);

  // Nothing new: a second pass is a no-op.
  const s2 = ingestClaudeDir(canvas, dir);
  assert.equal(s2.changed, 0);
  assert.equal(s2.nodes, 0);
  assert.equal(canvas.usageTotals().input_tokens, 100);

  // Append a turn: only the new lines are parsed, usage accumulates.
  const more = [
    { type: "user", uuid: "u2", message: { content: "第二轮问题" } },
    {
      type: "assistant",
      message: {
        id: "m2",
        model: "m",
        usage,
        content: [{ type: "text", text: "第二轮回答" }],
      },
    },
  ];
  fs.appendFileSync(file, more.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const s3 = ingestClaudeDir(canvas, dir);
  assert.equal(s3.changed, 1);
  assert.equal(s3.nodes, 2);
  assert.equal(canvas.usageTotals().input_tokens, 200);
  assert.equal(canvas.usageTotals().calls, 2);
});

test("incremental ingest waits for a complete trailing line", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "s1.jsonl");
  const line = JSON.stringify({ type: "user", uuid: "u1", message: { content: "半行" } });
  fs.writeFileSync(file, line.slice(0, 20));

  const canvas = openCanvas(root);
  assert.equal(ingestClaudeDir(canvas, dir).nodes, 0);
  fs.appendFileSync(file, line.slice(20) + "\n");
  assert.equal(ingestClaudeDir(canvas, dir).nodes, 1);
});

test("freshness reports transcripts newer than the last ingest", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), "");
  const canvas = openCanvas(root);
  ingestClaudeDir(canvas, dir);
  assert.equal(transcriptFreshness(canvas, dir).stale, false);

  // Appended bytes count even when the filesystem mtime lands on the same ms.
  fs.appendFileSync(path.join(dir, "s1.jsonl"), '{"type":"user","message":{"content":"x"}}\n');
  assert.equal(transcriptFreshness(canvas, dir).changed_files, 1);

  // After ingest, both signals are clean again.
  ingestClaudeDir(canvas, dir);
  assert.equal(transcriptFreshness(canvas, dir).stale, false);

  // A future mtime is also a change signal.
  const later = Date.now() + 5000;
  fs.utimesSync(path.join(dir, "s1.jsonl"), later / 1000, later / 1000);
  const fresh = transcriptFreshness(canvas, dir);
  assert.equal(fresh.stale, true);
  assert.equal(fresh.changed_files, 1);
});

test("stale packs carry a warning, fresh packs do not", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({ type: "note", title: "部署说明", content: "部署到 127.0.0.1:4173。" });
  const stale = buildBundle(canvas, "部署", {
    budgetChars: 4000,
    stale: { changed_files: 2, last_run: Date.now() - 1000 },
  });
  assert.match(stale.markdown, /本包可能过时/);
  const fresh = buildBundle(canvas, "部署", { budgetChars: 4000 });
  assert.doesNotMatch(fresh.markdown, /本包可能过时/);
  assert.match(fresh.markdown, /生成于 \d{4}-\d{2}-\d{2}/);
});

test("token estimate charges CJK per character and Latin per four", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("上下文画布"), 5);
  assert.equal(estimateTokens("abcdefgh"), 2);
  assert.ok(estimateTokens("中文中文") > estimateTokens("abcdefgh"));
});

test("bundle drops near-duplicate outputs and keeps the newest", async () => {
  const canvas = openCanvas(tempProject());
  const text =
    "决定把事件日志作为唯一真相源，SQLite 只是可重建投影，所有写入都先追加事件再重放。";
  const old = canvas.addNode({ type: "note", title: "旧说法", content: text });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const fresh = canvas.addNode({
    type: "note",
    title: "新说法",
    content: text + "（补充）",
  });
  const bundle = buildBundle(canvas, "事件日志 真相源", { budgetChars: 8000 });
  assert.ok(bundle.nodeIds.includes(fresh.node.id));
  assert.ok(!bundle.nodeIds.includes(old.node.id));
});

test("secrets are scrubbed before they reach the event log", () => {
  const root = tempProject();
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "s1.jsonl"),
    JSON.stringify({
      type: "user",
      uuid: "u1",
      message: {
        content: "key 是 " + "sk-ant-" + "abcdefghijklmnop" + " 和 ghp_abcdefghijklmnopqrstuvwx，password=hunter2",
      },
    }) + "\n",
  );
  const canvas = openCanvas(root);
  ingestClaudeDir(canvas, dir);
  const node = canvas.allNodes(5)[0];
  assert.ok(!node.content.includes("sk-ant-" + "abcdefghijklmnop"));
  assert.ok(!node.content.includes("ghp_abcdefghijklmnopqrstuvwx"));
  assert.ok(!node.content.includes("hunter2"));
  assert.match(node.content, /REDACTED/);

  assert.equal(
    redactSecrets("sk-ant-" + "abcdefghijklmnop"),
    "sk-ant-[REDACTED]",
  );
  assert.equal(redactSecrets("Bearer abcdefghijklmnopqrstu"), "Bearer [REDACTED]");
});

test("resume falls back to recent activity when the last prompt is noise", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "事件日志是唯一真相源",
    content: "所有写入先追加事件，SQLite 只是可重建投影。",
  });
  canvas.addNode({ type: "intent", title: "继续", content: "继续" });

  const plan = buildResumePlan(canvas, 8);
  assert.ok(plan.bundleNodes > 0);
  assert.ok(!plan.bundle.includes("## 空图"));
});

test("ingest skips metadata and tool-result lines but keeps real turns", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const sessions = tempDir("ccanvas-skip-");
  const huge = "x".repeat(5000);
  const lines = [
    { type: "file-history-snapshot", snapshot: huge, messageId: "s" },
    {
      parentUuid: "p",
      type: "user",
      uuid: "tool-1",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: huge }],
      },
    },
    { parentUuid: "p", type: "user", uuid: "u1", message: { content: "做个上下文画布" } },
    {
      parentUuid: "u1",
      type: "assistant",
      uuid: "a1",
      message: {
        id: "m1",
        model: "test-model",
        content: [{ type: "text", text: "好，先做事件日志。" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    },
  ];
  fs.writeFileSync(
    path.join(sessions, "s1.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const stats = ingestClaudeDir(canvas, sessions);
  assert.equal(stats.nodes, 2);
  assert.equal(stats.usage_calls, 1);
  const titles = canvas.allNodes(10).map((n) => n.title);
  assert.ok(titles.some((t) => t.includes("做个上下文画布")));
  assert.ok(!canvas.allNodes(10).some((n) => n.content.includes("x".repeat(100))));
});

test("offline retrieval check covers facts at a fraction of full history", () => {
  const report = runOfflineBench();
  const full = report.rows.find((r) => r.strategy === "full transcript")!;
  const pack = report.rows.find((r) => r.strategy === "canvas pack")!;
  assert.equal(full.hits, report.questions);
  assert.ok(pack.hits >= Math.ceil(report.questions * 0.9));
  assert.ok(pack.tokens < full.tokens / 3);
});

test("English queries get an English pack", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Deployment port",
    content: "The web UI listens on PORT=4317.",
  });
  const bundle = buildBundle(canvas, "deployment port", {
    budgetChars: 4000,
    lang: "en",
  });
  assert.match(bundle.markdown, /## Answer contract/);
  assert.match(bundle.markdown, /> Query:/);
  assert.doesNotMatch(bundle.markdown, /回答约定/);
});

test("titles strip markdown and stay within 80 characters", () => {
  assert.equal(titleOf("## **部署说明**\n正文"), "部署说明");
  assert.equal(titleOf("见 [文档](https://example.com) 的 `Port` 设置"), "见 文档 的 Port 设置");
  const long = titleOf("a".repeat(200));
  assert.ok(long.length <= 80);
  assert.ok(long.endsWith("…"));
});

test("init keeps .canvas out of git by default", () => {
  const root = tempProject();
  const ignore = path.join(root, ".canvas", ".gitignore");
  assert.ok(fs.existsSync(ignore));
  const text = fs.readFileSync(ignore, "utf8");
  assert.match(text, /\*/);
  assert.match(text, /!\.gitignore/);
});

test("ingest drops navigation-only turns but keeps short real ones", () => {
  const root = tempProject();
  const canvas = openCanvas(root);
  const sessions = tempDir("ccanvas-noise-");
  const lines = [
    { type: "user", uuid: "u1", message: { content: "继续" } },
    { type: "user", uuid: "u2", message: { content: "1" } },
    { type: "user", uuid: "u3", message: { content: "半行" } },
    { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "好的" }] } },
    {
      type: "assistant",
      message: { id: "m2", content: [{ type: "text", text: "第一轮回答" }] },
    },
  ];
  fs.writeFileSync(
    path.join(sessions, "s1.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  const stats = ingestClaudeDir(canvas, sessions);
  assert.equal(stats.nodes, 2);
  const contents = canvas.allNodes(10).map((n) => n.content);
  assert.ok(contents.includes("半行"));
  assert.ok(contents.includes("第一轮回答"));
});

test("gate injects when the prompt matches the graph and skips when it does not", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Deployment port",
    content: "The web UI listens on PORT=4317; the reverse proxy uses 443.",
  });

  const hit = decideInjection(canvas, "What port does the deployment use?");
  assert.equal(hit.inject, true);
  assert.ok(hit.pack && hit.pack.markdown.includes("PORT=4317"));

  const miss = decideInjection(canvas, "Write a JavaScript regex that matches email addresses");
  assert.equal(miss.inject, false);
  // A skipped prompt never returns a pack, even if the cost was estimated.
  assert.equal(miss.pack, undefined);
});

test("gate uses graph shape: file-only matches count as code work", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({ type: "file", title: "src/server.ts", content: "HTTP server entry." });
  canvas.addNode({ type: "file", title: "src/server-config.ts", content: "Server config." });

  const decision = decideInjection(canvas, "What about the server thing?");
  assert.equal(decision.task, "code");
  assert.equal(decision.inject, false);
  assert.match(decision.reason, /matches files/);
});

test("gate skips a weak context match without building a pack", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Port settings",
    content: "Port 4317 is the local web UI.",
  });

  const decision = decideInjection(canvas, "Who painted the port at sunrise?");
  assert.equal(decision.inject, false);
  assert.equal(decision.reason, "weak match; not injecting");
  // The expensive pack build is skipped, so no cost is estimated.
  assert.equal(decision.pack_tokens, null);
  assert.equal(decision.pack, undefined);
});

test("gate skips code work even when history mentions the file", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "src/server.ts",
    content: "src/server.ts reads PORT=4317 and starts the HTTP server.",
  });
  const decision = decideInjection(canvas, "Fix the port handling in src/server.ts");
  assert.equal(decision.task, "code");
  assert.equal(decision.inject, false);
  assert.match(decision.reason, /code task/);
});

test("gate treats an is-it-done question as context, not code work", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Login bug",
    content: "The login bug was fixed by refreshing the token.",
  });

  const status = decideInjection(canvas, "Is the login bug fixed yet?");
  assert.equal(status.task, "context");
  assert.equal(status.inject, true);

  const work = decideInjection(canvas, "Fix the login bug");
  assert.equal(work.task, "code");
  assert.equal(work.inject, false);
});

test("gate does not read context words out of filenames", () => {
  const canvas = openCanvas(tempProject());
  const decision = decideInjection(canvas, "Edit docs/why.md");
  assert.equal(decision.task, "code");
  assert.equal(decision.inject, false);
});

test("gate evaluation meets the labelled baseline", () => {
  const report = runGateBench();
  assert.ok(
    report.task_accuracy >= 0.9,
    `task accuracy ${report.task_accuracy} below 0.9: ${JSON.stringify(report.failures)}`,
  );
  assert.ok(
    report.inject_accuracy >= 0.85,
    `inject accuracy ${report.inject_accuracy} below 0.85: ${JSON.stringify(report.failures)}`,
  );
});

test("gate labels task subtypes for pack shaping", () => {
  const canvas = openCanvas(tempProject());
  assert.equal(decideInjection(canvas, "当前进度如何？").subtype, "status");
  assert.equal(decideInjection(canvas, "为什么选 better-sqlite3？").subtype, "decision");
  assert.equal(decideInjection(canvas, "继续").subtype, "resume");
  assert.equal(decideInjection(canvas, "改一下计划").task, "context");
  assert.equal(decideInjection(canvas, "Fix the bug").subtype, "code");
  assert.equal(decideInjection(canvas, "FTS5 是什么？").subtype, "general");
});

test("bundle can prefer types and add recent seeds", () => {
  const canvas = openCanvas(tempProject());
  for (let i = 0; i < 6; i++) {
    canvas.addNode({
      type: "note",
      title: `Gate note ${i}`,
      content: `gate note number ${i} with enough detail to stay in a pack`,
    });
  }
  const decision = canvas.addNode({
    type: "decision",
    title: "Gate decision",
    content: "gate decision: inject only when the evidence is strong.",
  });
  const shaped = buildBundle(canvas, "gate", {
    budgetChars: 600,
    preferTypes: ["decision"],
  });
  assert.ok(shaped.nodeIds.includes(decision.node.id));

  const recent = canvas.addNode({
    type: "decision",
    title: "Fresh choice",
    content: "A recent decision that does not share the query words.",
  });
  const withRecent = buildBundle(canvas, "gate note", {
    budgetChars: 1200,
    perNodeChars: 200,
    recentSeeds: 1,
  });
  assert.ok(withRecent.nodeIds.includes(recent.node.id));
});

test("gate treats a code continuation as code, not a resume", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({ type: "note", title: "parsePort", content: "修正 parsePort 函数。" });
  const decision = decideInjection(canvas, "继续修这个函数");
  assert.equal(decision.task, "code");
  assert.equal(decision.inject, false);
});

test("gate treats a pure continuation as recent activity but not an empty graph", () => {
  const empty = openCanvas(tempProject());
  assert.equal(decideInjection(empty, "继续").inject, false);

  const canvas = openCanvas(tempProject());
  canvas.addNode({ type: "note", title: "下一步", content: "补齐 gate 的测试。" });
  const decision = decideInjection(canvas, "好那你继续");
  assert.equal(decision.inject, true);
  assert.equal(decision.reason, "continuation");
});

test("gate remembers that a session already received a pack", () => {
  const canvas = openCanvas(tempProject());
  const session = "session-1";
  assert.equal(alreadyInjected(canvas, session), false);
  markInjected(canvas, session, decideInjection(canvas, "继续"));
  assert.equal(alreadyInjected(canvas, session), true);
  assert.equal(injectionState(canvas, session).packs, 1);
});

test("session deltas carry new external context but never the session's own nodes", async () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Deployment port",
    content: "The web UI listens on PORT=4317; the reverse proxy uses 443.",
  });

  const session = "session-delta";
  const first = decideInjection(canvas, "What is the deployment port?");
  assert.equal(first.inject, true);
  const watermark = canvas.maxUpdatedAt();
  markInjected(canvas, session, first, first.pack!.nodeIds, {
    watermark,
    tokens: first.pack!.tokens,
  });
  const state = injectionState(canvas, session);
  assert.equal(state.packs, 1);
  assert.equal(state.watermark, watermark);
  assert.ok(state.injected_tokens > 0);

  // The session's own prompt/output arrives after the base pack.
  await new Promise((resolve) => setTimeout(resolve, 2));
  canvas.addNode({
    type: "intent",
    title: "继续端口",
    content: "session own prompt about the deployment port",
    meta: { session_id: session },
  });
  // A browser capture from another surface arrives after the base pack.
  await new Promise((resolve) => setTimeout(resolve, 2));
  canvas.addNode({
    type: "note",
    title: "Port change",
    content: "The deployment port moved to 4318 after the reverse proxy change.",
    origin: "chatgpt-web",
  });

  const delta = decideDelta(canvas, "What is the deployment port now?", {
    since: state.watermark,
    excludeSession: session,
    excludeIds: state.node_ids,
    remainingTokens: 1000,
  });
  assert.equal(delta.inject, true);
  assert.ok(delta.pack!.nodeIds.length > 0);
  assert.ok(delta.pack!.markdown.includes("4318"));
  assert.ok(!delta.pack!.markdown.includes("session own prompt"));
  for (const id of delta.pack!.nodeIds) {
    assert.notEqual(canvas.nodeById(id)?.meta.session_id, session);
  }

  const exhausted = decideDelta(canvas, "What is the deployment port now?", {
    since: state.watermark,
    excludeSession: session,
    remainingTokens: 1,
  });
  assert.equal(exhausted.inject, false);
  assert.equal(exhausted.reason, "delta exceeds the remaining session budget");

  // A fresh but unrelated node must not ride in on the recent-activity fallback.
  await new Promise((resolve) => setTimeout(resolve, 2));
  canvas.addNode({
    type: "note",
    title: "今日午餐",
    content: "今天的午餐是拉面。",
    origin: "manual",
  });
  const unrelated = decideDelta(canvas, "谁发明了电话？", {
    since: state.watermark,
    excludeSession: session,
    remainingTokens: 1000,
  });
  assert.equal(unrelated.inject, false);
  assert.equal(unrelated.reason, "no new external context");
});

test("pack cache reuses a result until the graph changes", () => {
  const canvas = openCanvas(tempProject());
  canvas.addNode({
    type: "note",
    title: "Deployment port",
    content: "The web UI listens on PORT=4317.",
  });

  const first = buildBundleCached(canvas, "deployment port", { budgetChars: 1000 });
  assert.equal(first.cache_hit, false);
  const second = buildBundleCached(canvas, "deployment port", { budgetChars: 1000 });
  assert.equal(second.cache_hit, true);
  assert.equal(second.markdown, first.markdown);
  assert.equal(cacheStats(canvas).entries, 1);

  canvas.addNode({
    type: "note",
    title: "Proxy",
    content: "The reverse proxy terminates TLS on 443.",
  });
  const third = buildBundleCached(canvas, "deployment port", { budgetChars: 1000 });
  assert.equal(third.cache_hit, false);
  assert.equal(cacheStats(canvas).entries, 1);

  assert.equal(clearCache(canvas), 1);
  assert.equal(cacheStats(canvas).entries, 0);
});

test("bundle paginates by rendered size and clamps page numbers", () => {
  const canvas = openCanvas(tempProject());
  for (let i = 1; i <= 5; i++) {
    canvas.addNode({
      type: "decision",
      title: `Deployment note ${i}`,
      content:
        `The deployment port and reverse proxy detail number ${i}. ` +
        "This line is long enough to take real space in a page.".repeat(2),
    });
  }

  const whole = buildBundle(canvas, "deployment port", { budgetChars: 20000 });
  assert.equal(whole.page, 1);
  assert.equal(whole.pages, 1);
  assert.ok(whole.nodeIds.length >= 4);

  const first = buildBundle(canvas, "deployment port", {
    budgetChars: 20000,
    pageSize: 400,
    page: 1,
  });
  const second = buildBundle(canvas, "deployment port", {
    budgetChars: 20000,
    pageSize: 400,
    page: 2,
  });
  assert.equal(first.page, 1);
  assert.ok(first.pages > 1);
  assert.ok(first.nodeIds.length > 0);
  assert.ok(second.nodeIds.length > 0);
  assert.ok(first.nodeIds.every((id) => !second.nodeIds.includes(id)));
  assert.ok(first.markdown.includes("Answer contract"));
  assert.ok(!second.markdown.includes("Answer contract"));
  for (const id of [...first.nodeIds, ...second.nodeIds]) {
    assert.ok(whole.nodeIds.includes(id));
  }

  const last = buildBundle(canvas, "deployment port", {
    budgetChars: 20000,
    pageSize: 400,
    page: 99,
  });
  assert.equal(last.page, last.pages);
});

test("each page is cached separately", () => {
  const canvas = openCanvas(tempProject());
  for (let i = 1; i <= 4; i++) {
    canvas.addNode({
      type: "decision",
      title: `Port note ${i}`,
      content: `The deployment port is 431${i}. `.repeat(4),
    });
  }
  const one = buildBundleCached(canvas, "deployment port", {
    budgetChars: 10000,
    pageSize: 300,
    page: 1,
  });
  const two = buildBundleCached(canvas, "deployment port", {
    budgetChars: 10000,
    pageSize: 300,
    page: 2,
  });
  assert.equal(one.cache_hit, false);
  assert.equal(two.cache_hit, false);
  assert.ok(one.pages > 1);
  assert.notEqual(two.markdown, one.markdown);
  assert.equal(cacheStats(canvas).entries, 2);
  const oneAgain = buildBundleCached(canvas, "deployment port", {
    budgetChars: 10000,
    pageSize: 300,
    page: 1,
  });
  assert.equal(oneAgain.cache_hit, true);
  assert.equal(oneAgain.markdown, one.markdown);
});

test("evidence helper matches stopword-filtered terms", () => {
  const ev = matchEvidence(
    "What is the deployment port?",
    "The deployment port is 4317.",
  );
  assert.ok(ev.coverage >= 0.5);
  assert.ok(ev.phrase >= 4);
});

test("project registry lists canvases across directories", () => {
  const home = tempDir("ccanvas-home-");
  process.env.CCANVAS_HOME = home;
  try {
    const root = tempProject();
    registerProject(root, "registered");
    const projects = listProjects();
    assert.equal(projects.length, 1);
    // canvas.json is the source of truth once the project exists.
    assert.equal(projects[0].name, "test");
    assert.equal(projects[0].exists, true);
    assert.equal(projects[0].nodes, 0);
  } finally {
    delete process.env.CCANVAS_HOME;
  }
});
