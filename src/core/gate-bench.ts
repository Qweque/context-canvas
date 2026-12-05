import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decideInjection, type TaskKind } from "./gate.js";
import { Canvas } from "./store.js";
import type { NodeType } from "./types.js";

// Deterministic gate check: a small labelled fixture of prompts run against a
// fixed graph. It measures task classification and inject/skip agreement, not
// answer quality. The labels are authored with the code, so this is a
// regression net, not an independent study.

interface Fixture {
  type: NodeType;
  title: string;
  content: string;
}

const NODES: Fixture[] = [
  {
    type: "decision",
    title: "SQLite driver",
    content:
      "We chose better-sqlite3 for the projection because synchronous reads keep hooks fast. We evaluated sql.js and lowdb and rejected them.",
  },
  {
    type: "decision",
    title: "Search without FTS5",
    content:
      "Search uses CJK bigrams as a SQL prefilter plus longest-common-substring scoring. FTS5 was rejected because it segments Chinese poorly. 不用 FTS5，因为中文分词效果差。",
  },
  {
    type: "decision",
    title: "Injection gate",
    content:
      "The gate skips code tasks, evaluates context tasks, and injects only on strong lexical evidence. The first pack is full; later prompts get small deltas of new external context. 注入闸门会跳过代码任务，只在上下文任务的命中足够强时注入。",
  },
  {
    type: "note",
    title: "Deployment port",
    content: "The web UI listens on PORT=4317 by default; the reverse proxy uses 443.",
  },
  {
    type: "note",
    title: "Login bug",
    content:
      "The login bug was fixed by refreshing the token before retrying the request. 登录 bug 已修好：重试前先刷新 token。",
  },
  {
    type: "intent",
    title: "下一步计划",
    content: "下一步：给闸门加标注集评估，然后做按任务选材。",
  },
  {
    type: "note",
    title: "Step status",
    content:
      "当前进度：标注集评估已完成，按任务选材正在进行。下一步：文档和发布检查；还剩这些没做。",
  },
  {
    type: "ai_output",
    title: "Architecture summary",
    content:
      "CLI and hooks write to an event log; SQLite is a rebuildable projection; bundles are budgeted Markdown. 架构设计总结：CLI 和 hooks 写入事件日志；SQLite 是可重建投影；bundle 是预算内的 Markdown。",
  },
  {
    type: "file",
    title: "src/server.ts",
    content: "HTTP server entry. Reads PORT=4317.",
  },
  {
    type: "file",
    title: "src/gate.ts",
    content: "Injection gate implementation.",
  },
];

interface GateCase {
  prompt: string;
  task: TaskKind;
  inject: boolean;
}

const CASES: GateCase[] = [
  // Code work: the repo and tools answer these more cheaply than a pack.
  { prompt: "Fix the login bug", task: "code", inject: false },
  { prompt: "Refactor src/gate.ts", task: "code", inject: false },
  { prompt: "运行测试并修一下报错", task: "code", inject: false },
  { prompt: "Write a JavaScript regex for email addresses", task: "code", inject: false },
  { prompt: "npm install 为什么失败？", task: "code", inject: false },
  { prompt: "把 server.ts 的端口改成 4318", task: "code", inject: false },
  { prompt: "debug the failing hook", task: "code", inject: false },
  { prompt: "Edit docs/why.md", task: "code", inject: false },
  // Code-shaped match without code keywords: only file nodes match.
  { prompt: "What about the server thing?", task: "code", inject: false },

  // Context work: decisions, rationale, status and back-references.
  { prompt: "Why did we choose better-sqlite3?", task: "context", inject: true },
  { prompt: "为什么不用 FTS5？", task: "context", inject: true },
  { prompt: "What is the deployment port?", task: "context", inject: true },
  { prompt: "上次说的部署端口是多少？", task: "context", inject: true },
  { prompt: "Is the login bug fixed yet?", task: "context", inject: true },
  { prompt: "上次那个 bug 修好了吗？", task: "context", inject: true },
  { prompt: "当前进度如何，下一步做什么？", task: "context", inject: true },
  { prompt: "Why was FTS5 rejected for search?", task: "context", inject: true },
  { prompt: "现在还剩什么没做？", task: "context", inject: true },
  { prompt: "总结一下架构设计", task: "context", inject: true },
  { prompt: "继续", task: "context", inject: true },
  { prompt: "好那你继续", task: "context", inject: true },

  // Nothing relevant in the graph: spending tokens would be wrong.
  { prompt: "Who painted the harbor at sunrise?", task: "context", inject: false },
  { prompt: "Explain the history of the Roman empire.", task: "context", inject: false },
  { prompt: "推荐一部科幻电影", task: "context", inject: false },
  { prompt: "What is the weather in Tokyo?", task: "context", inject: false },
  { prompt: "今天天气怎么样？", task: "context", inject: false },
  { prompt: "解释一下量子力学的基本原理", task: "context", inject: false },
  { prompt: "谁是秦始皇？", task: "context", inject: false },
  { prompt: "什么是注入？", task: "context", inject: false },
  { prompt: "这个端口怎么改？", task: "context", inject: false },
  { prompt: "帮我写个 README", task: "code", inject: false },
  { prompt: "设计一下数据库 schema", task: "code", inject: false },
];

export interface GateBenchFailure {
  prompt: string;
  expected_task: TaskKind;
  actual_task: TaskKind;
  expected_inject: boolean;
  actual_inject: boolean;
  reason: string;
  coverage: number;
  phrase: number;
  terms: number;
  best_score: number;
}

export interface GateBenchReport {
  cases: number;
  task_correct: number;
  task_accuracy: number;
  inject_correct: number;
  inject_accuracy: number;
  failures: GateBenchFailure[];
}

export function runGateBench(): GateBenchReport {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccanvas-gate-bench-"));
  const canvas = Canvas.init(root, "gate-bench");
  try {
    for (const node of NODES) {
      canvas.addNode({ type: node.type, title: node.title, content: node.content });
    }
  } catch (err) {
    canvas.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    throw err;
  }

  let taskCorrect = 0;
  let injectCorrect = 0;
  const failures: GateBenchFailure[] = [];

  try {
    for (const c of CASES) {
      const d = decideInjection(canvas, c.prompt);
      const taskOk = d.task === c.task;
      const injectOk = d.inject === c.inject;
      if (taskOk) taskCorrect++;
      if (injectOk) injectCorrect++;
      if (!taskOk || !injectOk) {
        failures.push({
          prompt: c.prompt,
          expected_task: c.task,
          actual_task: d.task,
          expected_inject: c.inject,
          actual_inject: d.inject,
          reason: d.reason,
          coverage: d.coverage,
          phrase: d.phrase,
          terms: d.terms,
          best_score: d.best_score,
        });
      }
    }
  } finally {
    canvas.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }

  const n = CASES.length;
  return {
    cases: n,
    task_correct: taskCorrect,
    task_accuracy: taskCorrect / n,
    inject_correct: injectCorrect,
    inject_accuracy: injectCorrect / n,
    failures,
  };
}

export function formatGateBench(report: GateBenchReport): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const lines = [
    `Gate check — ${report.cases} labelled prompts, fixed fixture, no model calls`,
    `task classification  ${report.task_correct}/${report.cases} (${pct(report.task_accuracy)})`,
    `inject / skip        ${report.inject_correct}/${report.cases} (${pct(report.inject_accuracy)})`,
  ];
  if (report.failures.length) {
    lines.push("", "mismatches:");
    for (const f of report.failures) {
      lines.push(
        `  ${f.prompt}\n` +
          `    expected ${f.expected_task}/${f.expected_inject ? "inject" : "skip"} · ` +
          `got ${f.actual_task}/${f.actual_inject ? "inject" : "skip"} · ${f.reason}\n` +
          `    coverage ${Math.round(f.coverage * 100)}% of ${f.terms} terms · ` +
          `phrase ${f.phrase} · best score ${f.best_score}`,
      );
    }
  }
  lines.push(
    "",
    "Authored fixture: a regression net for the classifier, not an independent study.",
  );
  return lines.join("\n");
}
