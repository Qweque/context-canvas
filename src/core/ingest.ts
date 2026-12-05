import fs from "node:fs";
import path from "node:path";
import { sha, shortId } from "./events.js";
import type { Canvas } from "./store.js";
import { summarize, titleOf } from "./summarize.js";
import { redactSecrets } from "./scrub.js";

export interface IngestStats {
  nodes: number;
  edges: number;
  skipped: number;
  sessions: number;
  changed: number;
  usage_calls: number;
  usage_tool_calls: number;
  usage_tokens: number;
}

interface UsageAccum {
  calls: number;
  toolCalls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  first: number;
  last: number;
}

interface FileState {
  offset: number;
  mtime: number;
  size: number;
  turn: number;
  last_intent: string | null;
  seen: string[];
  usage: Record<string, UsageAccum>;
  /** Unique tool_use block ids, so streaming rewrites count once. */
  tools: string[];
  /** Tool calls per model, independent of which line carried the usage. */
  tool_calls: Record<string, number>;
}

interface IngestState {
  version: 1;
  last_run: number;
  files: Record<string, FileState>;
}

export interface IngestOptions {
  /** Scrub common API keys and private keys before storing. Default true. */
  redact?: boolean;
}

// Claude Code stores transcripts at ~/.claude/projects/<encoded cwd>/*.jsonl
export function encodeProjectPath(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, "-");
}

export function defaultTranscriptDir(canvas: Canvas): string {
  return path.join(
    process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".claude"),
    "projects",
    encodeProjectPath(canvas.root),
  );
}

function statePath(canvas: Canvas): string {
  return path.join(canvas.root, ".canvas", "ingest-state.json");
}

function readState(canvas: Canvas): IngestState {
  const p = statePath(canvas);
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as IngestState;
    if (parsed.version === 1 && parsed.files) return parsed;
  } catch {
    // First run or corrupted state: parse everything.
  }
  return { version: 1, last_run: 0, files: {} };
}

function writeState(canvas: Canvas, state: IngestState): void {
  const p = statePath(canvas);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, p);
}

export function ingestClaudeDir(
  canvas: Canvas,
  sessionsDir: string,
  opts: IngestOptions = {},
): IngestStats {
  const stats: IngestStats = {
    nodes: 0,
    edges: 0,
    skipped: 0,
    sessions: 0,
    changed: 0,
    usage_calls: 0,
    usage_tool_calls: 0,
    usage_tokens: 0,
  };
  if (!fs.existsSync(sessionsDir)) return stats;

  const state = readState(canvas);
  const files = fs
    .readdirSync(sessionsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(sessionsDir, f))
    .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);

  const present = new Set(files);
  for (const known of Object.keys(state.files)) {
    if (!present.has(known)) delete state.files[known];
  }

  for (const file of files) {
    stats.sessions++;
    stats.changed += ingestFile(canvas, file, state, stats, opts) ? 1 : 0;
  }

  state.last_run = Date.now();
  writeState(canvas, state);
  return stats;
}

/** Ingest a single transcript (used by the Stop hook). */
export function ingestClaudeFile(
  canvas: Canvas,
  file: string,
  opts: IngestOptions = {},
): boolean {
  if (!fs.existsSync(file)) return false;
  const state = readState(canvas);
  const stats: IngestStats = {
    nodes: 0,
    edges: 0,
    skipped: 0,
    sessions: 1,
    changed: 0,
    usage_calls: 0,
    usage_tool_calls: 0,
    usage_tokens: 0,
  };
  const changed = ingestFile(canvas, file, state, stats, opts);
  state.last_run = Date.now();
  writeState(canvas, state);
  return changed;
}

/** Forget a transcript so the next ingest parses it from byte zero. */
export function resetIngestState(canvas: Canvas): void {
  const p = statePath(canvas);
  if (fs.existsSync(p)) fs.rmSync(p);
}

export interface Freshness {
  dir: string;
  exists: boolean;
  last_run: number | null;
  newest: number;
  changed_files: number;
  stale: boolean;
}

export function transcriptFreshness(canvas: Canvas, dir?: string): Freshness {
  const sessionsDir = dir ?? defaultTranscriptDir(canvas);
  const state = readState(canvas);
  const lastRun = state.last_run || null;
  const result: Freshness = {
    dir: sessionsDir,
    exists: fs.existsSync(sessionsDir),
    last_run: lastRun,
    newest: 0,
    changed_files: 0,
    stale: false,
  };
  if (!result.exists) return result;
  for (const f of fs.readdirSync(sessionsDir).filter((x) => x.endsWith(".jsonl"))) {
    const file = path.join(sessionsDir, f);
    const stat = fs.statSync(file);
    result.newest = Math.max(result.newest, stat.mtimeMs);
    // Compare each file against the state recorded when it was ingested.
    // A global last_run watermark is unreliable: NTFS stamps mtime lazily,
    // so a just-ingested file can look newer than the clock reading taken
    // during the same ingest.
    const known = state.files[file];
    if (!known) {
      result.changed_files++;
      continue;
    }
    if (stat.size > known.offset || stat.mtimeMs > known.mtime) {
      result.changed_files++;
    }
  }
  result.stale = result.changed_files > 0;
  return result;
}

function ingestFile(
  canvas: Canvas,
  file: string,
  state: IngestState,
  stats: IngestStats,
  opts: IngestOptions,
): boolean {
  const sessionId = path.basename(file, ".jsonl");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }

  let fsState = state.files[file];
  // A truncated or rewritten file invalidates the offset.
  if (!fsState || stat.size < fsState.offset || stat.mtimeMs < fsState.mtime) {
    fsState = state.files[file] = {
      offset: 0,
      mtime: 0,
      size: 0,
      turn: 0,
      last_intent: null,
      seen: [],
      usage: {},
      tools: [],
      tool_calls: {},
    };
  }
  if (stat.size === fsState.offset) {
    fsState.mtime = stat.mtimeMs;
    fsState.size = stat.size;
    return false;
  }

  const buffer = Buffer.alloc(stat.size - fsState.offset);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buffer, 0, buffer.length, fsState.offset);
  } finally {
    fs.closeSync(fd);
  }

  // Only consume complete lines; keep the trailing partial line for later.
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) return false;
  const consumed = lastNewline + 1;
  const chunk = buffer.subarray(0, consumed).toString("utf8");
  fsState.offset += consumed;

  const redact = opts.redact !== false;
  const seen = new Set(fsState.seen);
  const usage = new Map<string, UsageAccum>(
    Object.entries(fsState.usage).map(([k, v]) => [k, { ...v }]),
  );
  let lastIntent = fsState.last_intent;
  let turn = fsState.turn;
  let usageChanged = false;
  const toolSeen = new Set(fsState.tools ?? []);
  const toolCalls = new Map<string, number>(
    Object.entries(fsState.tool_calls ?? {}),
  );
  let toolsChanged = false;

  for (const line of chunk.split("\n")) {
    if (!line.trim()) continue;
    // Metadata records and tool outputs dominate transcript bytes but carry no
    // nodes or usage. Skip them before paying JSON.parse on megabytes of text.
    const head = line.length > 2048 ? line.slice(0, 2048) : line;
    if (head.startsWith('{"type":"')) {
      const type = head.slice(9, head.indexOf('"', 9));
      if (type !== "user" && type !== "assistant") continue;
    } else if (
      head.startsWith('{"parentUuid"') &&
      head.includes('"type":"user"') &&
      head.includes('"tool_result"')
    ) {
      continue;
    }
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.isMeta) continue;

    if (obj.type === "assistant" && obj.message?.usage) {
      const messageId = obj.message.id ?? obj.uuid;
      if (messageId && !seen.has(messageId)) {
        seen.add(messageId);
        usageChanged = true;
        const u = obj.message.usage;
        const model = String(obj.message.model ?? "unknown");
        const at = Date.parse(obj.timestamp ?? "") || Date.now();
        const entry = usage.get(model) ?? {
          calls: 0,
          toolCalls: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreate: 0,
          first: at,
          last: at,
        };
        entry.calls++;
        entry.input += Number(u.input_tokens ?? 0);
        entry.output += Number(u.output_tokens ?? 0);
        entry.cacheRead += Number(u.cache_read_input_tokens ?? 0);
        entry.cacheCreate += Number(u.cache_creation_input_tokens ?? 0);
        entry.first = Math.min(entry.first, at);
        entry.last = Math.max(entry.last, at);
        usage.set(model, entry);
        stats.usage_calls++;
        stats.usage_tokens +=
          Number(u.input_tokens ?? 0) +
          Number(u.output_tokens ?? 0) +
          Number(u.cache_read_input_tokens ?? 0) +
          Number(u.cache_creation_input_tokens ?? 0);
      }
    }

    // Tool blocks may arrive on their own line, separate from the usage line.
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const model = String(obj.message.model ?? "unknown");
      obj.message.content.forEach((block: any, index: number) => {
        if (block?.type !== "tool_use") return;
        const key = String(block.id ?? `${obj.message.id ?? obj.uuid}:${index}`);
        if (toolSeen.has(key)) return;
        toolSeen.add(key);
        toolCalls.set(model, (toolCalls.get(model) ?? 0) + 1);
        stats.usage_tool_calls++;
        toolsChanged = true;
      });
    }

    if (obj.type === "user") {
      let text = extractText(obj.message?.content);
      if (!text || text.startsWith("<") || isArtifact(text)) continue;
      turn++;
      // "继续" / "1" / "好的" carry no retrievable meaning. Keep them out of
      // the graph, but still advance the turn so ordering stays intact.
      if (isNoisePrompt(text)) continue;
      if (redact) text = redactSecrets(text);
      // uuid identifies the message; turn alone would collide across retries.
      const ref = `claude-code:${sessionId}:u:${obj.uuid ?? turn}`;
      const result = canvas.addNode({
        id: shortId(ref),
        type: "intent",
        title: titleOf(text),
        content: text,
        origin: "claude-code",
        surface: "cli",
        source_ref: ref,
        meta: { session_id: sessionId, turn },
      });
      result.created ? stats.nodes++ : stats.skipped++;

      if (lastIntent) {
        const edge = canvas.addEdge(lastIntent, result.node.id, "derived_from", {
          weight: 0.6,
          evidence: "same session, consecutive turns",
        });
        if (edge.created) stats.edges++;
      }
      lastIntent = result.node.id;
      continue;
    }

    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const textBlocks = obj.message.content.filter(
        (b: any) => b?.type === "text" && typeof b.text === "string",
      );
      if (textBlocks.length) {
        let text = textBlocks
          .map((b: any) => String(b.text).trim())
          .filter(Boolean)
          .join("\n\n");
        if (text && !text.startsWith("<") && !isNoiseOutput(text)) {
          if (redact) text = redactSecrets(text);
          // One node per assistant message; turn-based ids overwrite each other.
          const ref = `claude-code:${sessionId}:a:${obj.message.id ?? obj.uuid ?? turn}`;
          const result = canvas.addNode({
            id: shortId(ref),
            type: "ai_output",
            title: titleOf(text),
            content: text,
            summary: text.length > 800 ? summarize(text) : undefined,
            origin: "claude-code",
            surface: "cli",
            source_ref: ref,
            meta: { session_id: sessionId, turn },
          });
          result.created ? stats.nodes++ : stats.skipped++;
          if (lastIntent) {
            const edge = canvas.addEdge(lastIntent, result.node.id, "answers", {
              evidence: "assistant reply to turn",
            });
            if (edge.created) stats.edges++;
          }
        }
      }

      for (const block of obj.message.content) {
        if (block?.type !== "tool_use" || !block.input) continue;
        const p = block.input.file_path ?? block.input.path ?? block.input.notebook_path;
        if (typeof p === "string" && isInside(canvas.root, p)) {
          const abs = path.resolve(p);
          const rel = path.relative(canvas.root, abs) || abs;
          const fileId = shortId(`file:${abs}`);
          const result = canvas.addNode({
            id: fileId,
            type: "file",
            title: rel,
            content: "",
            origin: "claude-code",
            surface: "file",
            source_ref: abs,
            meta: { tool: block.name },
          });
          result.created ? stats.nodes++ : stats.skipped++;
          if (lastIntent) {
            const edge = canvas.addEdge(lastIntent, fileId, "used_in", {
              weight: 0.8,
              evidence: `tool ${block.name}`,
            });
            if (edge.created) stats.edges++;
          }
        }
      }
    }
  }

  if (usageChanged || toolsChanged) {
    for (const [model, entry] of usage) {
      entry.toolCalls = toolCalls.get(model) ?? 0;
      canvas.recordUsage({
        session_id: sessionId,
        origin: "claude-code",
        model,
        calls: entry.calls,
        tool_calls: entry.toolCalls,
        input_tokens: entry.input,
        output_tokens: entry.output,
        cache_read_tokens: entry.cacheRead,
        cache_creation_tokens: entry.cacheCreate,
        first_at: entry.first,
        last_at: entry.last,
      });
    }
  }

  fsState.mtime = stat.mtimeMs;
  fsState.size = stat.size;
  fsState.turn = turn;
  fsState.last_intent = lastIntent;
  fsState.seen = [...seen];
  fsState.usage = Object.fromEntries(usage);
  fsState.tools = [...toolSeen];
  fsState.tool_calls = Object.fromEntries(toolCalls);
  return true;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

// Pure navigation turns: no content to retrieve, but they still mark a turn.
const NOISE = /^(继续|好的|好|可以|嗯+|收到|明白|ok|okay|yes|no|sure|done|完成|停|停吧)[。.!！?？\s]*$/i;

function isNoisePrompt(text: string): boolean {
  const t = text.trim();
  return NOISE.test(t) || /^[1-9]$/.test(t);
}

function isNoiseOutput(text: string): boolean {
  const t = text.trim();
  return t.length < 3 || NOISE.test(t);
}

// Compaction summaries and interrupts are harness noise, not user intent.
function isArtifact(text: string): boolean {
  return /^(\[Request interrupted|This session is being continued|Caveat:|Base directory for this skill)/i.test(
    text.trim(),
  );
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export { sha };
