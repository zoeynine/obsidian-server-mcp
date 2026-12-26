import type { VaultPathSandbox } from "../path/vault-path.js";
import type { VaultMarkdownDocumentReader } from "../traversal/scan-vault-markdown.js";
import type { VersionGuard } from "../version/content-version.js";
import { ReferenceParser } from "./reference-parser.js";
import { REFERENCE_LIMITS, ReferenceQueryError, type ParsedReference } from "./types.js";

export interface OutgoingQueryInput {
  readonly direction: "outgoing";
  readonly source: { readonly path: string };
  readonly maxFileBytes?: number;
  readonly maxResults?: number;
  readonly maxOutputBytes?: number;
}

export interface OutgoingQueryResult {
  readonly direction: "outgoing";
  readonly source: { readonly path: string; readonly version: string; readonly versionGuard: VersionGuard };
  readonly links: readonly ParsedReference[];
}

/** Extract one source's mentions. No inventory, destination reads or existence claims. */
export async function queryOutgoingReferences(sandbox: VaultPathSandbox, readDocument: VaultMarkdownDocumentReader,
  input: OutgoingQueryInput): Promise<OutgoingQueryResult> {
  if (input?.direction !== "outgoing" || typeof input.source?.path !== "string" ||
    !input.source.path.toLowerCase().endsWith(".md")) throw new ReferenceQueryError("invalid_input", "source");
  const source = sandbox.parse(input.source.path);
  const limit = (name: "maxFileBytes" | "maxResults" | "maxOutputBytes"): number => {
    const value = input[name] ?? REFERENCE_LIMITS[name].default;
    if (!Number.isInteger(value) || value < 1 || value > REFERENCE_LIMITS[name].max) {
      throw new ReferenceQueryError("invalid_input", name);
    }
    return value;
  };
  const maxFileBytes = limit("maxFileBytes"), maxResults = limit("maxResults"), maxOutputBytes = limit("maxOutputBytes");
  await sandbox.resolve(source);
  const document = await readDocument(source, { maxBytes: maxFileBytes });
  if (document.path !== source) throw new ReferenceQueryError("scan_failed", "source_path_mismatch");
  const parser = new ReferenceParser();
  try {
    const parsed = await parser.parse(document.content);
    const links = parsed.links.filter(internalReference);
    if (links.length > maxResults) throw new ReferenceQueryError("budget_exceeded", "maxResults");
    const result: OutgoingQueryResult = { direction: "outgoing",
      source: { path: source, version: document.version, versionGuard: document.versionGuard }, links };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxOutputBytes) {
      throw new ReferenceQueryError("budget_exceeded", "maxOutputBytes");
    }
    return result;
  } finally { await parser.close(); }
}

function internalReference(link: ParsedReference): boolean {
  let path = link.href.split("#", 1)[0]!;
  if (link.syntax === "markdown") {
    try { path = decodeURIComponent(path); }
    catch { /* Keep malformed local destinations as source evidence. */ }
  }
  return !/^[a-z][a-z0-9+.-]*:/iu.test(path) && !path.startsWith("//");
}
