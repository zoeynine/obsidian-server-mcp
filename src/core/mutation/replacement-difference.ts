/** Source positions are one-based. Columns count UTF-16 units. */
export interface ReplacementDifference {
  readonly line: number;
  readonly column: number;
  readonly provided: string;
  readonly actual: string;
}

function location(source: string, offset: number) {
  let line = 1, start = 0;
  for (let i = 0; i < offset; i++) {
    if (source[i] === "\r" && source[i + 1] === "\n") continue;
    if (source[i] === "\r" || source[i] === "\n") {
      line++;
      start = i + 1;
    }
  }
  return { line, column: offset - start + 1 };
}

function characterAt(text: string, index: number): string {
  const point = text.codePointAt(index);
  return point === undefined ? "" : String.fromCodePoint(point);
}

/** Called only after zero exact matches. A single Unicode character edit
 * leaves at least one half unchanged. Locate those halves literally, then
 * check the rest exactly. Bound the work under the mutation lock and discard
 * all candidates when the budget runs out. */
export function replacementDifference(source: string, old: string): ReplacementDifference | "ambiguous" | undefined {
  if (old.length > 8192 || [...old.trim()].length < 6) return undefined;
  const points = [...old];
  const middle = points.slice(0, Math.floor(points.length / 2)).join("").length;
  const starts = new Set<number>();
  for (const [half, base] of [[old.slice(0, middle), 0], [old.slice(middle), middle]] as const) {
    for (let hit = source.indexOf(half); hit !== -1; hit = source.indexOf(half, hit + 1)) {
      // An edit before the second half can shift its start by 0, 1 or 2 UTF-16 units.
      const shift = base === 0 ? 0 : 2;
      for (let i = hit - base - shift; i <= hit - base + shift; i++) {
        if (i >= 0 && i + old.length - 2 <= source.length) starts.add(i);
      }
      if (starts.size > 256) return undefined;
    }
  }
  let candidate: { offset: number; index: number; removed: string; added: string } | undefined;
  for (const start of starts) {
    let i = 0;
    while (i < old.length && source[start + i] === old[i]) i++;
    // A difference between two supplementary characters can share a high surrogate.
    if (i > 0 && /[\uD800-\uDBFF]/u.test(old[i - 1]!)) i--;
    if (i === 0 && start > 0 && !/[\r\n]/u.test(source[start - 1]!)) continue;
    const offset = start + i;
    const expected = characterAt(old, i), found = characterAt(source, offset);
    const edits: [string, string][] = [[expected, ""]];
    if (found) edits.push(["", found], [expected, found]);
    for (const [removed, added] of edits) {
      const tail = old.slice(i + removed.length);
      const rest = offset + added.length;
      if (!source.startsWith(tail, rest)) continue;
      // At an open edge, do not invent a substitution from an adjacent character.
      if ((i === 0 || !tail) && /[\r\n]/u.test(added)) continue;
      if (!tail && rest < source.length && !/[\r\n]/u.test(source[rest]!)) continue;
      if (candidate) return "ambiguous";
      candidate = { offset, index: i, removed, added };
    }
  }
  if (!candidate) return undefined;
  const { offset, index, removed, added } = candidate;
  const before = [...old.slice(0, index)].slice(-16).join("");
  const after = [...old.slice(index + removed.length)].slice(0, 16).join("");
  return { ...location(source, offset), provided: before + removed + after, actual: before + added + after };
}
