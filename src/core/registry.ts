import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ProjectEntry {
  root: string;
  name: string;
  registered_at: number;
  last_seen: number;
}

export interface ProjectSummary extends ProjectEntry {
  exists: boolean;
  nodes: number | null;
  last_event_at: number | null;
}

function registryDir(): string {
  return process.env.CCANVAS_HOME ?? path.join(os.homedir(), ".ccanvas");
}

function registryPath(): string {
  return path.join(registryDir(), "projects.json");
}

function read(): { version: 1; projects: ProjectEntry[] } {
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath(), "utf8"));
    if (parsed?.projects && Array.isArray(parsed.projects)) return parsed;
  } catch {
    // First run: no registry yet.
  }
  return { version: 1, projects: [] };
}

function write(data: { version: 1; projects: ProjectEntry[] }): void {
  fs.mkdirSync(registryDir(), { recursive: true });
  const p = registryPath();
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
}

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// Remember every project so `ccanvas home` can list them across directories.
export function registerProject(root: string, name?: string): void {
  const abs = path.resolve(root);
  const data = read();
  const now = Date.now();
  const existing = data.projects.find((p) => samePath(p.root, abs));
  if (existing) {
    existing.last_seen = now;
    if (name) existing.name = name;
  } else {
    data.projects.push({
      root: abs,
      name: name ?? projectName(abs) ?? path.basename(abs),
      registered_at: now,
      last_seen: now,
    });
  }
  write(data);
}

function projectName(root: string): string | null {
  try {
    const meta = JSON.parse(
      fs.readFileSync(path.join(root, ".canvas", "canvas.json"), "utf8"),
    );
    return typeof meta.name === "string" ? meta.name : null;
  } catch {
    return null;
  }
}

function lastEventAt(root: string): number | null {
  const dir = path.join(root, ".canvas", "events");
  try {
    let newest: number | null = null;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const stat = fs.statSync(path.join(dir, f));
      newest = Math.max(newest ?? 0, stat.mtimeMs);
    }
    return newest;
  } catch {
    return null;
  }
}

function nodeCount(root: string): number | null {
  const dbPath = path.join(root, ".canvas", "canvas.db");
  if (!fs.existsSync(dbPath)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return (db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as any).c;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function listProjects(): ProjectSummary[] {
  const data = read();
  return data.projects
    .map((entry) => {
      const exists = fs.existsSync(path.join(entry.root, ".canvas", "canvas.json"));
      return {
        ...entry,
        name: exists ? projectName(entry.root) ?? entry.name : entry.name,
        exists,
        nodes: exists ? nodeCount(entry.root) : null,
        last_event_at: exists ? lastEventAt(entry.root) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.last_event_at ?? b.last_seen) - (a.last_event_at ?? a.last_seen),
    );
}

export function registryFile(): string {
  return registryPath();
}
