# Security

## Reporting

Please do not open a public issue for a vulnerability. Use a private security
advisory on the repository hosting service, or contact the maintainers listed
there. Include the version, platform, and the smallest reproduction you can.

## What the tool stores

`context-canvas` is local-first. It parses AI transcripts and browser captures
into `.canvas/` as plain text and a rebuildable SQLite projection. The
`.canvas/cache/` directory holds rendered packs (which include conversation
content), and `.canvas/sessions/` holds node ids, token counts and watermarks,
not prompt text. All of `.canvas/` is covered by the same rule: `ccanvas init`
writes `.canvas/.gitignore` with `*` so it cannot be committed by accident;
syncing it is an explicit opt-in documented in the README.

Secret redaction runs before capture (`src/core/scrub.ts`): common API keys,
tokens, private-key blocks and `password=…` shapes are replaced. This is
best-effort, not a security boundary. `CCANVAS_NO_REDACT=1` disables it.

## Network exposure

- The HTTP API and canvas UI listen on `127.0.0.1` only.
- API requests need a token. Pairing codes are one-time and expire after ten
  minutes.
- Tokens are sent in headers or the URL fragment, never in query strings.
- There is no telemetry and no cloud service. The only network calls are the
  model requests you already make, plus npm when installing.

## Threat model

The tool assumes the local machine and the project directory are trusted. It does
not protect against a local attacker who can read `.canvas/`, `~/.ccanvas/` or
your shell history. Treat synced event logs as you would the original
conversations.

## Supported versions

Security fixes go to the latest published minor version. Before the first npm
release, use the current `main` branch and rebuild from source.
