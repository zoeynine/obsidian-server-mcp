import type { VaultDocumentReadResult } from "../file/read-vault-document.js";
import type { VaultPathSandbox } from "../path/vault-path.js";
import { collectVaultCandidates, type VaultMarkdownDocumentReader, type VaultMarkdownScanErrorFactory } from "../traversal/scan-vault-markdown.js";
import { ReferenceParser } from "./reference-parser.js";
import { inScope } from "./resolve-reference.js";
import { REFERENCE_LIMITS, ReferenceQueryError, type ReferenceQueryInput, type ReferenceScope,
  type ParsedReference, type ParsedReferences } from "./types.js";

type ScanInput = Omit<ReferenceQueryInput, "target">;
interface ReferenceScan {
  readonly paths: ReadonlySet<string>;
  readonly parser: ReferenceParser;
  read(path: string): Promise<VaultDocumentReadResult>;
  links(cached?: VaultDocumentReadResult, parsed?: ParsedReferences):
    AsyncIterable<{ document: VaultDocumentReadResult; link: ParsedReference }>;
  record(item: unknown, newTarget?: string): void;
  coverage(): { complete: true; atomicSnapshot: false; offsetUnit: "utf16"; positionBase: 1;
    sourcesScanned: number; bytesRead: number; excluded: string[] };
  readonly entriesVisited: number;
}

export function referenceScopes(sandbox: VaultPathSandbox, input: ScanInput, defaultResolution?: ReferenceScope) {
  const scope = validateScope(input?.scope, sandbox);
  const resolutionScope = validateScope(input.resolutionScope ?? defaultResolution ?? scope, sandbox);
  return { scope, resolutionScope };
}

function validateScope(value: ReferenceScope, sandbox: VaultPathSandbox): ReferenceScope {
  if (!value || typeof value.directory !== "string" || typeof value.recursive !== "boolean") throw new ReferenceQueryError("invalid_input", "scope");
  return { directory: sandbox.parse(value.directory, { allowRoot: true }), recursive: value.recursive };
}

/** Both bounded queries share one worker, a combined inventory/read budget and
 * a final directory recheck. The caller may recheck an explicit target first. */
export async function withReferenceScan<T>(sandbox: VaultPathSandbox, readDocument: VaultMarkdownDocumentReader,
  input: ScanInput & { resolutionScope: ReferenceScope }, run: (scan: ReferenceScan) => Promise<T>,
  onNonFile?: (path: string, kind: "directory" | "symlink" | "other") => void): Promise<T> {
  const { scope, resolutionScope } = input;
  const limits = Object.fromEntries(Object.entries(REFERENCE_LIMITS).map(([key, bound]) => {
    const value = input[key as keyof typeof REFERENCE_LIMITS] ?? bound.default;
    if (!Number.isInteger(value) || value < 1 || value > bound.max) throw new ReferenceQueryError("invalid_input", key);
    return [key, value];
  })) as Record<keyof typeof REFERENCE_LIMITS, number>;
  let entriesVisited = 0, inventoriedFiles = 0, bytesRead = 0, linksVisited = 0;
  const deadline = Date.now() + 30_000;
  const checkTime = (): void => { if (Date.now() > deadline) throw new ReferenceQueryError("budget_exceeded", "query_time"); };
  const errors: VaultMarkdownScanErrorFactory = {
    budgetExceeded: budget => new ReferenceQueryError("budget_exceeded", budget),
    sourceUnavailable: () => new ReferenceQueryError("scan_failed", "source"),
    traversalChanged: () => new ReferenceQueryError("changed_during_query", "directory"),
    traversalUnavailable: () => new ReferenceQueryError("scan_failed", "directory"),
    unsafeEntryName: () => new ReferenceQueryError("scan_failed", "unsafe_entry"),
  };
  const inventory = async (area: ReferenceScope, forResolution = false) => {
    checkTime();
    const collected = await collectVaultCandidates(sandbox, { ...limits,
      maxEntries: limits.maxEntries - entriesVisited, maxFiles: limits.maxFiles - inventoriedFiles }, errors,
      { ...area, includeAttachments: true, ...(forResolution && onNonFile && { onNonFile }) });
    entriesVisited += collected.state.entriesVisited;
    inventoriedFiles += collected.candidates.length;
    return collected;
  };
  const parser = new ReferenceParser();
  try {
    const resolution = await inventory(resolutionScope, true);
    const coversSource = resolutionScope.directory === scope.directory && (resolutionScope.recursive || !scope.recursive) ||
      resolutionScope.recursive && (resolutionScope.directory === "" || scope.directory.startsWith(resolutionScope.directory + "/"));
    const sources = coversSource ? resolution : await inventory(scope);
    if (!sources.directories.some(directory => directory === scope.directory)) throw new ReferenceQueryError("scan_failed", "source_scope_not_directory");
    const paths = new Set(resolution.candidates.map(entry => entry.path as string));
    const sourcePaths = sources.candidates.filter(entry => inScope(entry.path, scope) && entry.path.toLowerCase().endsWith(".md"));
    const read = async (path: string): Promise<VaultDocumentReadResult> => {
      checkTime();
      const remaining = limits.maxTotalBytes - bytesRead;
      if (remaining <= 0) throw new ReferenceQueryError("budget_exceeded", "maxTotalBytes");
      const document = await readDocument(path, { maxBytes: Math.min(limits.maxFileBytes, remaining) });
      if (document.path !== path) throw new ReferenceQueryError("scan_failed", "source_path_mismatch");
      bytesRead += document.sizeBytes;
      if (bytesRead > limits.maxTotalBytes) throw new ReferenceQueryError("budget_exceeded", "maxTotalBytes");
      return document;
    };
    async function* links(cached?: VaultDocumentReadResult, cachedParsed?: ParsedReferences) {
      for (const entry of sourcePaths) {
        checkTime();
        const document = entry.path === cached?.path ? cached : await read(entry.path);
        const parsed = document === cached && cachedParsed ? cachedParsed : await parser.parse(document.content);
        for (const link of parsed.links) {
          checkTime();
          if (++linksVisited > 50_000) throw new ReferenceQueryError("budget_exceeded", "links");
          yield { document, link };
        }
      }
    }
    let resultCount = 0, outputBytes = 0;
    const record = (item: unknown, newTarget?: string): void => {
      if (++resultCount > limits.maxResults) throw new ReferenceQueryError("budget_exceeded", "maxResults");
      outputBytes += Buffer.byteLength(JSON.stringify(item), "utf8");
      if (newTarget !== undefined) outputBytes += Buffer.byteLength(JSON.stringify(newTarget), "utf8");
      if (outputBytes > limits.maxOutputBytes) throw new ReferenceQueryError("budget_exceeded", "maxOutputBytes");
    };
    const result = await run({ paths, parser, read, links, record, entriesVisited,
      coverage: () => ({ complete: true, atomicSnapshot: false, offsetUnit: "utf16", positionBase: 1,
        sourcesScanned: sourcePaths.length, bytesRead,
        excluded: ["frontmatter", "code", "comments", "balanced_math", "html", "external_urls", "protected_paths",
          "symlinks", "non_regular_entries", "non_markdown_sources"] }),
    });
    await resolution.verify();
    if (sources !== resolution) await sources.verify();
    checkTime();
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > limits.maxOutputBytes) throw new ReferenceQueryError("budget_exceeded", "maxOutputBytes");
    return result;
  } finally { await parser.close(); }
}
