import { VaultSemanticError, withoutBom } from "../document/note-json.js";
import type { VaultDocumentReader } from "../document/get-vault-document-map.js";
import { readVaultNote, type ReadVaultNoteOptions, type VaultNoteReadResult } from "../document/read-vault-note.js";
import { VaultDocumentNotFoundError } from "../file/read-vault-document.js";
import { createHeadingAddressResolver } from "../parser/heading-addresses.js";
import { buildVaultMarkdownModel } from "../parser/structured-markdown.js";
import type { VaultPathSandbox } from "../path/vault-path.js";
import { collectVaultCandidates } from "../traversal/scan-vault-markdown.js";
import { ReferenceParser } from "./reference-parser.js";
import { basenameMatches, fragmentTarget, headingMatches, referenceAddress, resolveFragment } from "./resolve-reference.js";
import { REFERENCE_LIMITS, ReferenceQueryError, type ReferenceTarget } from "./types.js";
import { MAX_REFERENCE_LENGTH, wikilinkHref } from "./wikilink.js";

export interface ReadVaultLinkOptions extends Pick<ReadVaultNoteOptions, "maxBytes" | "scope"> {
  /** The referring note, required for same-note and relative links. */
  readonly sourcePath?: string;
}

function invalid(reason: string): never {
  throw new VaultSemanticError("invalid_link", reason);
}

/** Only a bare name needs a bounded inventory. Never read candidate bodies. */
async function lookupName(sandbox: VaultPathSandbox, name: string) {
  const incomplete = () => new VaultSemanticError("link_inventory_incomplete",
    "Cannot establish a unique filename. Supply the full Vault-relative path in the link.");
  const inventory = await collectVaultCandidates(sandbox, {
    maxEntries: REFERENCE_LIMITS.maxEntries.default, maxFiles: REFERENCE_LIMITS.maxFiles.default,
    maxFileBytes: REFERENCE_LIMITS.maxFileBytes.default, maxTotalBytes: REFERENCE_LIMITS.maxTotalBytes.default,
  }, { budgetExceeded: incomplete, sourceUnavailable: incomplete, traversalChanged: incomplete,
    traversalUnavailable: incomplete, unsafeEntryName: incomplete });
  const candidates = basenameMatches(inventory.candidates.map(item => item.path), name);
  if (candidates.length !== 1) {
    await inventory.verify();
    if (!candidates.length) throw new VaultSemanticError("link_not_found", "No visible note has that filename.");
    throw new VaultSemanticError("ambiguous_link", "Use a full Vault-relative path in the link.",
      { candidates: candidates.slice(0, 16), total: candidates.length, truncated: candidates.length > 16 });
  }
  return { path: candidates[0]!, verify: inventory.verify };
}

/** A link names plain headings by ancestry suffix. The reader requires exact
 * document-map keys, including any disambiguators on a parent. Check the
 * original structural model as well as the reference parser's masked model. */
function anchorOptions(content: string, target: ReferenceTarget): ReadVaultNoteOptions {
  const model = buildVaultMarkdownModel(withoutBom(content));
  const pending = [{ node: model.root, path: [] as string[] }];
  const headings = [];
  let blocks = 0;
  while (pending.length) {
    const { node, path } = pending.pop()!;
    if (target.block) blocks += node.blocks.filter(item => item.id === target.block).length;
    if (target.heading && headingMatches(path, target.heading)) headings.push(node);
    for (const child of node.children) pending.push({ node: child, path: [...path, child.heading!.text] });
  }
  if (target.block && blocks === 1) return { targetType: "block", target: target.block };
  if (target.heading && headings.length === 1) {
    return { targetType: "heading", target: createHeadingAddressResolver(model).pathOf(headings[0]!) };
  }
  throw new VaultSemanticError("ambiguous_link", "The original document does not identify one unique link target.");
}

/** Follow a single explicit Wikilink. Reuse one target snapshot for identity,
 * anchor checks, selection and the returned version. Never widen a failed anchor. */
export async function readLinkedVaultNote(sandbox: VaultPathSandbox, reader: VaultDocumentReader, link: string,
  options: ReadVaultLinkOptions = {}): Promise<VaultNoteReadResult> {
  if (typeof link !== "string" || link.length > MAX_REFERENCE_LENGTH || !link.isWellFormed()) invalid("Invalid Wikilink.");
  const inner = /^!?\[\[([^\[\]\r\n\0]+)\]\]$/u.exec(link)?.[1];
  if (!inner || inner.endsWith("\\")) invalid("Supply exactly one [[note]], [[note#heading]] or [[note#^block]] link.");
  const href = wikilinkHref(inner);
  if (!href || href.endsWith("#")) invalid("Supply a nonempty destination and complete anchor.");
  const { sourcePath, scope, maxBytes } = options;
  if (sourcePath !== undefined) {
    if (typeof sourcePath !== "string" || !/\.md$/iu.test(sourcePath)) invalid("sourcePath must name a Markdown note.");
    await sandbox.resolve(sourcePath);
  }
  let parser: ReferenceParser | undefined;
  try {
    const file = href.split("#", 1)[0]!;
    if (file && (file.startsWith("/") || file.endsWith("/") || file.includes("//") ||
        file.split("/").some((part, i) => part === ".." || (part === "." && (i > 0 || file === "."))))) {
      invalid("Use a Vault-relative note path without parent traversal.");
    }
    const address = referenceAddress({ syntax: "wikilink", href }, sourcePath);
    if (!address || "status" in address) invalid(address?.reason === "source_required"
      ? "A relative or same-note link requires sourcePath." : "Unsupported link destination.");
    const requested = sandbox.parse(address.path);
    if (!/\.md$/iu.test(requested)) invalid("Only links to Markdown notes can be followed.");
    const inventory = address.short ? await lookupName(sandbox, requested) : undefined;
    const path = inventory?.path ?? requested;
    const target = fragmentTarget(path, address.fragment);
    if (!target || (scope !== undefined && !address.fragment)) invalid("Use a supported heading or block anchor. Scope requires an anchor.");
    await sandbox.resolve(path);
    const document = await reader(path, maxBytes === undefined ? {} : { maxBytes });
    if (document.path !== path) throw new Error("Unexpected link target path");
    let selection: ReadVaultNoteOptions = {};
    if (address.fragment) {
      parser = new ReferenceParser();
      const parsed = await parser.parse(document.content, true);
      const check = resolveFragment(target, parsed);
      if (check.status !== "resolved") {
        const code = check.status === "ambiguous" ? "ambiguous_link" : check.status === "unresolved" ? "link_not_found" : "invalid_link";
        throw new VaultSemanticError(code, "Cannot uniquely read the requested anchor: " + check.reason);
      }
      selection = anchorOptions(document.content, target);
    }
    const result = await readVaultNote(async () => document, path, { ...selection, ...(scope !== undefined && { scope }) });
    await inventory?.verify();
    return result;
  } catch (error) {
    // Only an explicit whole-note read may clear an earlier managed observation.
    if (error instanceof VaultDocumentNotFoundError && href.includes("#")) {
      throw new VaultSemanticError("link_not_found", "The note containing this anchor does not exist.");
    }
    if (error instanceof ReferenceQueryError) throw new VaultSemanticError("link_parse_failed", error.message);
    throw error;
  } finally { await parser?.close(); }
}
