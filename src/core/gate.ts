import fs from "node:fs";
import path from "node:path";
import { tokenize } from "./autolink.js";
import { buildBundle, type BundleResult } from "./bundle.js";
import { buildBundleCached } from "./cache.js";
import { sha } from "./events.js";
import type { Canvas } from "./store.js";
import type { NodeType } from "./types.js";

// Decide whether injecting a pack is likely to pay for itself. The gate runs
// before the prompt is added to the graph, and errs toward not injecting: a
// skipped pack costs nothing, while a wrong pack spends tokens and attention.

export type TaskKind = "code" | "context";
export type TaskSubtype = "code" | "resume" | "status" | "decision" | "general";

export interface GateDecision {
  inject: boolean;
  reason: string;
  task: TaskKind;
  subtype: TaskSubtype;
  code_score: number;
  context_score: number;
  coverage: number;
  phrase: number;
  terms: number;
  best_score: number;
  pack_tokens: number | null;
  pack_nodes: number;
  budget_chars: number;
}

export interface GateResult extends GateDecision {
  pack?: BundleResult;
}

// Back-references are the clearest signal that this session continues prior work.
const CONTINUATION =
  /(继续|接着|上次|刚才|之前|那个|恢复|还记得|做到哪|我们刚才|上次说到|\b(where were we|continue|pick up|last time|as before|we decided|resume where)\b)/i;

const DEFAULT_BUDGET = 2500;
const MAX_AUTO_TOKENS = 2000;

// A pack holds decisions, notes and AI output, not the code itself. Code work
// is cheaper with the repo and tools, so the gate skips it by default.
const CODE_VERB =
  /\b(fix|implement|refactor|debug|compile|patch|edit|rename|migrate|write|add|remove|run|test|build|lint|deploy|install)\b/i;
const CODE_NOUN =
  /\b(code|function|class|method|file|bug|error|exception|stack ?trace|component|module|package|import|export|api|endpoint|query|sql|regex|schema|database|migration|typescript|javascript|python|rust|go|java|react|css|html)\b/i;
const CODE_CN_VERB =
  /(修复|实现|重构|调试|编译|运行|测试|重命名|写个|写一个|实现一下)/;
// Generic edit verbs also apply to prose and plans ("改一下计划"), so they are
// weak evidence unless a code noun or path is present.
const CODE_CN_EDIT =
  /(修一下|修(?![好了吗])|改成|改一下|加上|删掉)/;
// "设计" alone is a decision word; only a design verb plus a code noun is work.
const CODE_CN_WORK =
  /(设计|写|建|改|加|删).{0,10}(数据库|schema|表结构|数据表|接口|函数|组件|模块|脚本|代码)/;
const CODE_CN_NOUN =
  /(报错|错误|异常|函数|方法|组件|模块|接口|代码|脚本|依赖|正则|数据库|查询)/;
const CODE_FENCE = /(```|`[^`]+`)/;
const CODE_PATH =
  /(\bsrc\/|(?:^|\s)[\w.@-]+\/[\w./@-]+|[A-Za-z]:\\[\w.\\-]+|\/[\w.-]+\/)/;
const CODE_COMMAND = /(^|\s)(npm|pnpm|yarn|git|docker|kubectl|pytest|node|python|pip)\s/i;
// A bare "sql.js" can be a library name, so an extension is weaker evidence
// than a path or a shell command.
const CODE_EXT =
  /\b[\w./@+-]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|css|html|json|sql|yaml|yml|toml|sh|ps1|md|mdx|txt)\b/i;
const CONTEXT_DECISION =
  /(为什么|为何|怎么想|决定|决策|方案|架构|设计|思路|取舍|权衡|总结|回顾|背景|需求|目标|讨论|解释一下|\b(why|decide|decision|design|remember|background|goals?|discuss|reason|rationale|choose|chose|compare)\b|\btrade-?offs?\b|\bapproach\b|\brequirements?\b|\bsummar(?:y|ies|ize|ise|ized|ised|izing|ising)\b|\bshould we\b|\bwhich one\b|\binstead of\b)/i;
// Plans and status want recent intents/decisions, not the oldest rationale.
const CONTEXT_PLAN =
  /(计划|进度|下一步|待办|没做|未完成|剩下|进展|状态|\b(status|progress|plan|plans|planning|next steps?|what next|next up|remaining|todo|todos|where are we|how far)\b)/i;
// Asking whether work is done is a history question, not a request to do the
// work: "is the login bug fixed yet?" is answered by the graph.
const CONTEXT_STATUS =
  /(修好了吗|解决了吗|改好了吗|完成了吗|做好了吗|有没有修|怎么样了|\b(fixed|done|resolved)\s+yet\b|\bis (it|that|this) (fixed|done|resolved)\b|\bdid (it|that|the fix) work\b)/i;
// Continuation alone is weak: "继续" is a resume, "继续改这个函数" is code work.
const CONTEXT_CONTINUE =
  /(继续|接着|上次|之前|刚才|还记得|做到哪|\b(continue|resume|pick up|last time|as before)\b|\bresume where\b|\bwhere were we\b)/i;

// A filename can contain a context word ("why.md", "design.ts"). Remove paths
// before looking for decision/rationale language, or the file itself decides
// the task.
function withoutCodeShapes(prompt: string): string {
  return prompt
    .replace(/`[^`]+`/g, " ")
    .replace(
      /\b[\w./@+-]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|css|html|json|sql|yaml|yml|toml|sh|ps1|md|mdx|txt)\b/gi,
      " ",
    )
    .replace(/\b[a-z]+:\/\/\S+/gi, " ");
}

export function classifyPrompt(prompt: string): {
  task: TaskKind;
  subtype: TaskSubtype;
  code: number;
  context: number;
} {
  return classifyTask(prompt);
}

function classifyTask(prompt: string): {
  task: TaskKind;
  subtype: TaskSubtype;
  code: number;
  context: number;
} {
  const words = withoutCodeShapes(prompt);
  const codeVerb =
    CODE_VERB.test(prompt) || CODE_CN_VERB.test(prompt) || CODE_CN_WORK.test(prompt);
  const codeEdit = CODE_CN_EDIT.test(prompt);
  const codeNoun = CODE_NOUN.test(prompt) || CODE_CN_NOUN.test(prompt);
  const codePath = CODE_PATH.test(prompt);
  const codeCommand = CODE_COMMAND.test(prompt);
  const codeFence = CODE_FENCE.test(prompt);
  const codeExt = CODE_EXT.test(prompt);
  const strongCode = codeVerb || codePath || codeCommand || codeFence;
  // A bare code noun or library name is weak evidence ("why choose sql.js?").
  const code =
    ((CODE_VERB.test(prompt) && CODE_NOUN.test(prompt)) ||
    (CODE_CN_VERB.test(prompt) && CODE_CN_NOUN.test(prompt))
      ? 3
      : 0) +
    (codePath || codeCommand || codeFence ? 2 : 0) +
    (codeExt ? 1 : 0) +
    (codeNoun ? 1 : 0) +
    (codeVerb || codeEdit ? 1 : 0);
  const decision = CONTEXT_DECISION.test(words);
  const status = CONTEXT_STATUS.test(words) || CONTEXT_PLAN.test(words);
  const cont = CONTEXT_CONTINUE.test(words);
  const context =
    (decision ? 2 : 0) + (status ? 3 : 0) + (cont ? 1 : 0);
  // Work signals beat context; a bare noun only beats context when it stands
  // alone. "Why choose sql.js?" is a decision, "edit sql.js" is work.
  const task: TaskKind =
    code > 0 && (strongCode || context === 0 || code > context)
      ? "code"
      : "context";
  const subtype: TaskSubtype =
    task === "code"
      ? "code"
      : decision
        ? "decision"
        : status
          ? "status"
          : cont
            ? "resume"
            : "general";
  return { task, subtype, code, context };
}

export function decideInjection(
  canvas: Canvas,
  prompt: string,
  opts: { budgetChars?: number } = {},
): GateResult {
  const budget = opts.budgetChars ?? DEFAULT_BUDGET;
  const q = prompt.trim();
  const kind = classifyTask(q);
  const base: GateDecision = {
    inject: false,
    reason: "",
    task: kind.task,
    subtype: kind.subtype,
    code_score: kind.code,
    context_score: kind.context,
    coverage: 0,
    phrase: 0,
    terms: 0,
    best_score: 0,
    pack_tokens: null,
    pack_nodes: 0,
    budget_chars: budget,
  };

  if (!q) return { ...base, reason: "empty prompt" };

  // Code operations: the answer lives in the working tree, not in history.
  // Building a pack here would spend tokens without replacing exploration.
  if (kind.task === "code") {
    return { ...base, reason: "code task; repo and tools are cheaper" };
  }

  const terms = tokenize(q);
  // Pure continuation ("继续", "pick up where we left off") has nothing to
  // search for: recent activity is exactly the right pack. A continuation with
  // a concrete question ("last time, what was the gate threshold?") must still
  // match the graph, or we would inject an irrelevant pack.
  if (
    CONTINUATION.test(q) &&
    (terms.size < 3 || q.length <= 12) &&
    canvas.recentNodes(1).length
  ) {
    const pack = buildBundle(canvas, "", { budgetChars: budget });
    return {
      ...base,
      inject: pack.nodeIds.length > 0,
      reason: pack.nodeIds.length ? "continuation" : "nothing to resume",
      pack_tokens: pack.tokens,
      pack_nodes: pack.nodeIds.length,
      pack,
    };
  }

  if (terms.size < 2) return { ...base, reason: "prompt has no content terms" };

  const scored = canvas.searchScored(q, 6);
  if (!scored.length) {
    return { ...base, terms: terms.size, reason: "no node matched the prompt" };
  }

  const haystack = scored
    .slice(0, 4)
    .map((e) => `${e.node.title}\n${e.node.content}`)
    .join("\n");
  const nodeTokens = tokenize(haystack);
  let shared = 0;
  for (const term of terms) if (nodeTokens.has(term)) shared++;
  const coverage = shared / terms.size;
  const phrase = longestShared(q, haystack);
  const bestScore = Math.round(scored[0].score);
  const cjk = /[一-鿿]/.test(q);

  // Graph evidence: a prompt whose matches are only file nodes is code work
  // even when the wording has no code keywords ("the server thing"). A pack of
  // paths replaces nothing the repo does not already answer.
  const top = scored.slice(0, 4);
  const fileHits = top.filter((e) => e.node.type === "file").length;
  if (fileHits > 0 && fileHits === top.length) {
    return {
      ...base,
      task: "code",
      subtype: "code",
      coverage: Number(coverage.toFixed(2)),
      phrase,
      terms: terms.size,
      best_score: bestScore,
      reason: "matches files, not decisions; repo is cheaper",
    };
  }

  // Cheap pre-check: skip building a pack when no threshold could pass. The
  // pack is the expensive part (search, expansion, render); weak prompts should
  // not pay for it.
  const plausible =
    phrase >= 10 ||
    (coverage >= 0.5 && (phrase >= 4 || (cjk && phrase >= 2))) ||
    coverage >= 0.6 ||
    (cjk && coverage >= 0.4 && phrase >= 2) ||
    (coverage >= 0.35 && phrase >= 8);
  if (!plausible) {
    return {
      ...base,
      coverage: Number(coverage.toFixed(2)),
      phrase,
      terms: terms.size,
      best_score: bestScore,
      reason: "weak match; not injecting",
    };
  }

  // Shape the pack by task: rationale questions need decisions and notes;
  // status questions need recent intents and decisions, in shorter form.
  const preferTypes: NodeType[] | undefined =
    kind.subtype === "status"
      ? ["intent", "decision", "note"]
      : kind.subtype === "decision"
        ? ["decision", "note"]
        : undefined;
  // Status answers are broad; keep the default pack near the usual size unless
  // the caller explicitly asked for a larger budget.
  const packBudget =
    kind.subtype === "status" && budget === DEFAULT_BUDGET ? 2000 : budget;
  const pack = buildBundleCached(canvas, q, {
    budgetChars: packBudget,
    preferTypes,
    recentSeeds: kind.subtype === "status" ? 1 : 0,
    perNodeChars: kind.subtype === "status" ? 450 : undefined,
  });
  const packNodes = pack.nodeIds.length;
  const packTokens = pack.tokens;

  let inject = false;
  let reason = "";
  if (packNodes === 0) {
    reason = "pack is empty";
  } else if (packTokens > MAX_AUTO_TOKENS && coverage < 0.85) {
    reason = "pack too large for the evidence";
  } else if (phrase >= 10) {
    // A long verbatim span is specific even when the question adds new words.
    inject = true;
    reason = "specific phrase match";
  } else if (coverage >= 0.5 && (phrase >= 4 || (cjk && phrase >= 2))) {
    inject = true;
    reason = "strong match with recent context";
  } else if (coverage >= 0.6) {
    inject = true;
    reason = "broad term coverage";
  } else if (cjk && coverage >= 0.4 && phrase >= 2) {
    // Two shared content characters is a word in Chinese; four is an English
    // word heuristic. Pair it with 40% term coverage so it is not a bare hit.
    inject = true;
    reason = "CJK term overlap";
  } else if (coverage >= 0.35 && phrase >= 8) {
    inject = true;
    reason = "specific overlap, broader question";
  } else {
    reason = "weak match; not injecting";
  }

  return {
    inject,
    reason,
    task: kind.task,
    subtype: kind.subtype,
    code_score: kind.code,
    context_score: kind.context,
    coverage: Number(coverage.toFixed(2)),
    phrase,
    terms: terms.size,
    best_score: bestScore,
    pack_tokens: packTokens,
    pack_nodes: packNodes,
    budget_chars: packBudget,
    pack: inject ? pack : undefined,
  };
}

const DEFAULT_SESSION_TOKEN_BUDGET = 3000;

/** Total tokens a session may spend on injected packs (first pack included). */
export function sessionTokenBudget(): number {
  const n = Number(process.env.CCANVAS_SESSION_TOKEN_BUDGET ?? DEFAULT_SESSION_TOKEN_BUDGET);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SESSION_TOKEN_BUDGET;
}

/** Coverage and phrase evidence for a prompt against arbitrary text. */
export function matchEvidence(
  prompt: string,
  text: string,
): { coverage: number; phrase: number; terms: number } {
  const terms = tokenize(prompt);
  if (!terms.size) return { coverage: 0, phrase: 0, terms: 0 };
  const nodeTokens = tokenize(text);
  let shared = 0;
  for (const term of terms) if (nodeTokens.has(term)) shared++;
  return {
    coverage: Number((shared / terms.size).toFixed(2)),
    phrase: longestShared(prompt, text),
    terms: terms.size,
  };
}

// A live session already has the first pack. Later prompts get only nodes that
// arrived after that pack from *outside* the session, and only when they are
// relevant and fit the remaining token budget. Re-injecting the model's own
// prompts and outputs would spend back the tokens the first pack saved.
export function decideDelta(
  canvas: Canvas,
  prompt: string,
  opts: {
    since: number;
    excludeSession: string;
    excludeIds?: string[];
    budgetChars?: number;
    remainingTokens: number;
  },
): GateResult {
  const budget = opts.budgetChars ?? 700;
  const q = prompt.trim();
  const kind = classifyPrompt(q);
  const base: GateDecision = {
    inject: false,
    reason: "",
    task: kind.task,
    subtype: kind.subtype,
    code_score: kind.code,
    context_score: kind.context,
    coverage: 0,
    phrase: 0,
    terms: 0,
    best_score: 0,
    pack_tokens: null,
    pack_nodes: 0,
    budget_chars: budget,
  };

  if (!q) return { ...base, reason: "empty prompt" };
  if (!opts.since) return { ...base, reason: "no session watermark; no delta" };
  if (kind.task === "code") {
    return { ...base, reason: "code task; repo and tools are cheaper" };
  }
  if (opts.remainingTokens <= 0) {
    return { ...base, reason: "session token budget exhausted" };
  }

  const pack = buildBundle(canvas, q, {
    since: opts.since,
    excludeSession: opts.excludeSession,
    excludeIds: opts.excludeIds,
    excludeTypes: ["file"],
    recentFallback: false,
    compact: true,
    budgetChars: budget,
    perNodeChars: 320,
  });
  if (!pack.nodeIds.length) {
    return { ...base, reason: "no new external context" };
  }

  const text = pack.nodeIds
    .map((id) => canvas.nodeById(id))
    .filter((n): n is NonNullable<typeof n> => Boolean(n))
    .map((n) => `${n.title}\n${n.content}`)
    .join("\n");
  const ev = matchEvidence(q, text);
  const cjk = /[一-鿿]/.test(q);
  const strong =
    ev.phrase >= 8 ||
    ev.coverage >= 0.6 ||
    (cjk && ev.coverage >= 0.4 && ev.phrase >= 2);
  const best = canvas.searchScored(q, 1, {
    since: opts.since,
    excludeSession: opts.excludeSession,
  })[0];

  let reason = "weak match; not injecting";
  let inject = false;
  if (strong && pack.tokens > opts.remainingTokens) {
    reason = "delta exceeds the remaining session budget";
  } else if (strong) {
    inject = true;
    reason = "new external context matches";
  }

  return {
    ...base,
    inject,
    reason,
    coverage: ev.coverage,
    phrase: ev.phrase,
    terms: ev.terms,
    best_score: Math.round(best?.score ?? 0),
    pack_tokens: pack.tokens,
    pack_nodes: pack.nodeIds.length,
    pack: inject ? pack : undefined,
  };
}

export function formatGate(d: GateDecision): string {
  return [
    `inject   ${d.inject ? "yes" : "no"} — ${d.reason}`,
    `task     ${d.task}/${d.subtype} (code ${d.code_score}, context ${d.context_score})`,
    `coverage ${Math.round(d.coverage * 100)}% of ${d.terms} terms · phrase ${d.phrase} chars · best score ${d.best_score}`,
    `pack     ${d.pack_nodes} nodes · ${d.pack_tokens ?? 0} tokens · budget ${d.budget_chars} chars`,
  ].join("\n");
}

// Longest contiguous substring of the prompt found in the node text. Capped
// so a long tool output cannot make this quadratic in practice.
function longestShared(prompt: string, text: string): number {
  const p = prompt.toLowerCase().slice(0, 200);
  const t = text.toLowerCase().slice(0, 2000);
  let lo = 0;
  let hi = Math.min(40, p.length);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let found = false;
    for (let i = 0; i + mid <= p.length; i++) {
      if (t.includes(p.slice(i, i + mid))) {
        found = true;
        break;
      }
    }
    if (found) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function sessionsDir(canvas: Canvas): string {
  return path.join(canvas.root, ".canvas", "sessions");
}

function markerPath(canvas: Canvas, session: string): string {
  const safe = session.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 120) || "unknown";
  return path.join(sessionsDir(canvas), `${safe}.json`);
}

export interface InjectionState {
  packs: number;
  node_ids: string[];
  at: number | null;
  /** Node timestamp when the session's base pack was built. */
  watermark: number;
  /** Tokens spent on packs in this session. */
  injected_tokens: number;
  delta_packs: number;
}

export function injectionState(canvas: Canvas, session: string): InjectionState {
  const file = markerPath(canvas, session);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      packs?: number;
      node_ids?: string[];
      at?: number;
      pack_tokens?: number | null;
      watermark?: number;
      injected_tokens?: number;
      delta_packs?: number;
    };
    return {
      packs: typeof parsed.packs === "number" ? parsed.packs : 1,
      node_ids: Array.isArray(parsed.node_ids) ? parsed.node_ids : [],
      at: typeof parsed.at === "number" ? parsed.at : null,
      // Older markers predate watermarks; the write time is the safest proxy.
      watermark:
        typeof parsed.watermark === "number"
          ? parsed.watermark
          : typeof parsed.at === "number"
            ? parsed.at
            : 0,
      injected_tokens:
        typeof parsed.injected_tokens === "number"
          ? parsed.injected_tokens
          : typeof parsed.pack_tokens === "number"
            ? parsed.pack_tokens
            : 0,
      delta_packs: typeof parsed.delta_packs === "number" ? parsed.delta_packs : 0,
    };
  } catch {
    return {
      packs: 0,
      node_ids: [],
      at: null,
      watermark: 0,
      injected_tokens: 0,
      delta_packs: 0,
    };
  }
}

export function alreadyInjected(canvas: Canvas, session: string): boolean {
  return injectionState(canvas, session).packs > 0;
}

export function markInjected(
  canvas: Canvas,
  session: string,
  decision: Pick<GateDecision, "reason" | "coverage" | "pack_tokens">,
  nodeIds: string[] = [],
  extra: { watermark?: number; tokens?: number; delta?: boolean } = {},
): void {
  const dir = sessionsDir(canvas);
  fs.mkdirSync(dir, { recursive: true });
  const prior = injectionState(canvas, session);
  fs.writeFileSync(
    markerPath(canvas, session),
    JSON.stringify({
      at: Date.now(),
      reason: decision.reason,
      coverage: decision.coverage,
      pack_tokens: decision.pack_tokens,
      packs: prior.packs + 1,
      node_ids: [...prior.node_ids, ...nodeIds].slice(-80),
      watermark: extra.watermark ?? prior.watermark,
      injected_tokens:
        prior.injected_tokens + (extra.tokens ?? decision.pack_tokens ?? 0),
      delta_packs: prior.delta_packs + (extra.delta ? 1 : 0),
    }),
  );
  pruneSessions(canvas, 7 * 24 * 3600_000);
}

/** Debug trail for why the gate did or did not inject (prompt is hashed). */
export function logGate(
  canvas: Canvas,
  session: string,
  prompt: string,
  decision: GateDecision,
): void {
  if (process.env.CCANVAS_GATE_LOG !== "1") return;
  try {
    const file = path.join(canvas.root, ".canvas", "gate-log.jsonl");
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        at: new Date().toISOString(),
        session,
        prompt: sha(prompt).slice(0, 12),
        inject: decision.inject,
        reason: decision.reason,
        task: decision.task,
        subtype: decision.subtype,
        code_score: decision.code_score,
        context_score: decision.context_score,
        coverage: decision.coverage,
        phrase: decision.phrase,
        pack_tokens: decision.pack_tokens,
      })}\n`,
    );
  } catch {
    // Logging must never break a hook.
  }
}

export function pruneSessions(canvas: Canvas, maxAgeMs: number): void {
  const dir = sessionsDir(canvas);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {
      // Ignore races with another hook.
    }
  }
}
