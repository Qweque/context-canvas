import fs from "node:fs";
import path from "node:path";
import { buildBundle, type BundleOptions, type BundleResult } from "./bundle.js";
import { sha } from "./events.js";
import type { Canvas } from "./store.js";

// Precomputed pack cache. The graph is not frozen: content keeps arriving from
// hooks, the browser extension and other AI surfaces. A cache entry is valid
// only while the projection is unchanged, so new nodes always produce a fresh
// pack; session deltas (not this cache) carry the new content into a live
// conversation.

const VERSION = 1;

interface CacheEntry {
  version: number;
  key: string;
  stamp: string;
  created_at: number;
  result: BundleResult;
}

function cacheDir(canvas: Canvas): string {
  return path.join(canvas.root, ".canvas", "cache");
}

function ttlMs(): number {
  const hours = Number(process.env.CCANVAS_CACHE_TTL_HOURS ?? 24);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600_000;
}

function maxEntries(): number {
  const n = Number(process.env.CCANVAS_CACHE_MAX ?? 200);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200;
}

export function cacheEnabled(): boolean {
  return process.env.CCANVAS_CACHE !== "0";
}

/** Changes whenever the projected graph changes; keys cache invalidation. */
export function graphStamp(canvas: Canvas): string {
  const c = canvas.counts();
  return `${c.nodes}:${c.edges}:${canvas.maxUpdatedAt()}`;
}

function cacheKey(query: string, opts: BundleOptions): string {
  const normalized = query.replace(/\s+/g, " ").trim().toLowerCase();
  return sha(
    JSON.stringify({
      v: VERSION,
      q: normalized,
      budget: opts.budgetChars ?? 8000,
      per_node: opts.perNodeChars ?? 700,
      hops: opts.hops ?? 1,
      lang: opts.lang ?? process.env.CCANVAS_LANG ?? "",
      prefer: opts.preferTypes ?? null,
      recent: opts.recentSeeds ?? 0,
      fallback: opts.recentFallback ?? true,
      page: opts.page ?? 1,
      page_size: opts.pageSize ?? 0,
    }),
  );
}

// Delta and freshness-aware packs depend on session state or a live ingest, so
// they are never cached.
function cacheable(opts: BundleOptions): boolean {
  return !opts.since && !opts.excludeSession && !opts.excludeIds?.length && !opts.compact && !opts.stale;
}

export function buildBundleCached(
  canvas: Canvas,
  query: string,
  opts: BundleOptions = {},
): BundleResult {
  if (!cacheEnabled() || !cacheable(opts)) return buildBundle(canvas, query, opts);

  const key = cacheKey(query, opts);
  const file = path.join(cacheDir(canvas), `${key}.json`);
  const stamp = graphStamp(canvas);
  try {
    const entry = JSON.parse(fs.readFileSync(file, "utf8")) as CacheEntry;
    if (
      entry.version === VERSION &&
      entry.key === key &&
      entry.stamp === stamp &&
      Date.now() - entry.created_at < ttlMs()
    ) {
      return { ...entry.result, cache_hit: true };
    }
  } catch {
    // Missing or corrupt entry: rebuild below.
  }

  const result = buildBundle(canvas, query, opts);
  const entry: CacheEntry = {
    version: VERSION,
    key,
    stamp,
    created_at: Date.now(),
    result,
  };
  try {
    const dir = cacheDir(canvas);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry));
    fs.renameSync(tmp, file);
    pruneCache(canvas);
  } catch {
    // The cache is an optimization; a read-only canvas still builds packs.
  }
  return { ...result, cache_hit: false };
}

export interface CacheStats {
  entries: number;
  bytes: number;
  oldest: number | null;
  newest: number | null;
}

export function cacheStats(canvas: Canvas): CacheStats {
  let names: string[];
  try {
    names = fs.readdirSync(cacheDir(canvas)).filter((n) => n.endsWith(".json"));
  } catch {
    return { entries: 0, bytes: 0, oldest: null, newest: null };
  }
  let bytes = 0;
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(cacheDir(canvas), name));
      bytes += stat.size;
      if (oldest === null || stat.mtimeMs < oldest) oldest = stat.mtimeMs;
      if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      // Ignore entries removed by another process.
    }
  }
  return { entries: names.length, bytes, oldest, newest };
}

export function clearCache(canvas: Canvas): number {
  const dir = cacheDir(canvas);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      removed++;
    } catch {
      // Ignore races.
    }
  }
  return removed;
}

/** Drop expired entries, then the oldest entries beyond the cap. */
export function pruneCache(canvas: Canvas): void {
  const dir = cacheDir(canvas);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  const now = Date.now();
  const kept: { file: string; mtime: number }[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > ttlMs()) {
        fs.rmSync(file, { force: true });
        continue;
      }
      kept.push({ file, mtime: stat.mtimeMs });
    } catch {
      // Ignore races.
    }
  }
  const cap = maxEntries();
  if (kept.length <= cap) return;
  kept.sort((a, b) => a.mtime - b.mtime);
  for (const entry of kept.slice(0, kept.length - cap)) {
    try {
      fs.rmSync(entry.file, { force: true });
    } catch {
      // Ignore races.
    }
  }
}
