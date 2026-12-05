export type NodeType =
  | "intent"
  | "ai_output"
  | "decision"
  | "note"
  | "file"
  | "url"
  | "app"
  | "topic";

export type EdgeType =
  | "derived_from"
  | "answers"
  | "references"
  | "used_in"
  | "supersedes"
  | "cross_ai_reference"
  | "resumed_from"
  | "similar_to";

export type Origin =
  | "claude-code"
  | "codex"
  | "chatgpt-web"
  | "claude-web"
  | "gemini-web"
  | "manual"
  | "agent";

export interface CanvasNode {
  id: string;
  type: NodeType;
  title: string;
  content: string;
  content_hash: string;
  origin: string;
  surface: "cli" | "web" | "file" | "url" | "app";
  source_ref?: string;
  summary?: string;
  salience: number;
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
  meta: Record<string, unknown>;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  weight: number;
  evidence?: string;
  created_by: "auto" | "manual" | "agent";
  created_at: number;
}

export interface BundleRecord {
  id: string;
  query: string;
  nodes: number;
  total_nodes: number;
  tokens: number;
  full_tokens: number;
  created_at: number;
  /** Which session received this bundle, when known (hook path). */
  session_id?: string;
}

export interface UsageRecord {
  session_id: string;
  origin: string;
  model: string;
  calls: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  first_at: number;
  last_at: number;
}

export type CtxEvent =
  | { kind: "node_upsert"; node: CanvasNode }
  | { kind: "edge_add"; edge: CanvasEdge }
  | { kind: "edge_remove"; edge_id: string }
  | { kind: "node_touch"; node_id: string; at: number }
  | { kind: "bundle_record"; record: BundleRecord }
  | { kind: "usage_record"; record: UsageRecord };

export interface Envelope {
  id: string;
  ts: number;
  lamport: number;
  device: string;
  event: CtxEvent;
}
