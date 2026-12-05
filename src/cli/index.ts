#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { autoLink } from "../core/autolink.js";
import { formatBench, runBench } from "../core/bench.js";
import { buildBundle } from "../core/bundle.js";
import {
  buildBundleCached,
  cacheEnabled,
  cacheStats,
  clearCache,
  pruneCache,
} from "../core/cache.js";
import { seedDemo } from "../core/demo.js";
import {
  decideDelta,
  decideInjection,
  formatGate,
  injectionState,
  logGate,
  markInjected,
  pruneSessions,
  sessionTokenBudget,
} from "../core/gate.js";
import { formatGateBench, runGateBench } from "../core/gate-bench.js";
import {
  defaultTranscriptDir,
  encodeProjectPath,
  ingestClaudeDir,
  ingestClaudeFile,
  resetIngestState,
  transcriptFreshness,
} from "../core/ingest.js";
import { formatOfflineBench, runOfflineBench } from "../core/offline-bench.js";
import { listProjects, registerProject, registryFile } from "../core/registry.js";
import { maybeRedact } from "../core/scrub.js";
import { shortId } from "../core/events.js";
import { buildResumePlan, openTarget } from "../core/resume.js";
import { Canvas } from "../core/store.js";
import { titleOf } from "../core/summarize.js";
import type { NodeType } from "../core/types.js";

// Hooks run from the project dir; CLAUDE_PROJECT_DIR makes that explicit.
const root = path.resolve(
  process.env.CCANVAS_ROOT ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
);
const args = process.argv.slice(2);
const command = args[0];
const rest = args.slice(1);

function flag(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}

function has(name: string): boolean {
  return rest.includes(`--${name}`);
}

function positional(): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      i++;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}

function open(): Canvas {
  try {
    return new Canvas(root);
  } catch (err) {
    console.error(String((err as Error).message));
    process.exit(1);
  }
}

function parseSince(value: string | undefined): number | undefined {
  if (!value) return undefined;
  // 24h / 7d / 30m, then bare hours, then ISO.
  const relative = value.match(/^(\d+(?:\.\d+)?)([mhd])$/i);
  if (relative) {
    const unit = relative[2].toLowerCase();
    const ms = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return Date.now() - Number(relative[1]) * ms;
  }
  if (/^\d+(\.\d+)?$/.test(value)) return Date.now() - Number(value) * 3_600_000;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function relativeTime(at: number): string {
  if (!at) return "never";
  const seconds = Math.max(0, (Date.now() - at) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

// Copy to the OS clipboard so a bundle can be pasted into any web AI.
function copyToClipboard(text: string): boolean {
  const cmd =
    process.platform === "win32"
      ? ["clip"]
      : process.platform === "darwin"
        ? ["pbcopy"]
        : ["xclip", "-selection", "clipboard"];
  try {
    const result = spawnSync(cmd[0], cmd.slice(1), { input: text });
    return result.status === 0;
  } catch {
    return false;
  }
}

switch (command) {
  case "init": {
    const canvas = Canvas.init(root, flag("name"));
    registerProject(canvas.root, canvas.projectName);
    console.log(`initialized ${canvas.projectName} (${canvas.projectId})`);
    console.log(`root: ${canvas.root}`);
    break;
  }

  case "ingest": {
    const canvas = open();
    const dir = flag("dir") ?? defaultTranscriptDir(canvas);
    if (has("full")) {
      // Force a re-parse of every transcript (e.g. after changing redaction).
      resetIngestState(canvas);
    }
    const started = Date.now();
    const stats = ingestClaudeDir(canvas, dir, { redact: !has("no-redact") });
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `sessions ${stats.sessions} · changed ${stats.changed} · nodes +${stats.nodes} · edges +${stats.edges} · skipped ${stats.skipped} · ${elapsed}s`,
    );
    if (has("link")) {
      const linked = autoLink(canvas, { threshold: 0.35 });
      console.log(`autolinked +${linked.edges} similar edges`);
    }
    console.log(
      `usage ${stats.usage_calls} calls · ${stats.usage_tool_calls} tool calls · ${fmt(stats.usage_tokens)} tokens captured`,
    );
    break;
  }

  case "bundle": {
    const canvas = open();
    const query = positional().join(" ");
    const budget = Number(flag("budget") ?? 8000);
    const since = parseSince(flag("since"));
    let freshness = transcriptFreshness(canvas);
    if (has("fresh") && freshness.exists) {
      // Incremental ingest first so the pack reflects the latest transcripts.
      const stats = ingestClaudeDir(canvas, freshness.dir);
      if (stats.changed) {
        console.error(`ingested ${stats.changed} changed file(s) · nodes +${stats.nodes}`);
      }
      freshness = transcriptFreshness(canvas);
    }
    const lang = flag("lang");
    const pageSize = flag("page-size") ? Number(flag("page-size")) : undefined;
    const page = flag("page") ? Number(flag("page")) : undefined;
    const options = {
      budgetChars: budget,
      since,
      pageSize,
      page,
      lang: lang === "zh" || lang === "en" ? (lang as "zh" | "en") : undefined,
      stale: freshness.stale
        ? { changed_files: freshness.changed_files, last_run: freshness.last_run }
        : undefined,
    };
    const result = has("no-cache")
      ? buildBundle(canvas, query, options)
      : buildBundleCached(canvas, query, options);
    if (!has("no-record")) {
      canvas.recordBundle({
        query,
        nodes: result.nodeIds.length,
        total_nodes: result.totalNodes,
        tokens: result.tokens,
        full_tokens: result.fullTokens,
      });
    }
    if (has("json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.markdown);
    }
    if (has("copy")) {
      console.log(
        copyToClipboard(result.markdown)
          ? "copied to clipboard"
          : "clipboard unavailable (install xclip on Linux)",
      );
    }
    break;
  }

  case "gate": {
    const canvas = open();
    const prompt = positional().join(" ").trim();
    if (!prompt) {
      console.error('usage: ccanvas gate "<prompt>" [--budget 2500] [--show] [--json]');
      process.exit(1);
    }
    const budget = flag("budget") ? Number(flag("budget")) : undefined;
    const decision = decideInjection(canvas, prompt, { budgetChars: budget });
    if (has("json")) {
      console.log(JSON.stringify(decision, null, 2));
    } else {
      console.log(formatGate(decision));
      if (has("show") && decision.pack) {
        console.log(`\n${decision.pack.markdown}`);
      }
    }
    break;
  }

  case "gate-eval": {
    const report = runGateBench();
    console.log(has("json") ? JSON.stringify(report, null, 2) : formatGateBench(report));
    // CI-friendly floor; authored fixture, so keep it loose enough to be useful.
    if (report.task_accuracy < 0.9 || report.inject_accuracy < 0.85) process.exit(1);
    break;
  }

  case "cache": {
    const canvas = open();
    if (has("clear")) {
      const removed = clearCache(canvas);
      console.log(`removed ${removed} cache entr${removed === 1 ? "y" : "ies"}`);
      break;
    }
    const stats = cacheStats(canvas);
    if (has("json")) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      const when = (at: number | null) =>
        at === null ? "—" : new Date(at).toISOString().slice(0, 16).replace("T", " ");
      console.log(
        `cache ${cacheEnabled() ? "enabled" : "disabled"} · ${stats.entries} entries · ` +
          `${(stats.bytes / 1024).toFixed(1)} KB · oldest ${when(stats.oldest)} · ` +
          `newest ${when(stats.newest)}`,
      );
      console.log("Packs are cached per query+budget and invalidated when the graph changes.");
    }
    break;
  }

  case "stats": {
    const canvas = open();
    const c = canvas.counts();
    const report = canvas.ledgerReport();
    const totals = canvas.usageTotals();

    console.log(`project: ${canvas.projectName}`);
    console.log(`graph:   ${c.nodes} nodes · ${c.edges} edges · ${c.events} events`);
    console.log("");

    if (totals.sessions === 0) {
      console.log("usage:   尚未采集 token 用量（运行 ccanvas ingest）");
    } else {
      console.log(`usage:   ${totals.calls} 次调用 · ${totals.sessions} 个会话 · ${totals.models} 个模型`);
      console.log(
        `  input ${fmt(totals.input_tokens)} · cache-read ${fmt(totals.cache_read_tokens)} · ` +
          `output ${fmt(totals.output_tokens)}`,
      );
      console.log(
        `  真实输入 ${fmt(totals.input_tokens + totals.cache_read_tokens)} · 输出 ${fmt(totals.output_tokens)}（来自 transcript）`,
      );
    }

    console.log("");
    if (!report.bundles) {
      console.log("bundles: 0（还没有生成过上下文包）");
      console.log("提示：先 ccanvas bundle \"<query>\"，之后 stats 会对比注入量与实际用量。");
    } else {
      console.log(`bundles: ${report.bundles} · 注入 ${fmt(report.injected)} tokens`);
      if (report.baseline !== null && report.baseline_sessions > 0) {
        console.log(
          `baseline: ${fmt(report.baseline)} input tokens（最近一次 bundle 之后，${report.baseline_sessions} 个会话的真实输入，含缓存读）`,
        );
        if (report.ratio !== null) {
          console.log(
            `ratio:    bundle 注入量 ≈ 这些输入的 ${(report.ratio * 100).toFixed(2)}%`,
          );
        }
        console.log(
          "注：这是“注入 vs 实际输入”的比例，不是“用/不用”的因果节省。因果对比需要同任务 A/B 跑两次。",
        );
      } else {
        console.log("baseline: 暂无（最近一次 bundle 之后还没有新的会话用量）");
      }

      const rate = canvas.toolRateReport();
      if (rate.withBundle && rate.withoutBundle) {
        console.log("");
        console.log("工具调用率（每次模型调用的工具数，越低越省探索）：");
        console.log(
          `  有 bundle: ${rate.withBundle.per_turn.toFixed(2)} /turn  ` +
            `(${rate.withBundle.sessions} 会话, ${rate.withBundle.tool_calls}/${rate.withBundle.turns})`,
        );
        console.log(
          `  无 bundle: ${rate.withoutBundle.per_turn.toFixed(2)} /turn  ` +
            `(${rate.withoutBundle.sessions} 会话, ${rate.withoutBundle.tool_calls}/${rate.withoutBundle.turns})`,
        );
      } else if (rate.withBundle || rate.withoutBundle) {
        console.log("");
        console.log(
          "工具调用率：目前只有 " +
            (rate.withBundle ? "带 bundle" : "不带 bundle") +
            " 的会话，另一边还没有样本，等积累了再对比。",
        );
      }
      console.log("recent:");
      for (const row of report.recent) {
        const date = new Date(row.created_at).toISOString().slice(0, 16).replace("T", " ");
        console.log(
          `  ${date}  ≈${row.tokens} tok  ${row.nodes}/${row.total_nodes} nodes  ${row.query || "(recent)"}`,
        );
      }
    }
    break;
  }

  case "usage": {
    const canvas = open();
    const limit = Number(flag("limit") ?? 20);
    const since = parseSince(flag("since"));
    const totals = canvas.usageTotals(since);
    const from = since ? new Date(since).toISOString().slice(0, 10) : "全部";
    console.log(
      `since ${from} · ${fmt(totals.input_tokens + totals.cache_read_tokens)} in · ` +
        `${fmt(totals.output_tokens)} out · ${totals.tool_calls} tools / ${totals.calls} calls`,
    );
    console.log("recent sessions:");
    for (const row of canvas.usageSessions(limit)) {
      const date = new Date(row.last_at).toISOString().slice(0, 16).replace("T", " ");
      console.log(
        `  ${date}  ${fmt(row.input_tokens).padStart(10)} in · ${fmt(row.output_tokens).padStart(8)} out · ` +
          `${String(row.tool_calls).padStart(4)} tools / ${String(row.calls).padStart(4)} calls  ` +
          `${row.origin}  ${row.session_id.slice(0, 8)}`,
      );
    }
    break;
  }

  case "autolink": {
    const canvas = open();
    const result = autoLink(canvas, {
      threshold: Number(flag("threshold") ?? 0.3),
      topK: Number(flag("topk") ?? 3),
      maxEdgesPerNode: Number(flag("max-per") ?? 8),
    });
    console.log(
      `considered ${result.considered} nodes · ${result.pairs} candidate pairs · +${result.edges} edges`,
    );
    break;
  }

  case "resume": {
    const canvas = open();
    const plan = buildResumePlan(canvas, Number(flag("limit") ?? 10));
    console.log(`project: ${plan.project}`);
    console.log(`task:    ${plan.task ? plan.task.title : "(none)"}`);
    console.log(`bundle:  ≈${plan.bundleTokens} tokens`);
    if (plan.files.length) console.log(`files:   ${plan.files.length}`);
    if (plan.urls.length) console.log(`urls:    ${plan.urls.length}`);
    if (plan.apps.length) console.log(`apps:    ${plan.apps.length}`);
    if (has("bundle")) console.log(`\n${plan.bundle}`);
    if (has("open")) {
      for (const target of [...plan.files, ...plan.urls, ...plan.apps]) openTarget(target);
      console.log("opened resources");
    }
    break;
  }

  case "resource": {
    const canvas = open();
    const [kind, ...valueParts] = positional();
    const value = valueParts.join(" ");
    const types: Record<string, NodeType> = { file: "file", url: "url", app: "app" };
    if (!kind || !value || !types[kind]) {
      console.error("usage: ccanvas resource <file|url|app> <value> [--title <name>]");
      process.exit(1);
    }
    const result = canvas.addNode({
      type: types[kind],
      title: flag("title") ?? value,
      content: "",
      origin: "manual",
      surface: kind === "url" ? "url" : kind === "app" ? "app" : "file",
      source_ref: value,
    });
    console.log(`${result.created ? "added" : "exists"} ${result.node.id}`);
    break;
  }

  case "ab": {
    const canvas = open();
    const withId = flag("with");
    const withoutId = flag("without");
    const rate = canvas.toolRateReport();

    const describe = (label: string, row: any) => {
      if (!row) return;
      const input = row.input_tokens + row.cache_read_tokens;
      const perCall = row.calls ? input / row.calls : 0;
      const perTool = row.tool_calls ? input / row.tool_calls : 0;
      console.log(`${label}: ${row.session_id.slice(0, 8)}`);
      console.log(`  calls ${fmt(row.calls)} · tools ${fmt(row.tool_calls)} · in ${fmt(input)} · out ${fmt(row.output_tokens)}`);
      console.log(`  平均输入/调用 ${fmt(Math.round(perCall))} · 平均输入/工具 ${fmt(Math.round(perTool))}`);
    };

    if (withId || withoutId) {
      describe("with bundle   ", canvas.usageSession(withId ?? ""));
      describe("without bundle", canvas.usageSession(withoutId ?? ""));
      break;
    }

    if (!rate.withBundle || !rate.withoutBundle) {
      console.log("样本不足：需要至少一个注入过包的会话和一个没注入的会话。");
      console.log("自动闸门命中、ccanvas hook --inject 或 MCP context_bundle 都会记录注入。");
      console.log("这是观察性对比；想排除题目差异，用 ccanvas bench 做同题配对。");
      break;
    }

    const delta = rate.withoutBundle.per_turn - rate.withBundle.per_turn;
    const pct = rate.withoutBundle.per_turn
      ? (delta / rate.withoutBundle.per_turn) * 100
      : 0;
    console.log("工具调用率（每次模型调用的工具数，越低越省探索）：");
    console.log(
      `  有 bundle: ${rate.withBundle.per_turn.toFixed(2)} /turn (${rate.withBundle.sessions} 会话)`,
    );
    console.log(
      `  无 bundle: ${rate.withoutBundle.per_turn.toFixed(2)} /turn (${rate.withoutBundle.sessions} 会话)`,
    );
    console.log(`  差值: ${delta.toFixed(2)} /turn (${pct.toFixed(1)}%)`);
    if (rate.withBundle.sessions + rate.withoutBundle.sessions < 10) {
      console.log("  样本较少，仅作参考；用 ccanvas bench 做同题配对更可靠。");
    }
    break;
  }

  case "bench": {
    if (has("offline")) {
      const report = runOfflineBench();
      console.log(has("json") ? JSON.stringify(report, null, 2) : formatOfflineBench(report));
      break;
    }
    const canvas = open();
    const question = positional().join(" ").trim();
    if (!question) {
      console.error(
        'usage: ccanvas bench "<question>" [--query <q>] [--budget 8000] [--runs 1] [--max-turns 6] [--model <id>] [--json]',
      );
      process.exit(1);
    }
    const result = runBench(canvas, {
      question,
      query: flag("query"),
      budgetChars: Number(flag("budget") ?? 8000),
      runs: Number(flag("runs") ?? 1),
      maxTurns: Number(flag("max-turns") ?? 6),
      model: flag("model"),
      tools: flag("tools"),
      timeout: Number(flag("timeout") ?? 600),
    });
    console.log(has("json") ? JSON.stringify(result, null, 2) : formatBench(result));
    break;
  }

  case "home": {
    const projects = listProjects();
    if (has("json")) {
      console.log(JSON.stringify(projects, null, 2));
      break;
    }
    if (!projects.length) {
      console.log("还没有注册项目。在任意项目里运行 `ccanvas init` 或 `ccanvas start`。");
      break;
    }
    console.log(`projects (${projects.length}) · registry: ${registryFile()}`);
    for (const p of projects) {
      const at = p.last_event_at ?? p.last_seen;
      const age = relativeTime(at);
      const state = p.exists ? `${p.nodes ?? "?"} nodes` : "missing";
      console.log(`  ${p.name.padEnd(24)} ${state.padEnd(12)} ${age.padEnd(10)} ${p.root}`);
    }
    break;
  }

  case "status": {
    const canvas = open();
    const c = canvas.counts();
    const fresh = transcriptFreshness(canvas);
    console.log(`project: ${canvas.projectName} (${canvas.projectId})`);
    console.log(`root:    ${canvas.root}`);
    console.log(`device:  ${canvas.device}`);
    console.log(`nodes:   ${c.nodes}`);
    console.log(`edges:   ${c.edges}`);
    console.log(`events:  ${c.events}`);
    console.log(
      `ingest:  ${
        !fresh.exists
          ? "无 transcript 目录"
          : fresh.stale
            ? `过时（${fresh.changed_files} 个文件有更新，运行 ccanvas ingest）`
            : "已同步"
      }`,
    );
    break;
  }

  case "doctor": {
    const row = (key: string, value: string) => console.log(`${key.padEnd(12)} ${value}`);
    row("node", process.version);
    row("platform", `${process.platform} ${process.arch}`);
    row("root", root);

    const canvasDir = path.join(root, ".canvas");
    if (!fs.existsSync(canvasDir)) {
      row("canvas", "missing — run `ccanvas init` (or `ccanvas start`)");
    } else {
      try {
        const canvas = new Canvas(root);
        const c = canvas.counts();
        row("canvas", `ok · ${fmt(c.nodes)} nodes · ${fmt(c.edges)} edges`);
        const fresh = transcriptFreshness(canvas);
        row(
          "transcripts",
          fresh.exists
            ? `${fresh.dir}${fresh.stale ? " (stale)" : " (fresh)"}`
            : `${fresh.dir} (missing)`,
        );
      } catch (err) {
        row("canvas", `FAIL — ${(err as Error).message}`);
      }
    }
    row("plugin", process.env.CLAUDE_PLUGIN_ROOT ? "running inside a plugin" : "not set");
    row("home", registryFile());
    break;
  }

  case "sync": {
    const canvas = open();
    const added = canvas.sync();
    console.log(`applied ${added} new event(s)`);
    break;
  }

  case "rebuild": {
    const dbPath = path.join(root, ".canvas", "canvas.db");
    if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
    const canvas = new Canvas(root);
    const c = canvas.counts();
    console.log(`rebuilt: ${c.nodes} nodes, ${c.edges} edges, ${c.events} events`);
    break;
  }

  case "note": {
    const canvas = open();
    const [title, ...body] = positional();
    if (!title) {
      console.error('usage: ccanvas note "<title>" [content]');
      process.exit(1);
    }
    const content = body.join(" ") || title;
    const result = canvas.addNode({
      type: "note",
      title: maybeRedact(title),
      content: maybeRedact(content),
      origin: "manual",
      surface: "cli",
    });
    console.log(`${result.created ? "added" : "exists"} ${result.node.id}`);
    break;
  }

  case "link": {
    const canvas = open();
    const [from, to] = positional();
    if (!from || !to) {
      console.error("usage: ccanvas link <from-id> <to-id> [--type answers] [--evidence ...]");
      process.exit(1);
    }
    const edge = canvas.addEdge(from, to, (flag("type") as any) ?? "references", {
      evidence: flag("evidence"),
      created_by: "manual",
    });
    console.log(`${edge.created ? "linked" : "exists"} ${edge.edge.id}`);
    break;
  }

  case "touch": {
    const canvas = open();
    const [id] = positional();
    if (!id) {
      console.error("usage: ccanvas touch <node-id>");
      process.exit(1);
    }
    canvas.touch(id);
    console.log(`touched ${id}`);
    break;
  }

  case "serve": {
    const { startHttpServer } = await import("../server/http.js");
    const port = Number(flag("port") ?? 4173);
    const url = await startHttpServer(root, port, { pair: has("pair") });
    if (has("open")) openTarget(url);
    break;
  }

  case "start": {
    // One command from clone to canvas: init, ingest, serve.
    const initialized = fs.existsSync(path.join(root, ".canvas", "canvas.json"));
    const canvas = initialized ? open() : Canvas.init(root, flag("name"));
    if (!initialized) console.log(`initialized ${canvas.projectName}`);
    registerProject(canvas.root, canvas.projectName);

    const dir = flag("dir") ?? defaultTranscriptDir(canvas);
    if (fs.existsSync(dir)) {
      console.log(`ingesting ${dir} ...`);
      const started = Date.now();
      const stats = ingestClaudeDir(canvas, dir, { redact: !has("no-redact") });
      if (stats.nodes || stats.usage_calls || stats.changed) {
        console.log(
          `ingested ${stats.changed}/${stats.sessions} changed sessions · nodes +${stats.nodes} · edges +${stats.edges} · ` +
            `${fmt(stats.usage_tokens)} tokens of usage · ${((Date.now() - started) / 1000).toFixed(1)}s`,
        );
      }
    } else {
      console.log(`no transcripts at ${dir} — starting with an empty graph`);
      console.log('tip: `ccanvas note "<title>" <content>` or the MCP tools add context');
    }

    const c = canvas.counts();
    console.log(`graph: ${c.nodes} nodes · ${c.edges} edges`);
    if (!c.nodes) {
      console.log('graph is empty — run `ccanvas demo --serve` to see a sample project');
    } else if (c.nodes <= 1500) {
      const linked = autoLink(canvas, { threshold: 0.35 });
      if (linked.edges) console.log(`autolinked +${linked.edges} similar edges`);
    }

    const { startHttpServer } = await import("../server/http.js");
    const port = Number(flag("port") ?? 4173);
    const url = await startHttpServer(root, port, { pair: has("pair") });
    if (!has("no-open")) openTarget(url);
    console.log('bundle: ccanvas bundle "<what you are working on>"');
    break;
  }

  case "demo": {
    const dir = path.resolve(flag("dir") ?? path.join(os.tmpdir(), "ccanvas-demo"));
    const canvas = Canvas.init(dir, "demo");
    const seeded = seedDemo(canvas);
    console.log(`demo project: ${dir}`);
    console.log(`seeded ${seeded.nodes} nodes · ${seeded.edges} edges`);
    const result = buildBundle(canvas, "给 CLI 加 --json 输出", { budgetChars: 3000 });
    console.log("");
    console.log(result.markdown);
    if (has("serve")) {
      const { startHttpServer } = await import("../server/http.js");
      const url = await startHttpServer(dir, Number(flag("port") ?? 4173));
      if (!has("no-open")) openTarget(url);
      console.log(`canvas: ${url}`);
    } else {
      console.log(`next: ccanvas demo --serve   (opens the canvas UI for ${dir})`);
    }
    break;
  }

  case "hook": {
    // stdin: Claude Code hook payload. Handles SessionStart, Stop and
    // UserPromptSubmit so the graph updates without any manual ingest.
    const raw = fs.readFileSync(0, "utf8");
    let payload: any = {};
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0);
    }
    const event = payload.hook_event_name;
    if (
      !["SessionStart", "Stop", "SessionEnd", "PreCompact", "UserPromptSubmit"].includes(
        event,
      )
    ) {
      process.exit(0);
    }

    let canvas: Canvas;
    try {
      canvas = new Canvas(root);
    } catch {
      // Plugin mode: create the canvas on first session instead of failing.
      if (!has("auto-init") || process.env.CCANVAS_AUTO_INIT === "0") process.exit(0);
      canvas = Canvas.init(root);
      registerProject(canvas.root, canvas.projectName);
    }
    const session = payload.session_id ?? "unknown";
    const redact = !has("no-redact");

    if (event === "Stop" || event === "SessionEnd" || event === "PreCompact") {
      const transcript =
        typeof payload.transcript_path === "string" ? payload.transcript_path : null;
      if (transcript && fs.existsSync(transcript)) {
        ingestClaudeFile(canvas, transcript, { redact });
      } else {
        const dir = defaultTranscriptDir(canvas);
        if (fs.existsSync(dir)) ingestClaudeDir(canvas, dir, { redact });
      }
      process.exit(0);
    }

    if (event === "SessionStart") {
      const transcript =
        typeof payload.transcript_path === "string" ? payload.transcript_path : null;
      if (transcript && fs.existsSync(transcript)) {
        ingestClaudeFile(canvas, transcript, { redact });
      }
      const dir = defaultTranscriptDir(canvas);
      if (fs.existsSync(dir)) ingestClaudeDir(canvas, dir, { redact });
      pruneSessions(canvas, 7 * 24 * 3600_000);
      pruneCache(canvas);
      // Default is auto: wait for the first real prompt, when the gate can
      // judge relevance. --inject (or CCANVAS_INJECT=1) keeps the old
      // unconditional warm-start pack.
      if (has("inject") && process.env.CCANVAS_INJECT !== "0") {
        const plan = buildResumePlan(canvas, 8);
        if (plan.recent.length && plan.bundleNodes > 0) {
          canvas.recordBundle({
            query: "resume",
            nodes: plan.recent.length,
            total_nodes: canvas.counts().nodes,
            tokens: plan.bundleTokens,
            full_tokens: 0,
            session_id: session,
          });
          console.log(plan.bundle);
        }
      }
      process.exit(0);
    }

    // UserPromptSubmit: decide before recording the prompt, so the gate does
    // not match the prompt node against itself.
    const rawPrompt = String(payload.prompt ?? "").trim();
    if (!rawPrompt) process.exit(0);
    const prompt = maybeRedact(rawPrompt);
    const injectOff =
      process.env.CCANVAS_INJECT === "0" ||
      process.env.CCANVAS_INJECT_PROMPT === "0";
    const forceInject =
      has("inject") || process.env.CCANVAS_INJECT_PROMPT === "1";

    if (!injectOff) {
      // Watermark before this prompt is recorded: the prompt itself (and the
      // answer that follows) belong to this session and must never come back
      // as a delta.
      const watermark = canvas.maxUpdatedAt();
      if (forceInject) {
        const result = buildBundle(canvas, prompt, { budgetChars: 6000 });
        if (result.nodeIds.length) {
          canvas.recordBundle({
            query: prompt,
            nodes: result.nodeIds.length,
            total_nodes: result.totalNodes,
            tokens: result.tokens,
            full_tokens: result.fullTokens,
            session_id: session,
          });
          markInjected(
            canvas,
            session,
            {
              reason: "forced",
              coverage: 0,
              pack_tokens: result.tokens,
            },
            result.nodeIds,
            { watermark, tokens: result.tokens },
          );
          console.log(result.markdown);
        }
      } else {
        const state = injectionState(canvas, session);
        if (state.packs === 0) {
          // First useful pack is the full context; later prompts get deltas.
          const decision = decideInjection(canvas, prompt);
          logGate(canvas, session, rawPrompt, decision);
          if (decision.inject && decision.pack) {
            canvas.recordBundle({
              query: prompt,
              nodes: decision.pack.nodeIds.length,
              total_nodes: decision.pack.totalNodes,
              tokens: decision.pack.tokens,
              full_tokens: decision.pack.fullTokens,
              session_id: session,
            });
            markInjected(canvas, session, decision, decision.pack.nodeIds, {
              watermark,
              tokens: decision.pack.tokens,
            });
            console.log(decision.pack.markdown);
          }
        } else {
          // Incremental only: new external nodes since the base pack, never
          // the session's own prompts/outputs, capped by the session budget.
          const remaining = sessionTokenBudget() - state.injected_tokens;
          const decision = decideDelta(canvas, prompt, {
            since: state.watermark,
            excludeSession: session,
            excludeIds: state.node_ids,
            remainingTokens: remaining,
          });
          logGate(canvas, session, rawPrompt, decision);
          if (decision.inject && decision.pack) {
            canvas.recordBundle({
              query: prompt,
              nodes: decision.pack.nodeIds.length,
              total_nodes: decision.pack.totalNodes,
              tokens: decision.pack.tokens,
              full_tokens: decision.pack.fullTokens,
              session_id: session,
            });
            markInjected(canvas, session, decision, decision.pack.nodeIds, {
              watermark,
              tokens: decision.pack.tokens,
              delta: true,
            });
            console.log(decision.pack.markdown);
          }
        }
      }
    }

    canvas.addNode({
      id: shortId(`hook:${session}:${prompt}`),
      type: "intent",
      title: titleOf(prompt),
      content: prompt,
      origin: "claude-code",
      surface: "cli",
      source_ref: `claude-code-hook:${session}`,
      meta: { session_id: session, via: "hook" },
    });
    process.exit(0);
    break;
  }

  case "mcp": {
    const { startMcpServer } = await import("../mcp/server.js");
    await startMcpServer(root);
    break;
  }

  default:
    console.log(`context-canvas

usage:
  ccanvas start [--port 4173] [--pair] [--no-open]   init + ingest + serve
  ccanvas demo [--serve]            seed a demo project and print a bundle
  ccanvas init [--name <name>]      create .canvas/ in the current project
  ccanvas ingest [--dir <path>] [--link] [--full] [--no-redact]
  ccanvas bundle [query] [--budget 8000] [--since 24h|ISO] [--fresh] [--no-cache]
                 [--page N] [--page-size 3000] [--lang zh|en] [--json] [--copy]
  ccanvas bench "<question>" [--query <q>] [--runs 1] [--max-turns 6] [--model <id>]
  ccanvas bench --offline           deterministic retrieval check, no model calls
  ccanvas gate "<prompt>" [--budget 2500] [--show] [--json]  decide whether a pack pays off
  ccanvas gate-eval [--json]        labelled gate check, no model calls
  ccanvas cache [--clear] [--json]  pack cache size and entries
  ccanvas stats                     token ledger: real usage vs injected
  ccanvas usage [--limit 20] [--since 7d]    real token usage per session
  ccanvas ab [--with <id>] [--without <id>]  tool-call rate: with vs without a bundle
  ccanvas home [--json]             list registered projects
  ccanvas autolink [--threshold 0.3] [--topk 3] [--max-per 8]
  ccanvas resume [--limit 10] [--bundle] [--open]
  ccanvas resource <file|url|app> <value> [--title <name>]
  ccanvas serve [--port 4173] [--pair] [--open]   local canvas UI + HTTP API
  ccanvas status                    counts, project info and ingest freshness
  ccanvas doctor                    check node, canvas, transcripts and ingest state
  ccanvas sync                      apply events synced from other devices
  ccanvas rebuild                   rebuild sqlite projection from the event log
  ccanvas note "<title>" [content]
  ccanvas link <from> <to> [--type <edge-type>] [--evidence <text>]
  ccanvas touch <node-id>
  ccanvas hook [--inject] [--auto-init]   Claude Code hook entry (reads stdin)
  ccanvas mcp                       start the MCP server (stdio)

env:
  CCANVAS_ROOT                      override project root (default: cwd)
  CLAUDE_PROJECT_DIR                used when CCANVAS_ROOT is unset (hooks)
  CCANVAS_NO_REDACT=1               disable secret scrubbing
  CCANVAS_LANG=zh|en                pack language (default: infer from query)
  CCANVAS_AUTO_INIT=0               never create .canvas/ from a hook
  CCANVAS_INJECT=1|0                force or disable the session-start pack
  CCANVAS_INJECT_PROMPT=1|0         force or disable per-prompt injection
  CCANVAS_GATE_LOG=1                append gate decisions to .canvas/gate-log.jsonl
  CCANVAS_CACHE=0                   disable the precomputed pack cache
  CCANVAS_CACHE_TTL_HOURS=24        cache lifetime; graph changes invalidate early
  CCANVAS_SESSION_TOKEN_BUDGET=3000 tokens a session may inject, first pack included
  CCANVAS_HOME                      registry directory (default: ~/.ccanvas)`);
    process.exit(command ? 1 : 0);
}
