import { cjkWords, type Canvas } from "./store.js";
import { CJK_STOPWORDS, STOPWORDS } from "./stopwords.js";
import type { CanvasNode } from "./types.js";

export interface AutoLinkOptions {
  threshold?: number;
  topK?: number;
  maxEdgesPerNode?: number;
  limit?: number;
}

export interface AutoLinkResult {
  edges: number;
  considered: number;
  pairs: number;
}

const LINKABLE = new Set(["intent", "ai_output", "note", "decision", "topic"]);


// Deterministic similarity linking: no model, no network.
export function autoLink(canvas: Canvas, opts: AutoLinkOptions = {}): AutoLinkResult {
  const threshold = opts.threshold ?? 0.3;
  const topK = opts.topK ?? 3;
  const maxPer = opts.maxEdgesPerNode ?? 8;
  const limit = opts.limit ?? 3000;

  const nodes = canvas
    .allNodes(limit)
    .filter(
      (n) => LINKABLE.has(n.type) && n.title.length + n.content.length > 40,
    );

  const vectors = nodes.map((node) => ({
    node,
    tokens: tokenize(`${node.title}\n${node.summary ?? node.content}`),
  }));

  const existing = new Set<string>();
  const degree = new Map<string, number>();
  for (const edge of canvas.allEdges()) {
    existing.add(pairKey(edge.from, edge.to));
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }

  const candidates: Array<{ a: string; b: string; score: number }> = [];
  for (let i = 0; i < vectors.length; i++) {
    for (let j = i + 1; j < vectors.length; j++) {
      const a = vectors[i];
      const b = vectors[j];
      if (existing.has(pairKey(a.node.id, b.node.id))) continue;
      if (a.node.content_hash === b.node.content_hash) continue;
      const score = jaccard(a.tokens, b.tokens);
      if (score >= threshold) {
        candidates.push({ a: a.node.id, b: b.node.id, score });
      }
    }
  }
  candidates.sort((x, y) => y.score - x.score);

  let edges = 0;
  const perNode = new Map<string, number>();
  for (const candidate of candidates) {
    if (edges >= topK * Math.max(1, nodes.length)) break;
    if ((degree.get(candidate.a) ?? 0) >= maxPer) continue;
    if ((degree.get(candidate.b) ?? 0) >= maxPer) continue;
    const result = canvas.addEdge(candidate.a, candidate.b, "similar_to", {
      weight: candidate.score,
      evidence: `jaccard ${candidate.score.toFixed(2)}`,
    });
    if (result.created) {
      edges++;
      degree.set(candidate.a, (degree.get(candidate.a) ?? 0) + 1);
      degree.set(candidate.b, (degree.get(candidate.b) ?? 0) + 1);
    }
  }

  return { edges, considered: nodes.length, pairs: candidates.length };
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []) {
    if (!STOPWORDS.has(word)) tokens.add(word);
  }
  for (const run of text.match(/[一-鿿]+/g) ?? []) {
    if (run.length <= 2) {
      if (!CJK_STOPWORDS.has(run)) tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        const bigram = run.slice(i, i + 2);
        if (!CJK_STOPWORDS.has(bigram)) tokens.add(bigram);
      }
    }
  }
  for (const word of cjkWords(text)) {
    if (!CJK_STOPWORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) if (large.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}
