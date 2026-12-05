import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventLog, sha, shortId } from "./events.js";
import { isStopword } from "./stopwords.js";
import type {
  CanvasEdge,
  CanvasNode,
  CtxEvent,
  EdgeType,
  Envelope,
  NodeType,
  UsageRecord,
} from "./types.js";

export interface NewNodeInput {
  type: NodeType;
  title: string;
  content: string;
  origin?: string;
  surface?: CanvasNode["surface"];
  source_ref?: string;
  summary?: string;
  meta?: Record<string, unknown>;
  id?: string;
}

export interface NeighborRow {
  id: string;
  type: string;
  title: string;
  edge_type: string;
  direction: "out" | "in";
}

const nodeColumns = `id, type, title, content, content_hash, origin, surface,
  source_ref, summary, salience, created_at, updated_at, last_accessed_at, meta`;

export class Canvas {
  readonly root: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly device: string;
  readonly db: Database.Database;
  readonly log: EventLog;
  private applied: Set<string>;
  private lamport = 0;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.device = os.hostname().replace(/[^A-Za-z0-9_-]/g, "_");
    const dir = path.join(this.root, ".canvas");
    const metaPath = path.join(dir, "canvas.json");
    if (!fs.existsSync(metaPath)) {
      throw new Error(`not a canvas project: ${this.root} (run "ccanvas init" first)`);
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      project_id: string;
      name: string;
    };
    this.projectId = meta.project_id;
    this.projectName = meta.name;
    this.log = new EventLog(path.join(dir, "events"), this.device);
    this.db = new Database(path.join(dir, "canvas.db"));
    this.initSchema();
    this.applied = new Set(
      this.db.prepare("SELECT id FROM events_applied").all().map((r: any) => r.id),
    );
    this.sync();
  }

  static init(root: string, name?: string): Canvas {
    const dir = path.join(path.resolve(root), ".canvas");
    fs.mkdirSync(path.join(dir, "events"), { recursive: true });
    // Conversation text is sensitive: keep .canvas/ out of git by default.
    // Sync is opt-in — remove the ignore rules when you mean to share events.
    const ignore = path.join(dir, ".gitignore");
    if (!fs.existsSync(ignore)) {
      fs.writeFileSync(
        ignore,
        "# Local project context (contains conversation text).\n" +
          "# To sync across devices, see the README and remove these rules.\n" +
          "*\n!.gitignore\n",
      );
    }
    const metaPath = path.join(dir, "canvas.json");
    if (!fs.existsSync(metaPath)) {
      fs.writeFileSync(
        metaPath,
        JSON.stringify(
          {
            project_id: randomUUID(),
            name: name || path.basename(path.resolve(root)),
            created_at: Date.now(),
          },
          null,
          2,
        ),
      );
    }
    return new Canvas(root);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        origin TEXT NOT NULL,
        surface TEXT NOT NULL,
        source_ref TEXT,
        summary TEXT,
        salience REAL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL,
        meta TEXT DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
      CREATE INDEX IF NOT EXISTS idx_nodes_hash ON nodes(content_hash);
      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        type TEXT NOT NULL,
        weight REAL DEFAULT 1,
        evidence TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_id);
      CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);
      CREATE TABLE IF NOT EXISTS events_applied (
        id TEXT PRIMARY KEY,
        lamport INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bundles (
        id TEXT PRIMARY KEY,
        query TEXT NOT NULL,
        nodes INTEGER NOT NULL,
        total_nodes INTEGER NOT NULL,
        tokens INTEGER NOT NULL,
        full_tokens INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS usage (
        session_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        model TEXT NOT NULL,
        calls INTEGER NOT NULL,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_creation_tokens INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, model)
      );
    `);
  }

  // Pull any events written by other devices and replay the ones not yet applied.
  sync(): number {
    let added = 0;
    const all = EventLog.readSorted(this.log.readAll());
    const record = this.db.prepare("INSERT OR IGNORE INTO events_applied VALUES (?, ?)");
    for (const env of all) {
      this.lamport = Math.max(this.lamport, env.lamport);
      if (this.applied.has(env.id)) continue;
      this.apply(env);
      record.run(env.id, env.lamport);
      this.applied.add(env.id);
      added++;
    }
    return added;
  }

  private apply(env: Envelope): void {
    const e = env.event;
    switch (e.kind) {
      case "node_upsert": {
        const n = e.node;
        this.db
          .prepare(
            `INSERT INTO nodes (${nodeColumns})
             VALUES (@id, @type, @title, @content, @content_hash, @origin, @surface,
                     @source_ref, @summary, @salience, @created_at, @updated_at,
                     @last_accessed_at, @meta)
             ON CONFLICT(id) DO UPDATE SET
               title = @title,
               content = CASE WHEN nodes.content_hash = @content_hash THEN nodes.content ELSE @content END,
               summary = CASE WHEN nodes.content_hash = @content_hash THEN nodes.summary ELSE @summary END,
               content_hash = @content_hash,
               salience = @salience,
               updated_at = @updated_at,
               last_accessed_at = @last_accessed_at,
               meta = @meta`,
          )
          .run({
            ...n,
            source_ref: n.source_ref ?? null,
            summary: n.summary ?? null,
            meta: JSON.stringify(n.meta ?? {}),
          });
        break;
      }
      case "edge_add":
        this.db
          .prepare(
            `INSERT OR IGNORE INTO edges
             (id, from_id, to_id, type, weight, evidence, created_by, created_at)
             VALUES (@id, @from, @to, @type, @weight, @evidence, @created_by, @created_at)`,
          )
          .run({ ...e.edge, evidence: e.edge.evidence ?? null });
        break;
      case "edge_remove":
        this.db.prepare("DELETE FROM edges WHERE id = ?").run(e.edge_id);
        break;
      case "node_touch":
        this.db
          .prepare("UPDATE nodes SET salience = salience + 1, last_accessed_at = ? WHERE id = ?")
          .run(e.at, e.node_id);
        break;
      case "bundle_record":
        this.db
          .prepare(
            `INSERT OR IGNORE INTO bundles
             (id, query, nodes, total_nodes, tokens, full_tokens, created_at, session_id)
             VALUES (@id, @query, @nodes, @total_nodes, @tokens, @full_tokens, @created_at, @session_id)`,
          )
          .run({ ...e.record, session_id: e.record.session_id ?? null });
        break;
      case "usage_record":
        this.db
          .prepare(
            `INSERT INTO usage
             (session_id, origin, model, calls, tool_calls, input_tokens, output_tokens,
              cache_read_tokens, cache_creation_tokens, first_at, last_at)
             VALUES (@session_id, @origin, @model, @calls, @tool_calls, @input_tokens, @output_tokens,
                     @cache_read_tokens, @cache_creation_tokens, @first_at, @last_at)
             ON CONFLICT(session_id, model) DO UPDATE SET
               calls = @calls,
               tool_calls = @tool_calls,
               input_tokens = @input_tokens,
               output_tokens = @output_tokens,
               cache_read_tokens = @cache_read_tokens,
               cache_creation_tokens = @cache_creation_tokens,
               last_at = @last_at`,
          )
          .run({ ...e.record, tool_calls: e.record.tool_calls ?? 0 });
        break;
    }
  }

  private commit(event: CtxEvent): Envelope {
    this.lamport++;
    const env = this.log.append(event, this.lamport);
    this.apply(env);
    this.applied.add(env.id);
    this.db
      .prepare("INSERT OR IGNORE INTO events_applied VALUES (?, ?)")
      .run(env.id, env.lamport);
    return env;
  }

  addNode(input: NewNodeInput): { node: CanvasNode; created: boolean } {
    const now = Date.now();
    const contentHash = sha(`${input.type}:${input.content}`);
    const id = input.id ?? shortId(input.source_ref ?? `${input.type}:${input.content}`);
    const existing = this.nodeById(id);
    if (existing && existing.content_hash === contentHash) {
      // Summary and title are derived; refresh them when the extractor improves.
      const title = input.title.slice(0, 120);
      if (
        (input.summary && input.summary !== existing.summary) ||
        title !== existing.title
      ) {
        const updated = {
          ...existing,
          title,
          summary: input.summary ?? existing.summary,
          updated_at: now,
        };
        this.commit({ kind: "node_upsert", node: updated });
        return { node: updated, created: false };
      }
      return { node: existing, created: false };
    }
    // Same text captured twice (different sessions or turns) is one fact.
    if (input.content.trim() && ["intent", "ai_output", "note"].includes(input.type)) {
      const duplicate = this.nodeByHash(contentHash);
      if (duplicate) return { node: duplicate, created: false };
    }
    const node: CanvasNode = {
      id,
      type: input.type,
      title: input.title.slice(0, 120),
      content: input.content,
      content_hash: contentHash,
      origin: input.origin ?? "manual",
      surface: input.surface ?? "cli",
      source_ref: input.source_ref,
      summary: input.summary,
      salience: existing?.salience ?? 0,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      last_accessed_at: existing?.last_accessed_at ?? now,
      meta: { ...(existing?.meta ?? {}), ...(input.meta ?? {}) },
    };
    this.commit({ kind: "node_upsert", node });
    return { node, created: !existing };
  }

  addEdge(
    from: string,
    to: string,
    type: EdgeType,
    opts: { weight?: number; evidence?: string; created_by?: CanvasEdge["created_by"] } = {},
  ): { edge: CanvasEdge; created: boolean } {
    const id = shortId(`${from}|${to}|${type}`);
    const row = this.db.prepare("SELECT id FROM edges WHERE id = ?").get(id);
    if (row) return { edge: this.edgeById(id)!, created: false };
    const edge: CanvasEdge = {
      id,
      from,
      to,
      type,
      weight: opts.weight ?? 1,
      evidence: opts.evidence,
      created_by: opts.created_by ?? "auto",
      created_at: Date.now(),
    };
    this.commit({ kind: "edge_add", edge });
    return { edge, created: true };
  }

  touch(nodeId: string): void {
    this.commit({ kind: "node_touch", node_id: nodeId, at: Date.now() });
  }

  recordUsage(record: UsageRecord): void {
    this.commit({ kind: "usage_record", record });
  }

  usageTotals(since?: number): {
    calls: number;
    tool_calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    total_tokens: number;
    sessions: number;
    models: number;
    first_at: number;
    last_at: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(calls),0) AS calls,
                COALESCE(SUM(tool_calls),0) AS tool_calls,
                COALESCE(SUM(input_tokens),0) AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens,
                COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens,
                COUNT(DISTINCT session_id) AS sessions,
                COUNT(DISTINCT model) AS models,
                COALESCE(MIN(first_at), 0) AS first_at,
                COALESCE(MAX(last_at), 0) AS last_at
           FROM usage
          WHERE last_at >= @since`,
      )
      .get({ since: since ?? 0 }) as any;
    return {
      ...row,
      total_tokens:
        row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_creation_tokens,
    };
  }

  usageSessions(limit = 20): any[] {
    return this.db
      .prepare(
        `SELECT session_id, origin,
                SUM(calls) AS calls,
                SUM(tool_calls) AS tool_calls,
                SUM(input_tokens + cache_read_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                MIN(first_at) AS first_at,
                MAX(last_at) AS last_at
           FROM usage
          GROUP BY session_id, origin
          ORDER BY last_at DESC LIMIT ?`,
      )
      .all(limit);
  }

  usageSession(prefix: string): any | undefined {
    return this.db
      .prepare(
        `SELECT session_id, origin,
                SUM(calls) AS calls,
                SUM(tool_calls) AS tool_calls,
                SUM(input_tokens) AS input_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens,
                SUM(output_tokens) AS output_tokens,
                MIN(first_at) AS first_at,
                MAX(last_at) AS last_at
           FROM usage
          WHERE session_id LIKE @prefix
          GROUP BY session_id
          ORDER BY last_at DESC LIMIT 1`,
      )
      .get({ prefix: `${prefix}%` });
  }

  lastBundleAt(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(created_at), 0) AS at FROM bundles")
      .get() as any;
    return row.at;
  }

  // Per-session tool call rate, with and without an injected bundle. This is
  // the causal lever: a bundle should cut exploration, so fewer tool calls per
  // model turn. Sessions are matched by session_id recorded at injection time.
  toolRateReport(): {
    withBundle: { sessions: number; turns: number; tool_calls: number; per_turn: number } | null;
    withoutBundle: { sessions: number; turns: number; tool_calls: number; per_turn: number } | null;
  } {
    const rows = this.db
      .prepare(
        `SELECT u.session_id,
                SUM(u.calls) AS turns,
                SUM(u.tool_calls) AS tool_calls,
                (SELECT COUNT(*) FROM bundles b WHERE b.session_id = u.session_id) AS bundles
           FROM usage u
          GROUP BY u.session_id`,
      )
      .all() as any[];

    const bucket = (withBundle: boolean) => {
      const subset = rows.filter((r) => (r.bundles > 0) === withBundle);
      if (!subset.length) return null;
      const turns = subset.reduce((s, r) => s + r.turns, 0);
      const tool_calls = subset.reduce((s, r) => s + r.tool_calls, 0);
      return {
        sessions: subset.length,
        turns,
        tool_calls,
        per_turn: turns ? tool_calls / turns : 0,
      };
    };

    return { withBundle: bucket(true), withoutBundle: bucket(false) };
  }

  // Real comparison: tokens the AI actually spent vs the context we injected.
  // Count only real input (uncached + cache-read); cache reads are billed at a
  // fraction and would otherwise swamp the number.
  ledgerReport(): {
    injected: number;
    bundles: number;
    baseline: number | null;
    baseline_sessions: number;
    ratio: number | null;
    recent: any[];
  } {
    const injected = this.db
      .prepare("SELECT COALESCE(SUM(tokens),0) AS t, COUNT(*) AS n FROM bundles")
      .get() as any;
    const lastAt = this.lastBundleAt();
    const since = lastAt || 0;
    const totals = this.usageTotals(since);
    const recent = this.db
      .prepare("SELECT * FROM bundles ORDER BY created_at DESC LIMIT 10")
      .all();
    const realInput = totals.input_tokens + totals.cache_read_tokens;
    const ratio = realInput > 0 && injected.t > 0 ? injected.t / realInput : null;
    return {
      injected: injected.t,
      bundles: injected.n,
      baseline: lastAt ? realInput : null,
      baseline_sessions: totals.sessions,
      ratio,
      recent,
    };
  }

  recordBundle(input: {
    query: string;
    nodes: number;
    total_nodes: number;
    tokens: number;
    full_tokens: number;
    session_id?: string;
  }): void {
    const record = {
      id: shortId(`${Date.now()}:${Math.random()}`),
      created_at: Date.now(),
      ...input,
    };
    this.commit({ kind: "bundle_record", record });
  }

  ledgerStats(): {
    bundles: number;
    tokens: number;
    avg_tokens: number;
    recent: any[];
  } {
    const total = this.db
      .prepare(
        `SELECT COUNT(*) AS bundles, COALESCE(SUM(tokens), 0) AS tokens,
                COALESCE(AVG(tokens), 0) AS avg_tokens
           FROM bundles`,
      )
      .get() as any;
    const recent = this.db
      .prepare("SELECT * FROM bundles ORDER BY created_at DESC LIMIT 10")
      .all();
    return { ...total, avg_tokens: Math.round(total.avg_tokens), recent };
  }

  allNodes(limit = 5000): CanvasNode[] {
    const rows = this.db
      .prepare(`SELECT ${nodeColumns} FROM nodes ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as any[];
    return rows.map(hydrate);
  }

  /** Wall-clock watermark of the local projection; used for delta packs. */
  maxUpdatedAt(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(updated_at), 0) AS at FROM nodes")
      .get() as { at: number };
    return row.at;
  }

  nodesSince(since: number, limit = 2000): CanvasNode[] {
    const rows = this.db
      .prepare(
        `SELECT ${nodeColumns} FROM nodes WHERE updated_at >= ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(since, limit) as any[];
    return rows.map(hydrate);
  }

  recentNodes(limit = 20): CanvasNode[] {
    const rows = this.db
      .prepare(
        `SELECT ${nodeColumns} FROM nodes
         ORDER BY last_accessed_at DESC, updated_at DESC LIMIT ?`,
      )
      .all(limit) as any[];
    return rows.map(hydrate);
  }

  graphData(limit = 800): {
    project: string;
    nodes: Array<{
      id: string;
      type: string;
      title: string;
      origin: string;
      salience: number;
      updated_at: number;
    }>;
    edges: Array<{ id: string; source: string; target: string; type: string; weight: number }>;
  } {
    const nodes = this.allNodes(limit).map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      origin: n.origin,
      salience: n.salience,
      updated_at: n.updated_at,
    }));
    const ids = new Set(nodes.map((n) => n.id));
    const edges = (
      this.db.prepare("SELECT id, from_id, to_id, type, weight FROM edges").all() as any[]
    )
      .filter((e) => ids.has(e.from_id) && ids.has(e.to_id))
      .map((e) => ({
        id: e.id,
        source: e.from_id,
        target: e.to_id,
        type: e.type,
        weight: e.weight,
      }));
    return { project: this.projectName, nodes, edges };
  }

  nodeById(id: string): CanvasNode | undefined {
    const row = this.db.prepare(`SELECT ${nodeColumns} FROM nodes WHERE id = ?`).get(id) as any;
    return row ? hydrate(row) : undefined;
  }

  nodeByHash(hash: string): CanvasNode | undefined {
    const row = this.db
      .prepare(`SELECT ${nodeColumns} FROM nodes WHERE content_hash = ? LIMIT 1`)
      .get(hash) as any;
    return row ? hydrate(row) : undefined;
  }

  searchNodes(query: string, limit = 12): CanvasNode[] {
    return this.searchScored(query, limit).map((entry) => entry.node);
  }

  /** Search with raw scores, so callers can judge match strength. */
  searchScored(
    query: string,
    limit = 12,
    opts: { since?: number; excludeSession?: string } = {},
  ): { node: CanvasNode; score: number }[] {
    const q = query.trim();
    const since = opts.since ?? 0;
    const visible = (row: any) => {
      if (row.updated_at < since) return false;
      if (
        opts.excludeSession &&
        safeJson(row.meta).session_id === opts.excludeSession
      ) {
        return false;
      }
      return true;
    };
    if (!q) {
      const rows = this.db
        .prepare(
          `SELECT ${nodeColumns} FROM nodes
           WHERE updated_at >= @since
           ORDER BY last_accessed_at DESC, updated_at DESC LIMIT @limit`,
        )
        .all({ limit, since }) as any[];
      return rows.filter(visible).map((row) => ({ node: hydrate(row), score: 0 }));
    }

    const terms = expandTerms(q);
    const runs = queryRuns(q);
    // Single-char queries still work; otherwise score by phrase spans.
    const effective = runs.length ? runs : terms;
    // Bigrams are only a cheap SQL prefilter; scoring uses the longest
    // contiguous span, so "浏览器扩展" beats an incidental "上下文".
    const stmt = this.db.prepare(
      `SELECT ${nodeColumns} FROM nodes
       WHERE updated_at >= @since
         AND (title LIKE @like ESCAPE '\\' OR content LIKE @like ESCAPE '\\')
       ORDER BY salience DESC, updated_at DESC LIMIT 200`,
    );
    const candidates = new Map<string, any>();
    for (const term of terms) {
      const like = `%${escapeLike(term)}%`;
      for (const row of stmt.all({ like, since }) as any[]) {
        if (!visible(row)) continue;
        if (!candidates.has(row.id)) candidates.set(row.id, row);
      }
    }

    const scored: { node: any; score: number }[] = [];
    for (const row of candidates.values()) {
      // Cap the haystack: long outputs should not dominate scan cost.
      const text = `${row.title}\n${row.content}`.slice(0, 8000);
      let score = 0;
      let best = 0;
      let ok = false;
      for (const run of effective) {
        const inText = longestMatch(run, text);
        const inTitle = longestMatch(run, row.title);
        if (inText >= minMatch(run)) ok = true;
        if (inText < 2) continue;
        best = Math.max(best, inText);
        score += inText * inText * (inTitle >= 2 ? 1.6 : 1);
      }
      // A long CJK question often shares only a content bigram with the note.
      // Accept those terms when no phrase run clears its threshold.
      if (!ok && effective !== terms) {
        for (const term of terms) {
          const inText = longestMatch(term, text);
          if (inText < minMatch(term)) continue;
          ok = true;
          best = Math.max(best, inText);
          score += inText * inText;
        }
      }
      if (!ok) continue;
      if (text.includes(q)) score += 6;
      scored.push({ node: row, score: score + Math.min(best, 8) * 0.2 });
    }

    return scored
      .sort((a, b) => b.score - a.score || b.node.salience - a.node.salience)
      .slice(0, limit)
      .map((e) => ({ node: hydrate(e.node), score: e.score }));
  }

  neighborsOf(nodeId: string): NeighborRow[] {
    return this.db
      .prepare(
        `SELECT n.id, n.type, n.title, e.type AS edge_type, 'out' AS direction
           FROM edges e JOIN nodes n ON n.id = e.to_id WHERE e.from_id = ?
         UNION
         SELECT n.id, n.type, n.title, e.type AS edge_type, 'in' AS direction
           FROM edges e JOIN nodes n ON n.id = e.from_id WHERE e.to_id = ?`,
      )
      .all(nodeId, nodeId) as NeighborRow[];
  }

  allEdges(limit = 20000): CanvasEdge[] {
    const rows = this.db
      .prepare("SELECT * FROM edges ORDER BY created_at DESC LIMIT ?")
      .all(limit) as any[];
    return rows.map(toEdge);
  }

  edgesOfType(type: EdgeType, limit = 20000): CanvasEdge[] {
    const rows = this.db
      .prepare("SELECT * FROM edges WHERE type = ? LIMIT ?")
      .all(type, limit) as any[];
    return rows.map(toEdge);
  }

  edgeById(id: string): CanvasEdge | undefined {
    const row = this.db.prepare("SELECT * FROM edges WHERE id = ?").get(id) as any;
    return row ? toEdge(row) : undefined;
  }

  counts(): { nodes: number; edges: number; events: number } {
    return {
      nodes: (this.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as any).c,
      edges: (this.db.prepare("SELECT COUNT(*) AS c FROM edges").get() as any).c,
      events: (this.db.prepare("SELECT COUNT(*) AS c FROM events_applied").get() as any).c,
    };
  }
}

function hydrate(row: any): CanvasNode {
  return { ...row, meta: safeJson(row.meta) };
}

function toEdge(row: any): CanvasEdge {
  return {
    id: row.id,
    from: row.from_id,
    to: row.to_id,
    type: row.type,
    weight: row.weight,
    evidence: row.evidence ?? undefined,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const zhSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : null;

// Real words ("浏览器", "扩展") alongside bigrams. Bigrams guarantee recall;
// words improve the SQL prefilter for terms that span a phrase boundary.
export function cjkWords(text: string): string[] {
  if (!zhSegmenter) return [];
  const words: string[] = [];
  for (const part of zhSegmenter.segment(text)) {
    if (part.isWordLike && /[一-鿿]/.test(part.segment) && part.segment.length >= 2) {
      words.push(part.segment);
    }
  }
  return words;
}

// CJK phrases do not tokenize on spaces, so split long runs into bigrams.
export function expandTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const chunk of query.split(/\s+/).filter(Boolean)) {
    const cjk = chunk.match(/[一-鿿]+/g) ?? [];
    // Strip punctuation around Latin terms: "FTS5？" and "why.md" are not
    // literal needles; paths and version numbers keep their inner punctuation.
    const latin = chunk
      .replace(/[一-鿿]/g, " ")
      .replace(/[^\p{L}\p{N}_./@+-]+/gu, " ")
      .trim()
      .replace(/[./@-]+$/, "");
    if (latin && !isStopword(latin)) terms.add(latin);
    for (const run of cjk) {
      if (run.length <= 2) {
        if (!isStopword(run)) terms.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          const bigram = run.slice(i, i + 2);
          if (!isStopword(bigram)) terms.add(bigram);
        }
      }
    }
    for (const word of cjkWords(chunk)) {
      if (!isStopword(word)) terms.add(word);
    }
  }
  return [...terms];
}

// Query runs keep phrases intact; scoring wants the longest shared span,
// because an incidental "上下文" should not outrank "浏览器扩展".
export function queryRuns(query: string): string[] {
  const runs: string[] = [];
  for (const chunk of query.split(/\s+/).filter(Boolean)) {
    for (const run of chunk.match(/[一-鿿]{2,}/g) ?? []) {
      if (run.length <= 2 && isStopword(run)) continue;
      runs.push(run);
    }
    const latin = chunk.replace(/[一-鿿]/g, " ");
    for (const raw of latin.match(/[A-Za-z][A-Za-z0-9_.-]{1,}/g) ?? []) {
      const word = raw.replace(/[./@-]+$/, "");
      if (word && !isStopword(word)) runs.push(word);
    }
  }
  return runs;
}

function minMatch(run: string): number {
  return Math.min(run.length, Math.max(2, Math.ceil(run.length * 0.3)));
}

function longestMatch(needle: string, haystack: string): number {
  const a = needle.toLowerCase();
  const b = haystack.toLowerCase();
  if (!a || !b) return 0;
  let prev = new Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}
