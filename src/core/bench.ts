import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildBundle } from "./bundle.js";
import { defaultTranscriptDir, transcriptFreshness } from "./ingest.js";
import type { Canvas } from "./store.js";

export interface BenchOptions {
  question: string;
  /** Retrieval query; defaults to the question. */
  query?: string;
  budgetChars?: number;
  maxTurns?: number;
  runs?: number;
  /** Tools the agent may use in both arms. */
  tools?: string;
  /** Model override, passed through to `claude`. */
  model?: string;
  /** Timeout per run, in seconds. */
  timeout?: number;
}

export interface BenchRun {
  arm: "with" | "without";
  run: number;
  ok: boolean;
  error?: string;
  tool_calls: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
  answer: string;
  session_id?: string;
  duration_ms: number;
}

export interface BenchResult {
  question: string;
  query: string;
  bundle_tokens: number;
  bundle_nodes: number;
  stale: boolean;
  runs: BenchRun[];
  summary: {
    with: ArmSummary;
    without: ArmSummary;
  };
}

export interface ArmSummary {
  runs: number;
  tool_calls: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

// Paired A/B with the real CLI: same question, once with the pack and once
// without, so the savings claim is reproducible instead of asserted.
export function runBench(canvas: Canvas, opts: BenchOptions): BenchResult {
  const runs = Math.max(1, opts.runs ?? 1);
  const query = opts.query ?? opts.question;
  const budget = opts.budgetChars ?? 8000;
  const fresh = transcriptFreshness(canvas);
  const bundle = buildBundle(canvas, query, {
    budgetChars: budget,
    stale: fresh.stale
      ? { changed_files: fresh.changed_files, last_run: fresh.last_run }
      : undefined,
  });
  const results: BenchRun[] = [];

  // Alternate order across repetitions so neither arm always runs first.
  for (let i = 0; i < runs; i++) {
    const order: Array<"with" | "without"> = i % 2 === 0 ? ["without", "with"] : ["with", "without"];
    for (const arm of order) {
      results.push(runOnce(canvas, arm, opts, bundle.markdown, i + 1));
    }
  }

  const summarize = (arm: "with" | "without"): ArmSummary => {
    const subset = results.filter((r) => r.arm === arm);
    return {
      runs: subset.length,
      tool_calls: subset.reduce((s, r) => s + r.tool_calls, 0),
      turns: subset.reduce((s, r) => s + r.turns, 0),
      input_tokens: subset.reduce(
        (s, r) => s + r.input_tokens + r.cache_read_tokens,
        0,
      ),
      output_tokens: subset.reduce((s, r) => s + r.output_tokens, 0),
      cost_usd: subset.reduce((s, r) => s + r.cost_usd, 0),
    };
  };

  return {
    question: opts.question,
    query,
    bundle_tokens: bundle.tokens,
    bundle_nodes: bundle.nodeIds.length,
    stale: fresh.stale,
    runs: results,
    summary: { with: summarize("with"), without: summarize("without") },
  };
}

function runOnce(
  canvas: Canvas,
  arm: "with" | "without",
  opts: BenchOptions,
  bundleMarkdown: string,
  run: number,
): BenchRun {
  const started = Date.now();
  const prompt =
    arm === "with"
      ? `${bundleMarkdown}\n\n---\n\n${opts.question}`
      : opts.question;
  const args = [
    "-p",
    "--output-format",
    "json",
    "--max-turns",
    String(opts.maxTurns ?? 6),
    "--allowedTools",
    opts.tools ?? "Read,Grep,Glob,LS",
  ];
  if (opts.model) args.push("--model", opts.model);

  // Prompt goes over stdin: a multi-KB markdown pack breaks command-line
  // quoting on Windows.
  const proc = spawnSync("claude", args, {
    cwd: canvas.root,
    input: prompt,
    encoding: "utf8",
    timeout: (opts.timeout ?? 600) * 1000,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, CCANVAS_BENCH: "1" },
    // Needed to resolve claude.cmd on Windows; the prompt travels on stdin,
    // so no user text is interpolated into the command line.
    shell: process.platform === "win32",
  });

  const base: BenchRun = {
    arm,
    run,
    ok: false,
    tool_calls: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    cost_usd: 0,
    answer: "",
    duration_ms: Date.now() - started,
  };

  if (proc.error) {
    return { ...base, error: proc.error.message };
  }
  const raw = (proc.stdout ?? "").trim();
  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Older CLIs may print plain text; keep it as the answer.
    return {
      ...base,
      ok: proc.status === 0 && !!raw,
      answer: raw.slice(0, 4000),
      error: proc.status === 0 ? undefined : (proc.stderr || "").slice(0, 500),
    };
  }

  const usage = parsed.usage ?? {};
  const sessionId = parsed.session_id;
  const transcript = sessionId
    ? path.join(defaultTranscriptDir(canvas), `${sessionId}.jsonl`)
    : null;
  const counted = transcript && fs.existsSync(transcript)
    ? countTranscript(transcript)
    : null;

  return {
    ...base,
    ok: !parsed.is_error && proc.status === 0,
    turns: Number(parsed.num_turns ?? counted?.turns ?? 0),
    tool_calls: counted?.tool_calls ?? 0,
    input_tokens: Number(usage.input_tokens ?? 0),
    output_tokens: Number(usage.output_tokens ?? 0),
    cache_read_tokens: Number(usage.cache_read_input_tokens ?? 0),
    cache_creation_tokens: Number(usage.cache_creation_input_tokens ?? 0),
    cost_usd: Number(parsed.total_cost_usd ?? 0),
    answer: String(parsed.result ?? ""),
    session_id: sessionId,
    error: parsed.is_error
      ? String(parsed.subtype ?? parsed.terminal_reason ?? parsed.result ?? "error")
      : undefined,
  };
}

// Streaming writes the same message id several times and puts tool_use blocks
// on different lines, so count unique tool ids and unique turns separately.
function countTranscript(file: string): { tool_calls: number; turns: number } {
  const seenTurns = new Set<string>();
  const seenTools = new Set<string>();
  let tool_calls = 0;
  let turns = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== "assistant") continue;
    const id = obj.message?.id;
    if (id && !seenTurns.has(id)) {
      seenTurns.add(id);
      turns++;
    }
    if (!Array.isArray(obj.message?.content)) continue;
    obj.message.content.forEach((block: any, index: number) => {
      if (block?.type !== "tool_use") return;
      const key = String(block.id ?? `${id}:${index}`);
      if (seenTools.has(key)) return;
      seenTools.add(key);
      tool_calls++;
    });
  }
  return { tool_calls, turns };
}

export function formatBench(result: BenchResult): string {
  const lines: string[] = [];
  lines.push(`bench: ${result.question}`);
  if (result.query !== result.question) lines.push(`query: ${result.query}`);
  const perArm = result.runs.filter((r) => r.arm === "with").length;
  lines.push(
    `pack:  ≈${result.bundle_tokens} tokens · ${result.bundle_nodes} nodes · ${perArm} run(s)/arm`,
  );
  if (result.stale) {
    lines.push("⚠ transcripts changed since the last ingest; run `ccanvas ingest` for a fair comparison.");
  }
  lines.push("");
  lines.push("arm      run  tools  turns  input      output   cost     time    result");
  for (const r of result.runs) {
    const input = r.input_tokens + r.cache_read_tokens;
    const verdict = r.ok ? "ok" : `FAIL ${r.error ?? ""}`;
    lines.push(
      `${r.arm.padEnd(8)} ${String(r.run).padStart(3)}  ${String(r.tool_calls).padStart(5)}  ` +
        `${String(r.turns).padStart(5)}  ${String(input).padStart(9)}  ` +
        `${String(r.output_tokens).padStart(7)}  $${r.cost_usd.toFixed(3).padStart(6)}  ` +
        `${String(Math.round(r.duration_ms / 1000)).padStart(5)}s  ${verdict}`,
    );
  }
  lines.push("");
  const w = result.summary.with;
  const wo = result.summary.without;
  const fmt = (s: ArmSummary) =>
    `tools ${s.tool_calls} · turns ${s.turns} · input ${s.input_tokens.toLocaleString("en-US")} · ` +
    `cost $${s.cost_usd.toFixed(3)}`;
  lines.push(`with pack:    ${fmt(w)}`);
  lines.push(`without pack: ${fmt(wo)}`);
  if (wo.tool_calls > 0 || w.tool_calls > 0) {
    const delta = wo.tool_calls - w.tool_calls;
    const pct = wo.tool_calls ? (delta / wo.tool_calls) * 100 : 0;
    lines.push(
      `tool calls:   ${delta >= 0 ? "-" : "+"}${Math.abs(delta)} (${Math.abs(pct).toFixed(0)}% ${delta >= 0 ? "fewer" : "more"} with pack)`,
    );
  }
  if (wo.cost_usd > 0) {
    const delta = wo.cost_usd - w.cost_usd;
    lines.push(
      `cost:         ${delta >= 0 ? "saved" : "spent"} $${Math.abs(delta).toFixed(3)} ` +
        `(${((Math.abs(delta) / wo.cost_usd) * 100).toFixed(0)}%)`,
    );
  }
  lines.push("");
  lines.push("注意：单次结果有噪声；加 --runs 3 取平均。答案只在历史里时包最划算，");
  lines.push("答案一个 grep 就能找到时包不会省。");
  return lines.join("\n");
}
