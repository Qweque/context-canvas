# Releasing

The repository is not published by the release script. Publishing is a separate,
explicit step; do not run it without the owner's approval.

## Before publishing

1. Move the `CHANGELOG.md` notes into a dated version section.
2. Bump the version in **all** of:
   - `package.json`
   - `.claude-plugin/plugin.json`
   - `.claude-plugin/marketplace.json` (`plugins[0].version`)
   - `src/mcp/server.ts` (`new McpServer({ ..., version })`)
3. Run the release gate:

   ```bash
   npm run release:check
   ```

   It checks version agreement, builds, runs the 45 tests, runs the offline
   retrieval and gate checks, and shows the `npm pack` contents. It does not
   publish, commit, tag or push.

4. Optional, if the Claude Code CLI is available:

   ```bash
   claude plugin validate .
   ```

## Publish

```bash
npm publish --access public
git tag vX.Y.Z
git push --tags
```

Create a GitHub release from the matching `CHANGELOG.md` section.

## Smoke test

In an empty directory with no checkout:

```bash
npx context-canvas@X.Y.Z doctor
npx context-canvas@X.Y.Z init --name smoke
npx context-canvas@X.Y.Z note "smoke" "installed from npm"
npx context-canvas@X.Y.Z bundle "smoke" --lang en
```

Then install the plugin in Claude Code:

```bash
/plugin marketplace add <github-owner>/context-canvas
/plugin install context-canvas@context-canvas
```

After the npm publish, the plugin's hook wrapper can fall back to
`npx context-canvas@latest` when no local build exists. Before that, a GitHub
install still needs `npm install && npm run build` because `better-sqlite3` is a
native module.

## Checklist

- [ ] Version matches in all four files
- [ ] `npm run release:check` passes
- [ ] `npm pack --dry-run` includes `dist`, `plugin`, `hooks`, commands, skills,
      the extension, docs and both READMEs; excludes `dist/test`
- [ ] `npx context-canvas@X.Y.Z doctor` works in an empty directory
- [ ] Plugin installs and the first prompt does not print an empty pack
- [ ] CHANGELOG and GitHub release describe the same changes
