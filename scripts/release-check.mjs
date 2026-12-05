#!/usr/bin/env node
// Release gate: version consistency, build, tests, deterministic checks and a
// pack dry-run. It never publishes or pushes.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const versions = {
  "package.json": JSON.parse(read("package.json")).version,
  ".claude-plugin/plugin.json": JSON.parse(read(".claude-plugin/plugin.json")).version,
  ".claude-plugin/marketplace.json": JSON.parse(read(".claude-plugin/marketplace.json"))
    .plugins[0].version,
  "src/mcp/server.ts": read("src/mcp/server.ts").match(
    /new McpServer\(\{[^}]*version:\s*"([^"]+)"/,
  )?.[1],
};

let failed = false;
const expected = versions["package.json"];
for (const [file, version] of Object.entries(versions)) {
  if (!version) {
    console.error(`missing version: ${file}`);
    failed = true;
  } else if (version !== expected) {
    console.error(`version mismatch: ${file} has ${version}, package.json has ${expected}`);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log(`versions agree: ${expected}`);

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (label, cmd, args, shell = false) => {
  console.log(`\n> ${label}`);
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell });
  if (result.error) console.error(result.error);
  if (result.status !== 0) {
    console.error(`failed: ${label}`);
    process.exit(result.status ?? 1);
  }
};

const nuxt = process.env.npm_execpath;
const runNpm = (label, args) =>
  nuxt
    ? run(label, process.execPath, [nuxt, ...args])
    : run(label, npm, args, process.platform === "win32");

runNpm("build", ["run", "build"]);
runNpm("tests", ["test"]);
run("offline retrieval check", process.execPath, [
  "dist/cli/index.js",
  "bench",
  "--offline",
]);
run("gate check", process.execPath, ["dist/cli/index.js", "gate-eval"]);
runNpm("package contents", ["pack", "--dry-run"]);

console.log(`
Release checks passed for ${expected}.

Next, after explicit approval:
  1. Bump the version everywhere and move CHANGELOG "Unreleased" notes into it.
  2. npm publish --access public
  3. git tag v${expected} && git push --tags
  4. GitHub release with the CHANGELOG section.
  5. Smoke test: npx context-canvas@${expected} doctor
`);
