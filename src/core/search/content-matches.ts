import { frontmatterRegion, withoutBom } from "../document/note-json.js";

export const MAX_MATCH_LINES = 3;
export const MAX_MATCH_TEXT_LENGTH = 120;

interface ContentMatch {
  readonly line: number;
  readonly text: string;
  readonly truncated?: true;
}

export interface ContentMatches {
  readonly matches: readonly ContentMatch[];
  readonly moreLines?: true;
}

// JsonLogic treats multi-key objects as data. Never infer a hit from a
// subexpression, a computed string, or an unrelated truthy result.
export function literalContentNeedle(query: unknown): string | undefined {
  function operand(value: unknown, key: string): unknown {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key) ||
        Object.keys(value).length !== 1) return undefined;
    return (value as Record<string, unknown>)[key];
  }
  const args = operand(query, "in");
  if (!Array.isArray(args) || args.length !== 2) return undefined;
  const [needle, field] = args;
  const variable = operand(field, "var");
  // A direct var may specify a default. Every NoteJson has its own content.
  const key = Array.isArray(variable) ? variable[0] : variable;
  if (key !== "content" || typeof needle !== "string" || !needle.trim() || /[\r\n]/u.test(needle)) return undefined;
  return needle;
}

/** Run only after the worker confirms a literal hit on this exact source.
 * The query sees the entire file. Evidence starts after YAML, while line
 * numbers still count the header. No line array or per-occurrence index. */
export function contentMatches(content: string, needle: string): ContentMatches | undefined {
  const source = withoutBom(content);
  let hit = source.indexOf(needle, frontmatterRegion(source)?.bodyStart ?? 0);
  if (hit < 0) return undefined;

  const matches: ContentMatch[] = [];
  const breaks = /\r\n?|\n/gu;
  for (let line = 1; hit >= 0; line++) {
    const start = breaks.lastIndex;
    const next = breaks.exec(source);
    if (next && next.index < hit) continue;
    matches.push({ line, ...excerpt(source, start, next?.index ?? source.length, hit, needle.length) });
    if (!next) break;
    // Skip all other occurrences on this line, including overlapping ones.
    hit = source.indexOf(needle, breaks.lastIndex);
    if (matches.length === MAX_MATCH_LINES && hit >= 0) return { matches, moreLines: true };
  }
  return { matches };
}

function excerpt(source: string, start: number, end: number, hit: number, length: number) {
  if (end - start <= MAX_MATCH_TEXT_LENGTH) return { text: source.slice(start, end) };
  const left = Math.max(0, Math.floor((MAX_MATCH_TEXT_LENGTH - length) / 2));
  let from = Math.max(start, Math.min(hit - left, end - MAX_MATCH_TEXT_LENGTH));
  let to = from + MAX_MATCH_TEXT_LENGTH;
  // Move split surrogate pairs outside the window. Never decorate source text.
  if (/[\uDC00-\uDFFF]/u.test(source[from]!)) from++;
  if (/[\uD800-\uDBFF]/u.test(source[to - 1]!)) to--;
  return { text: source.slice(from, to), truncated: true as const };
}
