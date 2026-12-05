import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildBundleCached } from "../core/cache.js";
import { transcriptFreshness } from "../core/ingest.js";
import { maybeRedact } from "../core/scrub.js";
import { Canvas } from "../core/store.js";
import type { EdgeType, NodeType } from "../core/types.js";

const EDGE_TYPES = [
  "derived_from",
  "answers",
  "references",
  "used_in",
  "supersedes",
  "cross_ai_reference",
  "resumed_from",
  "similar_to",
] as const;

const NODE_TYPES = [
  "intent",
  "ai_output",
  "decision",
  "note",
  "file",
  "url",
  "app",
  "topic",
] as const;

export async function startMcpServer(root: string): Promise<void> {
  const canvas = new Canvas(root);
  const server = new McpServer({ name: "context-canvas", version: "0.4.1" });

  server.registerTool(
    "search_nodes",
    {
      title: "Search nodes",
      description:
        "Search the project context graph by keyword. Returns node ids, types, titles and origin.",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ query, limit }) => {
      const nodes = canvas.searchNodes(query, limit ?? 10);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              nodes.map((n) => ({
                id: n.id,
                type: n.type,
                title: n.title,
                origin: n.origin,
                salience: n.salience,
              })),
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_neighbors",
    {
      title: "Get neighbors",
      description:
        "Walk the graph from a node. Use this instead of searching again when you already know a related node.",
      inputSchema: {
        node_id: z.string(),
        hops: z.number().int().min(1).max(3).optional(),
      },
    },
    async ({ node_id, hops }) => {
      const maxHops = hops ?? 1;
      const seen = new Set<string>([node_id]);
      let frontier = [node_id];
      const out: any[] = [];
      for (let h = 0; h < maxHops; h++) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const nb of canvas.neighborsOf(id)) {
            if (seen.has(nb.id)) continue;
            seen.add(nb.id);
            next.push(nb.id);
            out.push({ hop: h + 1, ...nb });
          }
        }
        frontier = next;
      }
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    },
  );

  server.registerTool(
    "context_bundle",
    {
      title: "Build context bundle",
      description:
        "Return a precomputed markdown context pack for the current task. Prefer this over multiple searches. Set page_size to paginate; fetch later pages with page.",
      inputSchema: {
        query: z.string().describe("What the current task is about"),
        budget: z.number().int().min(1000).max(50000).optional(),
        page: z.number().int().min(1).optional().describe("1-based page number"),
        page_size: z
          .number()
          .int()
          .min(500)
          .max(20000)
          .optional()
          .describe("Characters per page; omit for one unpaginated pack"),
      },
    },
    async ({ query, budget, page, page_size }) => {
      const fresh = transcriptFreshness(canvas);
      const result = buildBundleCached(canvas, query, {
        budgetChars: budget ?? 8000,
        pageSize: page_size,
        page,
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
      return {
        content: [
          { type: "text", text: result.markdown },
          {
            type: "text",
            text:
              (result.pages > 1 ? `page ${result.page}/${result.pages} · ` : "") +
              `node_ids: ${result.nodeIds.join(",")}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "recent_nodes",
    {
      title: "Recent nodes",
      description: "The most recently used nodes; use this to resume a task.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ limit }) => {
      const nodes = canvas.recentNodes(limit ?? 15).map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        origin: n.origin,
        updated_at: n.updated_at,
      }));
      return { content: [{ type: "text", text: JSON.stringify(nodes, null, 2) }] };
    },
  );

  server.registerTool(
    "add_node",
    {
      title: "Add node",
      description:
        "Record a decision, note or AI output into the project graph. Link it to related nodes with link_nodes.",
      inputSchema: {
        title: z.string(),
        content: z.string(),
        type: z.enum(NODE_TYPES).optional(),
      },
    },
    async ({ title, content, type }) => {
      const result = canvas.addNode({
        type: (type ?? "note") as NodeType,
        title: maybeRedact(title),
        content: maybeRedact(content),
        origin: "agent",
        surface: "cli",
      });
      return {
        content: [
          {
            type: "text",
            text: `${result.created ? "added" : "exists"} node ${result.node.id}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "link_nodes",
    {
      title: "Link nodes",
      description: "Create a typed edge between two nodes. Evidence is required.",
      inputSchema: {
        from: z.string(),
        to: z.string(),
        type: z.enum(EDGE_TYPES).optional(),
        evidence: z.string(),
      },
    },
    async ({ from, to, type, evidence }) => {
      if (!canvas.nodeById(from) || !canvas.nodeById(to)) {
        return {
          content: [{ type: "text", text: "one or both nodes do not exist" }],
          isError: true,
        };
      }
      const result = canvas.addEdge(from, to, (type ?? "references") as EdgeType, {
        evidence,
        created_by: "agent",
      });
      return {
        content: [
          { type: "text", text: `${result.created ? "linked" : "exists"} ${result.edge.id}` },
        ],
      };
    },
  );

  server.registerTool(
    "project_status",
    { title: "Project status", description: "Node, edge and event counts.", inputSchema: {} },
    async () => {
      const c = canvas.counts();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ project: canvas.projectName, ...c }),
          },
        ],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`context-canvas MCP ready at ${canvas.root}`);
}
