import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CtxEvent, Envelope } from "./types.js";

export function sha(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function shortId(input: string): string {
  return sha(input).slice(0, 16);
}

// Append-only log. One JSONL file per device; any file sync (git, Syncthing,
// OneDrive) merges them by union because every line carries a uuid.
export class EventLog {
  private dir: string;
  private device: string;

  constructor(dir: string, device: string) {
    this.dir = dir;
    this.device = device;
    fs.mkdirSync(dir, { recursive: true });
  }

  append(event: CtxEvent, lamport: number): Envelope {
    const env: Envelope = {
      id: randomUUID(),
      ts: Date.now(),
      lamport,
      device: this.device,
      event,
    };
    fs.appendFileSync(
      path.join(this.dir, `${this.device}.jsonl`),
      JSON.stringify(env) + "\n",
    );
    return env;
  }

  readAll(): Envelope[] {
    const out: Envelope[] = [];
    if (!fs.existsSync(this.dir)) return out;
    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const raw = fs.readFileSync(path.join(this.dir, file), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as Envelope);
        } catch {
          // torn line from a concurrent writer; ignore and re-read next sync
        }
      }
    }
    return out;
  }

  static readSorted(all: Envelope[]): Envelope[] {
    const seen = new Set<string>();
    const unique: Envelope[] = [];
    for (const env of all) {
      if (seen.has(env.id)) continue;
      seen.add(env.id);
      unique.push(env);
    }
    unique.sort((a, b) => a.lamport - b.lamport || (a.id < b.id ? -1 : 1));
    return unique;
  }
}
