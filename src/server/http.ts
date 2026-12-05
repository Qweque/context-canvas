import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBundle, estimateTokens } from "../core/bundle.js";
import { shortId } from "../core/events.js";
import { transcriptFreshness } from "../core/ingest.js";
import { buildResumePlan } from "../core/resume.js";
import { maybeRedact } from "../core/scrub.js";
import { summarize, titleOf } from "../core/summarize.js";
import { Canvas } from "../core/store.js";
import type { EdgeType, NodeType } from "../core/types.js";

interface ServerConfig {
  token: string;
  pair_code?: string;
  pair_expires?: number;
}

export interface ServeOptions {
  /** Print a one-time pairing code so the extension needs no copy-paste. */
  pair?: boolean;
}

const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIR_TTL_MS = 10 * 60_000;

function newPairCode(): string {
  const bytes = randomBytes(6);
  return Array.from(bytes, (b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join("");
}

export async function startHttpServer(
  root: string,
  port = 4173,
  opts: ServeOptions = {},
): Promise<string> {
  const canvas = new Canvas(root);
  const dir = path.join(canvas.root, ".canvas");
  const configPath = path.join(dir, "server.json");
  const config: ServerConfig = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : { token: randomBytes(24).toString("hex") };
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }
  if (opts.pair) {
    config.pair_code = newPairCode();
    config.pair_expires = Date.now() + PAIR_TTL_MS;
  }
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const saveConfig = () => fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  const webDir = fileURLToPath(new URL("../../web/", import.meta.url));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, x-ccanvas-token");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = fs.readFileSync(path.join(webDir, "canvas.html"));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
        return;
      }

      if (!url.pathname.startsWith("/api/")) {
        res.writeHead(404).end("not found");
        return;
      }

      // Pairing is the only unauthenticated API: a short-lived code trades for
      // the long-lived token, so the extension never asks users to copy it.
      if (req.method === "POST" && url.pathname === "/api/pair") {
        const body = await readJson(req);
        const code = String(body.code ?? "").trim().toUpperCase();
        const valid =
          !!config.pair_code &&
          !!config.pair_expires &&
          Date.now() <= config.pair_expires &&
          code === config.pair_code;
        if (!valid) {
          json(res, 401, { error: "invalid or expired pairing code" });
          return;
        }
        // One-time use.
        delete config.pair_code;
        delete config.pair_expires;
        saveConfig();
        json(res, 200, {
          token: config.token,
          project: canvas.projectName,
          root: canvas.root,
          port,
        });
        return;
      }

      const token = req.headers["x-ccanvas-token"] ?? url.searchParams.get("token");
      if (token !== config.token) {
        json(res, 401, { error: "invalid token" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const freshness = transcriptFreshness(canvas);
        json(res, 200, {
          project: canvas.projectName,
          root: canvas.root,
          ...canvas.counts(),
          ledger: canvas.ledgerStats(),
          freshness: {
            stale: freshness.stale,
            changed_files: freshness.changed_files,
            last_run: freshness.last_run,
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/graph") {
        const limit = Number(url.searchParams.get("limit") ?? 800);
        json(res, 200, canvas.graphData(limit));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/node") {
        const id = url.searchParams.get("id") ?? "";
        const node = canvas.nodeById(id);
        if (!node) {
          json(res, 404, { error: "not found" });
          return;
        }
        canvas.touch(id);
        json(res, 200, { ...node, neighbors: canvas.neighborsOf(id) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/bundle") {
        const query = url.searchParams.get("q") ?? "";
        const budget = Number(url.searchParams.get("budget") ?? 8000);
        const since = Number(url.searchParams.get("since") ?? 0) || undefined;
        const fresh = transcriptFreshness(canvas);
        const result = buildBundle(canvas, query, {
          budgetChars: budget,
          since,
          stale: fresh.stale
            ? { changed_files: fresh.changed_files, last_run: fresh.last_run }
            : undefined,
        });
        canvas.recordBundle({
          query,
          nodes: result.nodeIds.length,
          total_nodes: result.totalNodes,
          tokens: result.tokens,
          full_tokens: result.fullTokens,
        });
        json(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/resume") {
        json(res, 200, buildResumePlan(canvas));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/capture") {
        const body = await readJson(req);
        json(res, 200, captureWeb(canvas, body));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/node") {
        const body = await readJson(req);
        if (!body.title || !body.content) {
          json(res, 400, { error: "title and content are required" });
          return;
        }
        const result = canvas.addNode({
          type: (body.type as NodeType) ?? "note",
          title: maybeRedact(String(body.title)),
          content: maybeRedact(String(body.content)),
          origin: String(body.origin ?? "manual"),
          surface: "web",
        });
        json(res, 200, { id: result.node.id, created: result.created });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/link") {
        const body = await readJson(req);
        if (!body.from || !body.to) {
          json(res, 400, { error: "from and to are required" });
          return;
        }
        const result = canvas.addEdge(
          String(body.from),
          String(body.to),
          (body.type as EdgeType) ?? "references",
          { evidence: String(body.evidence ?? "manual"), created_by: "manual" },
        );
        json(res, 200, { id: result.edge.id, created: result.created });
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${port}/#token=${config.token}`;
  console.log(`canvas: ${url}`);
  console.log(`api:    http://127.0.0.1:${port}/api/status?token=${config.token}`);
  if (config.pair_code) {
    console.log(`pair:   ${config.pair_code}  (10 min, one-time; paste into the extension)`);
  }
  return url;
}

function captureWeb(canvas: Canvas, body: any): {
  nodes: number;
  edges: number;
  skipped: number;
  linked: number;
} {
  const origin = String(body.origin ?? "web");
  const conversation = String(body.conversation_id ?? shortId(JSON.stringify(body)));
  const turns: Array<{ role: string; text: string }> = Array.isArray(body.turns)
    ? body.turns
    : [];
  const injected: string[] = Array.isArray(body.last_bundle_nodes)
    ? body.last_bundle_nodes.filter((id: unknown) => typeof id === "string").slice(0, 8)
    : [];
  let nodes = 0;
  let edges = 0;
  let skipped = 0;
  let linked = 0;
  let lastUser: string | null = null;
  let lastReply: string | null = null;

  turns.forEach((turn, index) => {
    const text = maybeRedact(String(turn.text ?? "").trim());
    if (!text) return;
    if (turn.role === "user") {
      const ref = `web:${origin}:${conversation}:${index}:u`;
      const result = canvas.addNode({
        id: shortId(ref),
        type: "intent",
        title: titleOf(text),
        content: text,
        origin,
        surface: "web",
        source_ref: ref,
        meta: { conversation_id: conversation, turn: index },
      });
      result.created ? nodes++ : skipped++;
      lastUser = result.node.id;
    } else if (turn.role === "assistant") {
      const ref = `web:${origin}:${conversation}:${index}:a`;
      const result = canvas.addNode({
        id: shortId(ref),
        type: "ai_output",
        title: titleOf(text),
        content: text,
        summary: text.length > 1200 ? summarize(text) : undefined,
        origin,
        surface: "web",
        source_ref: ref,
        meta: { conversation_id: conversation, turn: index },
      });
      result.created ? nodes++ : skipped++;
      lastReply = result.node.id;
      if (lastUser) {
        const edge = canvas.addEdge(lastUser, result.node.id, "answers", {
          evidence: "web capture, same turn",
        });
        if (edge.created) edges++;
      }
    }
  });

  // Close the loop: a reply to an injected pack links back to its nodes.
  if (injected.length && lastReply) {
    for (const id of injected) {
      if (!canvas.nodeById(id)) continue;
      const edge = canvas.addEdge(lastReply, id, "cross_ai_reference", {
        evidence: "web reply to injected context pack",
      });
      if (edge.created) linked++;
    }
  }

  return { nodes, edges, skipped, linked };
}

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export { estimateTokens };
