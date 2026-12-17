/**
 * Normalizes LaTeX `\[...\]` and `\(...\)` math delimiters to `$$...$$` and
 * `$...$` outside fenced code blocks and inline code spans so `remark-math` +
 * `rehype-katex` renders all four standard KaTeX delimiters cleanly.
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (!markdown.includes("\\(") && !markdown.includes("\\[")) {
    return markdown;
  }
  const len = markdown.length;
  let out = "";
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    // Skip fenced code blocks (``` or ~~~) verbatim
    if (atLineStart) {
      let ws = i;
      while (ws < len && (markdown[ws] === " " || markdown[ws] === "\t")) ws++;
      const ch = markdown[ws];
      if (ch === "`" || ch === "~") {
        let run = ws;
        while (run < len && markdown[run] === ch) run++;
        const fenceLen = run - ws;
        if (fenceLen >= 3) {
          const fence = ch.repeat(fenceLen);
          let nl = markdown.indexOf("\n", run);
          if (nl === -1) {
            out += markdown.slice(i);
            break;
          }
          let scan = nl + 1;
          let endPos = len;
          while (scan <= len) {
            const nextNl = markdown.indexOf("\n", scan);
            const lineEnd = nextNl === -1 ? len : nextNl;
            const trimmed = markdown.slice(scan, lineEnd).trim();
            if (
              trimmed.length >= fenceLen &&
              trimmed.startsWith(fence) &&
              /^[`~]+$/.test(trimmed)
            ) {
              endPos = nextNl === -1 ? len : nextNl + 1;
              break;
            }
            if (nextNl === -1) break;
            scan = nextNl + 1;
          }
          out += markdown.slice(i, endPos);
          i = endPos;
          atLineStart = true;
          continue;
        }
      }
    }

    const ch = markdown[i]!;
    // Skip inline code spans verbatim
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < len && markdown[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const close = markdown.indexOf(delim, i + ticks);
      if (close !== -1) {
        out += markdown.slice(i, close + ticks);
        i = close + ticks;
        atLineStart = false;
        continue;
      }
    }

    if (ch === "\\" && i + 1 < len) {
      const next = markdown[i + 1]!;
      if (next === "(") {
        const close = markdown.indexOf("\\)", i + 2);
        if (close !== -1 && !markdown.slice(i + 2, close).includes("\n\n")) {
          const inner = markdown.slice(i + 2, close).trim();
          if (inner.length > 0) {
            out += `$${inner}$`;
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      } else if (next === "[") {
        const close = markdown.indexOf("\\]", i + 2);
        if (close !== -1) {
          const inner = markdown.slice(i + 2, close).trim();
          if (inner.length > 0) {
            out += `\n$$\n${inner}\n$$\n`;
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      }
    }

    out += ch;
    atLineStart = ch === "\n";
    i++;
  }
  return out;
}
