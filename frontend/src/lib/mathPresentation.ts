import katex from "katex";

export type MathToken = { source: string; display: boolean };

/** Tokenize math before Markdown; quoted code remains literal and citations stay intact. */
export function inlinePresentationParts(text: string): string[] {
  return text.split(/(\*\*[^*]+\*\*|(?<!\*)\*(?!\s|\*)[^*\n]+(?<!\s)\*(?!\*)|`[^`]+`|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<![\\$])\$(?!\$)(?:\\.|[^$\\\n])+(?<!\\)\$(?!\$)|\[\d+(?:\s*,\s*\d+)*\])/g);
}

export function mathToken(part: string): MathToken | null {
  let source: string;
  let display = false;
  if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) {
    source = part.slice(2, -2); display = true;
  } else if (part.startsWith("\\[") && part.endsWith("\\]")) {
    source = part.slice(2, -2); display = true;
  } else if (part.startsWith("\\(") && part.endsWith("\\)")) {
    source = part.slice(2, -2);
  } else if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
    source = part.slice(1, -1);
    // Ordinary prose mentioning multiple dollar prices is not a formula.
    if (!/\\[a-zA-Z]+|[_^=+*/×÷−]|^[a-zA-Z]$|^(?:Rp\s*)?[\d.,]+$/.test(source.trim())) return null;
  } else return null;
  return source.trim() ? { source: source.trim(), display } : null;
}

/** Keep multi-line display math together for the line-based Markdown renderer. */
export function prepareMathLines(content: string): string {
  return content.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g).map((part, index) =>
    index % 2 ? part : part.replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, value => value.replace(/\r?\n/g, " "))
  ).join("");
}

/** Only KaTeX-generated markup is injected. Never trust model HTML or share macros. */
export function renderMathMarkup(token: MathToken): string | null {
  if (token.source.length > 12000) return null;
  try {
    return katex.renderToString(token.source, {
      displayMode: token.display,
      output: "htmlAndMathml",
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxSize: 10,
      maxExpand: 1000,
      macros: {},
    });
  } catch {
    // A malformed expression must not crash or silently erase a response.
    return null;
  }
}
