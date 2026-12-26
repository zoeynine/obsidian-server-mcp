import { VaultPathError, type VaultPathSandbox } from "../path/vault-path.js";
import type { VaultMarkdownDocumentReader } from "../traversal/scan-vault-markdown.js";
import { referenceScopes, withReferenceScan } from "./reference-scan.js";
import { fragmentTarget, inScope, referenceAddress } from "./resolve-reference.js";
import { ReferenceQueryError, type ParsedReference, type ReferenceOccurrence, type ReferenceQueryInput,
  type ReferenceQueryResult, type ReferenceScope } from "./types.js";

export interface UnresolvedQueryInput extends Omit<ReferenceQueryInput, "target" | "resolutionScope"> {
  readonly direction: "unresolved";
  /** Defaults to the recursive Vault root, independently of the source scope. */
  readonly resolutionScope?: ReferenceScope;
}

type Source = ReferenceOccurrence["source"] & Pick<ParsedReference, "line" | "column" | "embed">;
interface MissingTarget {
  readonly target: string;
  readonly kind: "path" | "basename";
  readonly count: number;
  readonly sources: readonly Source[];
}
export interface UnresolvedQueryResult {
  readonly direction: "unresolved";
  readonly scope: ReferenceScope;
  readonly resolutionScope: ReferenceScope;
  readonly coverage: Omit<ReferenceQueryResult["coverage"], "entriesVisited" | "incomingOutsideScope">;
  readonly total: number;
  readonly unresolved: readonly MissingTarget[];
  readonly uncertain: { readonly ambiguous: number; readonly unknown: number; readonly unsupported: number };
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folded = (path: string) => path.normalize("NFC").toLowerCase();
type NonFiles = Map<string, "directory" | "symlink" | "other">;

/** Only exact visible file names resolve. A spelling collision can prevent a
 * missing-file claim, but never selects a candidate on the caller's behalf. */
function fileIndex(paths: ReadonlySet<string>, nonFiles: NonFiles) {
  const counts = new Map<string, number>();
  const spellings = new Set<string>(), names = new Set<string>();
  for (const path of paths) {
    const name = basename(path);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    spellings.add(folded(path));
    names.add(folded(name));
  }
  for (const path of nonFiles.keys()) names.add(basename(path));
  return { counts, spellings, names };
}

/** No candidate list, source text, display label or protected inventory counts
 * leave the scan. The only returned destinations are supported missing files. */
export async function queryUnresolvedReferences(sandbox: VaultPathSandbox, readDocument: VaultMarkdownDocumentReader,
  input: UnresolvedQueryInput): Promise<UnresolvedQueryResult> {
  if (input?.direction !== "unresolved" || "target" in input || "source" in input) {
    throw new ReferenceQueryError("invalid_input", "unresolved");
  }
  const { scope, resolutionScope } = referenceScopes(sandbox, input, { directory: "", recursive: true });
  const whole = resolutionScope.directory === "" && resolutionScope.recursive;
  const nonFiles: NonFiles = new Map();
  // A symlink might hide a directory. Do not follow it to learn which names it contains.
  let canExcludeBasename = whole && !sandbox.hasProtectedPaths;
  return withReferenceScan(sandbox, readDocument, { ...input, scope, resolutionScope }, async scan => {
    const { counts, spellings, names } = fileIndex(scan.paths, nonFiles);
    const groups = new Map<string, { target: string; kind: MissingTarget["kind"]; sources: Source[] }>();
    const uncertain = { ambiguous: 0, unknown: 0, unsupported: 0 };
    let total = 0;
    for await (const { document, link } of scan.links()) {
      if (link.syntax !== "wikilink") continue;
      const address = referenceAddress(link, document.path);
      if (!address) continue;
      if ("status" in address || !link.href || link.href.endsWith("#") ||
          !fragmentTarget(address.path, address.fragment)) {
        uncertain.unsupported++;
        continue;
      }
      const { path, short } = address;
      try { sandbox.parse(path); }
      catch (error) {
        if (!(error instanceof VaultPathError)) throw error;
        uncertain.unsupported++;
        continue;
      }
      const key = folded(path);
      if (short) {
        const matches = counts.get(path) ?? 0;
        if (matches > 1) { uncertain.ambiguous++; continue; }
        if (!whole) { uncertain.unknown++; continue; }
        if (matches === 1) continue;
        if (!canExcludeBasename || names.has(key) || names.has(key + ".md")) {
          uncertain.unknown++;
          continue;
        }
      } else {
        if (!inScope(path, resolutionScope)) { uncertain.unknown++; continue; }
        if (scan.paths.has(path)) continue;
        if (nonFiles.has(key) || blockedParent(key, resolutionScope, nonFiles, spellings)) {
          uncertain.unsupported++;
          continue;
        }
        if (spellings.has(key) || spellings.has(key + ".md")) { uncertain.unknown++; continue; }
      }
      const kind = short ? "basename" : "path";
      const id = kind + ":" + path;
      const source = { path: document.path, version: document.version, versionGuard: document.versionGuard,
        line: link.line, column: link.column, embed: link.embed };
      const group = groups.get(id);
      scan.record(source, group ? undefined : path);
      if (group) group.sources.push(source);
      else groups.set(id, { target: path, kind, sources: [source] });
      total++;
    }
    const coverage = scan.coverage();
    coverage.excluded.push("markdown_links", "heading_and_block_validation");
    return { direction: "unresolved", scope, resolutionScope, coverage, total, uncertain,
      unresolved: [...groups.values()].map(group => ({ ...group, count: group.sources.length })) };
  }, (path, kind) => {
    if (kind === "symlink") canExcludeBasename = false;
    const key = folded(path);
    if (kind !== "directory" || !nonFiles.has(key)) nonFiles.set(key, kind);
  });
}

/** Stop at the first missing parent. Only inventoried directories can have
 * descendants in this scope. Never follow a symlink to check a destination. */
function blockedParent(path: string, scope: ReferenceScope, nonFiles: NonFiles, files: ReadonlySet<string>): boolean {
  const start = scope.directory ? folded(scope.directory).length + 1 : 0;
  for (let i = path.indexOf("/", start); i >= 0; i = path.indexOf("/", i + 1)) {
    const parent = path.slice(0, i);
    const kind = nonFiles.get(parent);
    if (kind !== "directory") return kind !== undefined || files.has(parent);
  }
  return false;
}
