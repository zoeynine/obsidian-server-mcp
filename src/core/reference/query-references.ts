import { inspectVaultFile, VaultDocumentNotFoundError, type VaultDocumentReadResult } from "../file/read-vault-document.js";
import { VaultPathError, type VaultPathSandbox } from "../path/vault-path.js";
import type { VaultMarkdownDocumentReader } from "../traversal/scan-vault-markdown.js";
import { referenceScopes, withReferenceScan } from "./reference-scan.js";
import { inScope, matchesTarget, resolveFragment, resolveReference } from "./resolve-reference.js";
import { ReferenceQueryError, type ReferenceQueryInput, type ReferenceQueryResult,
  type ReferenceOccurrence, type ParsedReferences } from "./types.js";

/** Bounded file inventories and version-pinned source reads; no persistent graph or mutation. */
export async function queryReferences(sandbox: VaultPathSandbox, readDocument: VaultMarkdownDocumentReader,
  input: ReferenceQueryInput): Promise<ReferenceQueryResult> {
  const { scope, resolutionScope } = referenceScopes(sandbox, input);
  const target = input.target;
  if (!target || typeof target.path !== "string" || (target.heading !== undefined && target.block !== undefined) ||
    (target.heading !== undefined && (!Array.isArray(target.heading) || target.heading.length === 0 || target.heading.length > 32 ||
      target.heading.some(item => typeof item !== "string" || !item.trim() || item.length > 1024))) ||
    (target.block !== undefined && (typeof target.block !== "string" || !/^[a-zA-Z0-9-]+$/u.test(target.block)))) {
    throw new ReferenceQueryError("invalid_input", "target");
  }
  sandbox.parse(target.path);
  return withReferenceScan(sandbox, readDocument, { ...input, scope, resolutionScope }, async scan => {
    const { parser, read, paths } = scan;
    let targetDocument: VaultDocumentReadResult | undefined;
    let targetInfo: Awaited<ReturnType<typeof inspectVaultFile>> | undefined;
    let targetParsed: ParsedReferences | undefined;
    try {
      if (target.path.toLowerCase().endsWith(".md")) {
        targetDocument = await read(target.path);
        targetParsed = await parser.parse(targetDocument.content, true);
      } else targetInfo = await inspectVaultFile(sandbox, target.path);
    } catch (error) { if (!(error instanceof VaultDocumentNotFoundError)) throw error; }
    const exists = targetDocument !== undefined || targetInfo !== undefined;
    const requested = exists ? resolveFragment(target, targetParsed) : { status: "unresolved" as const, reason: "file_not_found" };
    const matches: ReferenceOccurrence[] = [], uncertain: ReferenceOccurrence[] = [];
    for await (const { document, link } of scan.links(targetDocument, targetParsed)) {
      let resolved = resolveReference(link, document.path, sandbox, paths, resolutionScope, target, exists);
      if (!resolved) continue;
      // Only the requested target needs fragment parsing; other resolved files cannot be its backlinks.
      if (resolved.status === "resolved" && resolved.destination?.path !== target.path) continue;
      if (resolved.destination && (resolved.destination.path === target.path || inScope(resolved.destination.path, resolutionScope))) {
        try { await sandbox.resolve(resolved.destination.path); }
        catch (error) {
          if (error instanceof VaultPathError) resolved = { ...resolved, status: "unsupported", reason: "unsafe_or_protected_path" };
          else throw error;
        }
      }
      if (resolved.status === "resolved" && resolved.destination) resolved = resolveFragment(resolved.destination, targetParsed);
      if (resolved.status === "resolved" && requested.status !== "resolved") resolved = { ...resolved, status: requested.status, reason: "requested_target_" + requested.reason };
      if (resolved.status === "resolved" && !matchesTarget(resolved.destination!, target, targetParsed)) continue;
      const occurrence: ReferenceOccurrence = { ...link,
        source: { path: document.path, version: document.version, versionGuard: document.versionGuard }, ...resolved };
      scan.record(occurrence);
      (resolved.status === "resolved" ? matches : uncertain).push(occurrence);
    }
    try {
      if (targetDocument) {
        if ((await read(target.path)).version !== targetDocument.version) throw new ReferenceQueryError("changed_during_query", "target");
      } else {
        const after = await inspectVaultFile(sandbox, target.path);
        if (!targetInfo || JSON.stringify(after) !== JSON.stringify(targetInfo)) throw new ReferenceQueryError("changed_during_query", "target");
      }
    } catch (error) {
      if (!(error instanceof VaultDocumentNotFoundError) || exists) throw error;
    }
    return { target: { ...target, fileExists: exists, status: requested.status, reason: requested.reason,
      ...(targetDocument ? { version: targetDocument.version, versionGuard: targetDocument.versionGuard } : {}) },
      scope, resolutionScope,
      coverage: { ...scan.coverage(), incomingOutsideScope: "unknown", entriesVisited: scan.entriesVisited },
      matches, uncertain };
  });
}
