#!/usr/bin/env node
// Plugin hook entry. Finds a usable CLI and forwards the hook payload.
// Never fails loudly: a broken canvas must not break the user's session.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const payload = fs.readFileSync(0);
const extra = process.argv.slice(2);

let event = "";
try {
  event = String(JSON.parse(payload.toString("utf8")).hook_event_name ?? "");
} catch {
  // Leave event empty; the CLI will ignore unknown payloads.
}

const args = ["hook", "--auto-init"];
// Default is auto: the CLI judges the first prompt and only then injects.
// CCANVAS_INJECT=1 restores the unconditional warm-start pack; 0 disables.
if (event === "SessionStart" && process.env.CCANVAS_INJECT === "1") args.push("--inject");
if (event === "UserPromptSubmit" && process.env.CCANVAS_INJECT_PROMPT === "1") {
  args.push("--inject");
}
args.push(...extra);

const local = path.join(pluginRoot, "dist", "cli", "index.js");
const attempts = [];
if (process.env.CCANVAS_BIN) {
  const bin = process.env.CCANVAS_BIN;
  attempts.push(
    /\.(?:mjs|cjs|js)$/i.test(bin)
      ? [process.execPath, [bin, ...args]]
      : [bin, args],
  );
}
if (fs.existsSync(local)) attempts.push([process.execPath, [local, ...args]]);
attempts.push(["ccanvas", args]);
// Never run a different npm package that happens to share the name. A publish
// under a unique name can opt in with CCANVAS_NPX_SPEC.
const npxSpec = process.env.CCANVAS_NPX_SPEC;
if (npxSpec) attempts.push(["npx", ["-y", npxSpec, ...args], true]);

run(0);

function run(index) {
  const attempt = attempts[index];
  if (!attempt) process.exit(0);
  const [cmd, argv, shell] = attempt;
  const child = spawn(cmd, argv, {
    stdio: ["pipe", "inherit", "inherit"],
    env: process.env,
    shell: shell === true,
  });
  let started = false;
  let settled = false;
  const next = () => {
    if (settled) return;
    settled = true;
    run(index + 1);
  };
  child.on("spawn", () => {
    started = true;
    child.stdin.end(payload);
  });
  child.on("error", next);
  child.on("close", (code) => {
    // A real command ran but failed: do not retry (avoids double output).
    if (started) process.exit(code ?? 0);
    next();
  });
}
