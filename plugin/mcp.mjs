#!/usr/bin/env node
// Plugin MCP entry: prefer the built local CLI, then a global install, then npx.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const local = path.join(pluginRoot, "dist", "cli", "index.js");

const attempts = [];
if (process.env.CCANVAS_BIN) {
  const bin = process.env.CCANVAS_BIN;
  attempts.push(
    /\.(?:mjs|cjs|js)$/i.test(bin)
      ? [process.execPath, [bin, "mcp"]]
      : [bin, ["mcp"]],
  );
}
if (fs.existsSync(local)) attempts.push([process.execPath, [local, "mcp"]]);
attempts.push(["ccanvas", ["mcp"]]);
// Never run a different npm package that happens to share the name.
const npxSpec = process.env.CCANVAS_NPX_SPEC;
if (npxSpec) attempts.push(["npx", ["-y", npxSpec, "mcp"], true]);

run(0);

function run(index) {
  const attempt = attempts[index];
  if (!attempt) process.exit(1);
  const [cmd, argv, shell] = attempt;
  let started = false;
  let settled = false;
  const next = () => {
    if (settled) return;
    settled = true;
    run(index + 1);
  };
  const child = spawn(cmd, argv, {
    stdio: "inherit",
    env: process.env,
    shell: shell === true && process.platform === "win32",
  });
  child.on("spawn", () => {
    started = true;
  });
  child.on("error", next);
  child.on("close", (code) => {
    if (started) process.exit(code ?? 0);
    next();
  });
}
