# Disclaimer

`context-canvas` is an independent open-source project. It is **not affiliated
with, endorsed by, or sponsored by Anthropic, OpenAI, Google, or any AI model or
service provider**. Product names and trademarks belong to their respective
owners.

## No warranty

The software is provided **"as is"**, without warranty of any kind, express or
implied, including but not limited to the warranties of merchantability, fitness
for a particular purpose and non-infringement. See [LICENSE](LICENSE) (MIT).

You are responsible for how you use it, the data you put into it, and the model
or API costs you incur.

## Your data

- Conversation text, notes and rendered packs are stored locally under
  `.canvas/` in the project directory. `.canvas/` is ignored by git by default.
- Secret redaction is **best-effort, not a security boundary**. Do not rely on it
  to remove credentials. Keep `.canvas/`, `~/.ccanvas/` and any synced copy as
  private as the original conversations.
- Sync is opt-in. If you sync or publish `.canvas/`, you are responsible for what
  it contains and who can read it.
- There is no telemetry. The HTTP server listens on `127.0.0.1`. Network access
  is limited to the model you already use and package installation.

## Model usage and savings

A context pack spends tokens. Savings depend on the task: they are real when the
answer lives in conversation history, and they can be zero or negative when the
answer is one search away. The benchmarks in this repository are single-machine
examples, not a promise of a particular saving. Monitor your own usage.

## Third-party surfaces

The browser extension reads and writes pages on ChatGPT, Claude and Gemini. Those
interfaces change without notice, and using automation may be restricted by their
terms. Use it at your own risk and comply with the terms of the services you use.

## No professional advice

Nothing in this project is legal, security, financial or professional advice.
