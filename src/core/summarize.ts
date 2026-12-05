// Extractive summary without a model: score lines, skip fences, keep the
// sentences that carry claims rather than headings with no body.
const MAX_CHARS = 480;

export function summarize(text: string, maxChars = MAX_CHARS): string {
  const cleaned = stripFences(text);
  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length <= 2) return truncate(cleaned.trim(), maxChars);

  const scored = lines.map((line, index) => ({
    line,
    index,
    score: scoreLine(line, index, lines.length),
  }));

  const picked = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .sort((a, b) => a.index - b.index)
    .map((s) => s.line);

  const body = picked.length >= 2 ? picked : lines.slice(0, 3);
  return truncate(body.join("\n"), maxChars);
}

function scoreLine(line: string, index: number, total: number): number {
  let score = 0;
  const length = line.length;

  // Short lines are usually headings or labels; a heading without body is noise.
  if (length < 8) return 0;
  if (/^#{1,6}\s/.test(line)) return length > 16 ? 1 : 0;
  if (/^[-*]\s/.test(line) || /^\d+[.)]\s/.test(line)) score += 2;
  if (/^(决定|结论|注意|问题|方案|因此|所以|Note|Decision|TL;DR)/i.test(line)) score += 3;
  // Claims with numbers, paths or identifiers are the useful part.
  if (/[`\/\\]|\d{2,}|\.(ts|js|md|json|py)\b/.test(line)) score += 2;
  // Penalize pure filler.
  if (/^(好|嗯|可以|明白|收到|OK|Sure)[。.!！]?$/i.test(line)) score -= 5;
  if (/^[1-9]$/.test(line)) score -= 5;
  // Earlier lines are more likely to state the point.
  score += Math.max(0, 2 - index * 0.1);
  if (total <= 4) score += 1;
  return score;
}

// A heading states the point better than an opening filler sentence. Strip
// Markdown noise so titles read cleanly in a pack or the canvas UI.
export function titleOf(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim());
  const heading = lines.find((l) => /^#{1,4}\s+/.test(l.trim()));
  const raw = heading ? heading.replace(/^#{1,4}\s+/, "") : lines[0] ?? text;
  const clean = raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*[>]+\s*/, "")
    .replace(/\*\*|__|`|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const title = clean || raw.trim();
  return title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title;
}

// Remove fenced code so summaries do not become empty ``` pairs.
function stripFences(text: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      // Keep a hint that code was here, but only once.
      if (out.length && out[out.length - 1] !== "[代码]") out.push("[代码]");
      continue;
    }
    out.push(line);
  }
  // Inline fences can survive on a single line; they carry no text.
  return out.join("\n").replace(/```[a-z]*/gi, "[代码]");
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + "…";
}

// Is a node worth putting in a context pack at all?
export function isLowSignal(title: string, content: string): boolean {
  const text = (title + " " + content).trim();
  // Short but real intents ("修复登录") should survive; only junk goes.
  if (text.length < 8) return true;
  if (/^[1-9]$/.test(title.trim())) return true;
  // Pure navigation or acknowledgement turns.
  if (
    /^(继续|好的|可以|嗯|1|2|3|ok|yes|no|做的怎么样了|怎么样了)[。.!！?？]?$/i.test(
      title.trim(),
    )
  ) {
    return true;
  }
  // Transcript artifacts, not user intent.
  if (/^(\[Request interrupted|This session is being continued|Caveat:|<system-reminder>)/i.test(text)) {
    return true;
  }
  return false;
}
