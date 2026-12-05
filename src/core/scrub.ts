// Best-effort secret scrubbing for captured text. Not a security boundary:
// it catches common token shapes before they land in the event log.
const RULES: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  ],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}\b/g, "sk-ant-[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "sk-[REDACTED]"],
  [/\b(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{20,}\b/g, "gh_[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "xox[REDACTED]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED]"],
  [/([?&](?:token|key|secret|access_token|api_key)=)[^&\s"'`]+/gi, "$1[REDACTED]"],
  [/\b(password|passwd|secret)(\s*[:=]\s*)\S{6,}/gi, "$1$2[REDACTED]"],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement as string);
  }
  return out;
}

export function maybeRedact(text: string): string {
  return process.env.CCANVAS_NO_REDACT === "1" ? text : redactSecrets(text);
}
