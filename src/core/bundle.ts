import type { Canvas } from "./store.js";
import { expandTerms } from "./store.js";
import type { CanvasNode, NodeType } from "./types.js";
import { isLowSignal } from "./summarize.js";
import { jaccard, tokenize } from "./autolink.js";

// Strong relations expand first. Session adjacency (derived_from) is not
// semantic: consecutive turns often talk about different things.
const EDGE_PRIORITY: Record<string, number> = {
  answers: 4,
  used_in: 4,
  references: 3,
  cross_ai_reference: 3,
  resumed_from: 3,
  supersedes: 2,
  derived_from: 0,
  similar_to: 0,
};
const MAX_NEIGHBORS_PER_SEED = 6;

type SectionKey =
  | "decisions"
  | "notes"
  | "outputs"
  | "intents"
  | "files"
  | "resources"
  | "other";

const SECTION_ORDER: { types: NodeType[]; key: SectionKey }[] = [
  { types: ["decision", "topic"], key: "decisions" },
  { types: ["note"], key: "notes" },
  { types: ["ai_output"], key: "outputs" },
  { types: ["intent"], key: "intents" },
  { types: ["file"], key: "files" },
  { types: ["url", "app"], key: "resources" },
];

export type BundleLang = "zh" | "en";

interface PackTexts {
  query: string;
  nodes: string;
  generated: string;
  by: string;
  recent: string;
  stale: (n: number) => string;
  contractTitle: string;
  contract: string[];
  sections: Record<SectionKey, string>;
  emptyTitle: string;
  emptyNoNodes: string;
  emptyFiltered: string;
  deltaTitle: string;
  page: (n: number, total: number) => string;
  footer: (tokens: number, picked: number, total: number) => string;
}

const TEXTS: Record<BundleLang, PackTexts> = {
  zh: {
    query: "查询",
    nodes: "节点",
    generated: "生成于",
    by: "由 context-canvas 预计算",
    recent: "（最近活动）",
    stale: (n) =>
      `> ⚠ ${n} 个对话记录文件在最近一次 ingest 后更新，本包可能过时。` +
      "先运行 `ccanvas ingest` 或 `ccanvas bundle --fresh`。",
    contractTitle: "回答约定",
    contract: [
      "不要复述本上下文，只输出新增或修改的内容。",
      "优先给结论、代码或 diff，避免解释性铺垫。",
      "不确定时只问一个最关键的问题，不要罗列多个方案。",
      "超过 30 行的内容先给 5 行摘要，再按需展开。",
    ],
    sections: {
      decisions: "已确定的决策",
      notes: "笔记",
      outputs: "相关 AI 产出",
      intents: "用户意图与任务",
      files: "涉及的文件",
      resources: "相关资源",
      other: "其他",
    },
    emptyTitle: "空图",
    emptyNoNodes: "项目图里还没有可用的节点。先运行 `ccanvas ingest` 或 `ccanvas note` 建立上下文。",
    emptyFiltered: "匹配到的节点都被 `--since` 过滤掉了；去掉 delta 条件再试。",
    deltaTitle: "上下文增量",
    page: (n, total) => `第 ${n}/${total} 页`,
    footer: (tokens, picked, total) =>
      `估算输入 token ≈ ${tokens} · 本次取 ${picked}/${total} 个节点`,
  },
  en: {
    query: "Query",
    nodes: "nodes",
    generated: "generated",
    by: "precomputed by context-canvas",
    recent: "(recent activity)",
    stale: (n) =>
      `> ⚠ ${n} transcript file(s) changed since the last ingest; this pack may be stale. ` +
      "Run `ccanvas ingest` or `ccanvas bundle --fresh` first.",
    contractTitle: "Answer contract",
    contract: [
      "Do not restate this context; output only new or changed content.",
      "Lead with the conclusion, code or diff; skip explanatory filler.",
      "If unsure, ask one critical question instead of listing options.",
      "For anything over 30 lines, give a 5-line summary first.",
    ],
    sections: {
      decisions: "Decisions",
      notes: "Notes",
      outputs: "Related AI output",
      intents: "User intents & tasks",
      files: "Files",
      resources: "Resources",
      other: "Other",
    },
    emptyTitle: "Empty graph",
    emptyNoNodes: "No usable nodes yet. Run `ccanvas ingest` or `ccanvas note` to build context.",
    emptyFiltered: "Every match was filtered out by `--since`; retry without the delta.",
    deltaTitle: "Context delta",
    page: (n, total) => `page ${n}/${total}`,
    footer: (tokens, picked, total) =>
      `Estimated input ≈ ${tokens} tokens · included ${picked}/${total} nodes`,
  },
};

function resolveLang(explicit: string | undefined, query: string): BundleLang {
  if (explicit === "zh" || explicit === "en") return explicit;
  if (process.env.CCANVAS_LANG === "zh" || process.env.CCANVAS_LANG === "en") {
    return process.env.CCANVAS_LANG;
  }
  // Empty query keeps Chinese (the author's default); a query decides.
  if (!query.trim()) return "zh";
  return /[぀-ヿ㐀-鿿]/.test(query) ? "zh" : "en";
}

export interface BundleOptions {
  budgetChars?: number;
  perNodeChars?: number;
  hops?: number;
  /** Only include nodes updated at or after this timestamp (delta pack). */
  since?: number;
  /** Exclude nodes captured by this session; the model already saw them. */
  excludeSession?: string;
  /** Never include these node ids (already injected in this session). */
  excludeIds?: string[];
  /** Never include these node types (deltas skip repo file paths). */
  excludeTypes?: NodeType[];
  /** Minimal output for incremental injection: no answer contract or footer. */
  compact?: boolean;
  /** Transcripts changed since the last ingest: warn that the pack may be stale. */
  stale?: { changed_files: number; last_run: number | null };
  /** Pack language. Default: infer from the query, or CCANVAS_LANG. */
  lang?: BundleLang;
  /** Seed nodes of these types first (task-shaped packs). */
  preferTypes?: NodeType[];
  /** Also seed up to N recent context nodes, even if they did not match. */
  recentSeeds?: number;
  /** Fall back to recent activity when the query matches nothing (default true). */
  recentFallback?: boolean;
  /** Chars per page. When set, the pack is split and only one page is returned. */
  pageSize?: number;
  /** 1-based page number; clamped to the available pages. Default 1. */
  page?: number;
}

export interface BundleResult {
  markdown: string;
  nodeIds: string[];
  tokens: number;
  fullTokens: number;
  totalNodes: number;
  /** Page returned (1 when pagination is off). */
  page: number;
  /** Total pages (1 when pagination is off). */
  pages: number;
  cache_hit?: boolean;
}

// Precomputed context pack: seed by query, expand one hop, render within a budget.
export function buildBundle(
  canvas: Canvas,
  query: string,
  opts: BundleOptions = {},
): BundleResult {
  const budget = opts.budgetChars ?? 8000;
  const perNode = opts.perNodeChars ?? 700;
  const hops = opts.hops ?? 1;
  const t = TEXTS[resolveLang(opts.lang, query)];

  const ordered: CanvasNode[] = [];
  const seen = new Set<string>();
  let terms = expandTerms(query).map((t) => t.toLowerCase());
  const excluded = new Set(opts.excludeIds ?? []);
  const excludedTypes = new Set<NodeType>(opts.excludeTypes ?? []);
  const fromSession = (node: CanvasNode) =>
    Boolean(
      opts.excludeSession &&
        (node.meta.session_id === opts.excludeSession ||
          node.source_ref?.includes(opts.excludeSession)),
    );

  const keep = (node: CanvasNode) =>
    !excluded.has(node.id) &&
    !excludedTypes.has(node.type) &&
    !fromSession(node) &&
    (node.type === "file" ||
      node.type === "url" ||
      node.type === "app" ||
      !isLowSignal(node.title, node.content));

  // Over-fetch, then drop low-signal hits (artifacts, one-word prompts).
  const ranked = canvas
    .searchScored(query, 40, {
      since: opts.since,
      excludeSession: opts.excludeSession,
    })
    .filter((e) => keep(e.node));
  let seeds: CanvasNode[];
  if (opts.preferTypes?.length) {
    const preferred: typeof ranked = [];
    const rest: typeof ranked = [];
    for (const entry of ranked) {
      (opts.preferTypes.includes(entry.node.type) ? preferred : rest).push(entry);
    }
    seeds = [...preferred, ...rest].slice(0, 12).map((e) => e.node);
  } else {
    seeds = ranked.slice(0, 12).map((e) => e.node);
  }
  // Status and plan questions often use different words from the decisions
  // they refer to; add a few recent context nodes without letting them
  // dominate the pack.
  if (opts.recentSeeds) {
    const recent: CanvasNode[] = [];
    for (const node of canvas.recentNodes(opts.recentSeeds + 6).filter(keep)) {
      if (recent.length >= opts.recentSeeds || seeds.length + recent.length >= 14) break;
      if (node.type === "file" || node.type === "url" || node.type === "app") continue;
      if (seeds.some((s) => s.id === node.id)) continue;
      if (recent.some((s) => s.id === node.id)) continue;
      recent.push(node);
    }
    // Keep the strongest matches first, then recent activity, then the tail.
    seeds = [...seeds.slice(0, 4), ...recent, ...seeds.slice(4)];
  }
  // A short last prompt ("继续", "停吧") matches nothing. Fall back to the
  // most recent activity instead of injecting an empty pack.
  let headerQuery = query;
  if (!seeds.length && query.trim() && opts.recentFallback !== false) {
    seeds = canvas.recentNodes(8).filter(keep);
    terms = [];
    headerQuery = "";
  }

  // A neighbor must stay on topic; files/urls are always worth keeping.
  const onTopic = (node: CanvasNode) => {
    if (node.type === "file" || node.type === "url" || node.type === "app") return true;
    if (!terms.length) return true;
    const text = `${node.title}\n${node.content}`.toLowerCase();
    return terms.some((t) => text.includes(t));
  };

  const visit = (node: CanvasNode, depth: number) => {
    if (seen.has(node.id) || !keep(node)) return;
    if (opts.since && node.updated_at < opts.since) return;
    if (fromSession(node)) return;
    seen.add(node.id);
    ordered.push(node);
    if (depth >= hops) return;
    const next = canvas
      .neighborsOf(node.id)
      .map((nb) => ({ nb, priority: EDGE_PRIORITY[nb.edge_type] ?? 1 }))
      .filter((x) => x.priority >= 1)
      .sort((a, b) => b.priority - a.priority)
      .slice(0, MAX_NEIGHBORS_PER_SEED);
    for (const { nb } of next) {
      const candidate = canvas.nodeById(nb.id);
      if (candidate && onTopic(candidate)) visit(candidate, depth + 1);
    }
  };

  for (const seed of seeds) visit(seed, 0);

  // Two captures of the same output (retry, re-inject) should cost once.
  const candidates = dropNearDuplicates(ordered);

  // Do not dedupe lines across a supersession pair: one side may be dropped
  // after the budget pass, which would remove the line from the pack entirely.
  const supersedePairs = new Set<string>();
  for (const edge of canvas.edgesOfType("supersedes")) {
    supersedePairs.add(edge.from);
    supersedePairs.add(edge.to);
  }

  let used = 0;
  const included: CanvasNode[] = [];
  const hashes = new Set<string>();
  const seenLines = new Set<string>();
  const rendered = new Map<string, string>();
  for (const node of candidates) {
    if (opts.since && node.updated_at < opts.since) continue;
    if (hashes.has(node.content_hash)) continue;
    const text = renderNode(
      node,
      perNode,
      supersedePairs.has(node.id) ? new Set() : seenLines,
    );
    const cost = text.length;
    if (used + cost > budget) break;
    used += cost;
    hashes.add(node.content_hash);
    rendered.set(node.id, text);
    included.push(node);
  }

  // Explicit supersession wins: never inject a claim that a newer node replaced.
  const includedIds = new Set(included.map((n) => n.id));
  const superseded = new Set<string>();
  for (const edge of canvas.edgesOfType("supersedes")) {
    if (includedIds.has(edge.from) && includedIds.has(edge.to)) {
      superseded.add(edge.to);
    }
  }
  const finalIncluded = included.filter((n) => !superseded.has(n.id));

  // Pagination splits by rendered size, so every page has a predictable token
  // ceiling. Pages are greedy over the already-ranked node order.
  const pageSize = opts.pageSize && opts.pageSize > 0 ? opts.pageSize : 0;
  let pageNodes = finalIncluded;
  let page = 1;
  let pages = 1;
  if (pageSize && finalIncluded.length) {
    const groups: CanvasNode[][] = [];
    let current: CanvasNode[] = [];
    let used = 0;
    for (const node of finalIncluded) {
      const cost = (rendered.get(node.id) ?? renderNode(node, perNode)).length;
      if (current.length && used + cost > pageSize) {
        groups.push(current);
        current = [];
        used = 0;
      }
      current.push(node);
      used += cost;
    }
    groups.push(current);
    pages = groups.length;
    const wanted = Math.floor(opts.page ?? 1);
    page = Math.min(Math.max(1, Number.isFinite(wanted) ? wanted : 1), pages);
    pageNodes = groups[page - 1] ?? [];
  }
  const shown = pageSize
    ? `${pageNodes.length}/${finalIncluded.length}`
    : `${finalIncluded.length}/${candidates.length}`;
  const pageLabel = pages > 1 ? ` · ${t.page(page, pages)}` : "";

  const stamp = formatStamp(Date.now());
  const lines: string[] = [
    opts.compact
      ? `# ${t.deltaTitle} — ${canvas.projectName}`
      : `# Context Pack — ${canvas.projectName}`,
    "",
    `> ${t.query}: ${headerQuery || t.recent} · ${t.nodes} ${shown}${pageLabel} · ${t.generated} ${stamp}${opts.compact ? "" : ` · ${t.by}`}`,
    "",
  ];
  if (opts.stale && opts.stale.changed_files > 0) {
    lines.push(t.stale(opts.stale.changed_files), "");
  }
  // Page 1 carries the answer contract; later pages spend tokens on content.
  if (!opts.compact && page === 1) {
    lines.push(`## ${t.contractTitle}`, ...t.contract.map((line) => `- ${line}`), "");
  }

  for (const section of SECTION_ORDER) {
    const items = pageNodes.filter((n) => section.types.includes(n.type));
    if (!items.length) continue;
    lines.push(`## ${t.sections[section.key]}`, "");
    for (const node of items) lines.push(rendered.get(node.id) ?? renderNode(node, perNode));
    lines.push("");
  }

  const leftovers = pageNodes.filter(
    (n) => !SECTION_ORDER.some((s) => s.types.includes(n.type)),
  );
  if (leftovers.length) {
    lines.push(`## ${t.sections.other}`, "");
    for (const node of leftovers) lines.push(rendered.get(node.id) ?? renderNode(node, perNode));
    lines.push("");
  }

  if (!pageNodes.length) {
    lines.push(
      `## ${t.emptyTitle}`,
      "",
      ordered.length ? t.emptyFiltered : t.emptyNoNodes,
      "",
    );
  }

  const nodeIds = pageNodes.map((n) => n.id);
  lines.push(`<!-- nodes: ${nodeIds.join(",")} -->`);
  const markdown = lines.join("\n");
  const tokens = estimateTokens(markdown);
  const all = canvas.allNodes(5000);
  const fullTokens = all.reduce(
    (sum, n) => sum + estimateTokens(n.summary ?? n.content),
    0,
  );

  return {
    markdown: opts.compact
      ? markdown
      : markdown +
        `\n---\n> ${t.footer(tokens, pageNodes.length, ordered.length)}${pageLabel}\n`,
    nodeIds,
    tokens,
    fullTokens,
    totalNodes: all.length,
    page,
    pages,
  };
}

// Tokenizer-agnostic estimate: CJK costs about one token per character,
// Latin/code about one per four. A flat length/3 undercounts Chinese badly.
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x20000 && cp <= 0x2fa1f)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk + other / 4);
}

// Same type + >0.9 token overlap means one of them is a restatement.
const NEAR_DUP_TYPES = new Set<NodeType>(["ai_output", "note"]);

function dropNearDuplicates(nodes: CanvasNode[]): CanvasNode[] {
  const drop = new Set<string>();
  const byType = new Map<string, Array<{ node: CanvasNode; tokens: Set<string> }>>();
  for (const node of nodes) {
    if (!NEAR_DUP_TYPES.has(node.type)) continue;
    const tokens = tokenize(node.summary ?? node.content);
    if (tokens.size < 8) continue;
    const group = byType.get(node.type) ?? [];
    let duplicate = false;
    for (const prev of group) {
      if (jaccard(tokens, prev.tokens) <= 0.9) continue;
      if (node.updated_at >= prev.node.updated_at) {
        drop.add(prev.node.id);
        prev.node = node;
        prev.tokens = tokens;
      } else {
        drop.add(node.id);
      }
      duplicate = true;
      break;
    }
    if (!duplicate) group.push({ node, tokens });
    byType.set(node.type, group);
  }
  return nodes.filter((n) => !drop.has(n.id));
}

function renderNode(
  node: CanvasNode,
  perNode: number,
  seenLines: Set<string> = new Set(),
): string {
  const origin = `${shortOrigin(node.origin)} · ${shortDate(node.updated_at)}`;
  if (node.type === "file") {
    return `- \`${node.title}\`（${origin}）\n`;
  }
  // Prefer a stored summary: same meaning, a fraction of the tokens.
  const body = dedupeLongLines(
    stripLeadingHeading(node.summary ?? node.content, node.title),
    seenLines,
  );
  const content = collapse(body).slice(0, perNode);
  const more = body.length > perNode ? "…" : "";
  if (!content) return `- **${node.title}**（${origin}）\n`;
  return `- **${node.title}**（${origin}）\n  ${content}${more}\n`;
}

// The same long line often survives in several summaries. Charge it once.
function dedupeLongLines(text: string, seen: Set<string>): string {
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length < 60) {
      kept.push(line);
      continue;
    }
    const key = trimmed.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(line);
  }
  return kept.join("\n");
}

// The heading is already the title; repeating it wastes tokens.
function stripLeadingHeading(text: string, title: string): string {
  const match = text.match(/^\s*#{1,6}\s+(.+?)\s*\n+/);
  if (!match) return text;
  const heading = match[1].trim();
  if (heading && (heading === title || title.startsWith(heading) || heading.startsWith(title))) {
    return text.slice(match[0].length);
  }
  return text;
}

function shortDate(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "?";
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatStamp(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function shortOrigin(origin: string): string {
  const map: Record<string, string> = {
    "claude-code": "CC",
    "chatgpt-web": "GPT",
    "claude-web": "Claude",
    "gemini-web": "Gemini",
    codex: "Codex",
    agent: "agent",
    manual: "manual",
  };
  return map[origin] ?? origin;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
