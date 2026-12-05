import { execFile } from "node:child_process";
import { buildBundle } from "./bundle.js";
import { isLowSignal } from "./summarize.js";
import type { Canvas } from "./store.js";
import type { CanvasNode } from "./types.js";

export interface ResumePlan {
  project: string;
  task?: { id: string; title: string; origin: string; updated_at: number };
  recent: CanvasNode[];
  files: string[];
  urls: string[];
  apps: string[];
  bundle: string;
  bundleTokens: number;
  bundleNodes: number;
}

// Warm start: rebuild the working set from the last activity, not from zero.
export function buildResumePlan(canvas: Canvas, limit = 10): ResumePlan {
  const recent = canvas.recentNodes(limit * 3);
  // "继续" / "停吧" are prompts but not tasks; skip them when naming the task.
  const taskNode = recent.find(
    (n) => n.type === "intent" && !isLowSignal(n.title, n.content),
  );
  const files = unique(
    recent.filter((n) => n.type === "file").map((n) => n.source_ref ?? n.title),
  );
  const urls = unique(
    recent.filter((n) => n.type === "url").map((n) => n.source_ref ?? n.title),
  );
  const apps = unique(
    recent.filter((n) => n.type === "app").map((n) => n.source_ref ?? n.title),
  );
  const bundle = buildBundle(canvas, taskNode?.title ?? "", { budgetChars: 4000 });

  return {
    project: canvas.projectName,
    task: taskNode
      ? {
          id: taskNode.id,
          title: taskNode.title,
          origin: taskNode.origin,
          updated_at: taskNode.updated_at,
        }
      : undefined,
    recent: recent.slice(0, limit),
    files: files.slice(0, limit),
    urls: urls.slice(0, limit),
    apps: apps.slice(0, limit),
    bundle: bundle.markdown,
    bundleTokens: bundle.tokens,
    bundleNodes: bundle.nodeIds.length,
  };
}

export function openTarget(target: string): void {
  if (process.platform === "win32") {
    execFile("cmd", ["/c", "start", "", target], { windowsHide: true });
  } else if (process.platform === "darwin") {
    execFile("open", [target]);
  } else {
    execFile("xdg-open", [target]);
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
