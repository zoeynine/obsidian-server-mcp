import { readVaultDocument, VaultDocumentReadError } from "../file/read-vault-document.js";
import { linkMaintenanceScope, type VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";
import { collectVaultCandidates, type VaultMarkdownScanErrorFactory } from "../traversal/scan-vault-markdown.js";
import { ReferenceParser } from "./reference-parser.js";
import { referenceAddress } from "./resolve-reference.js";
import { ReferenceQueryError, type ParsedReference } from "./types.js";
import { NoteEdits, type LinkPlan } from "./link-updates.js";

/** Fixed preview budgets. The deadline is checked between filesystem and parser operations. */
export const DIRECTORY_MOVE_LINK_LIMITS = Object.freeze({
  maxEntries: 20_000,
  maxFiles: 5_000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxLinks: 50_000,
  maxSamples: 40,
  maxSampleBytes: 24 * 1024,
  milliseconds: 30_000,
});

export type DirectoryMoveLinkEffect = "broken" | "retargeted" | "uncertain";
export interface DirectoryMoveImpact {
  readonly coverage: {
    /** All visible sources were scanned within the budgets. File targets only. */
    readonly complete: boolean;
    readonly atomicSnapshot: false;
    readonly sourcesScanned: number;
    readonly inventoriedFiles: number;
    readonly entriesVisited: number;
    readonly bytesRead: number;
    readonly linksExamined: number;
    readonly excluded: readonly string[];
    readonly incompleteReasons: readonly string[];
  };
  /** Counts are lower bounds when coverage is incomplete. Preserved links are
   * associated with the moved tree. Unsupported local links are uncertain
   * even when their association with the tree cannot be established. */
  readonly counts: { readonly preserved: number; readonly broken: number; readonly retargeted: number; readonly uncertain: number };
  readonly samples: readonly {
    readonly path: string;
    readonly line: number;
    readonly effect: DirectoryMoveLinkEffect;
    readonly syntax: "wikilink" | "markdown";
    readonly embed: boolean;
  }[];
  readonly samplesTruncated: boolean;
  readonly linksRewritten: false;
}

interface FileResolution {
  readonly status: "resolved" | "unresolved" | "ambiguous" | "unsupported";
  readonly path?: string;
  readonly candidates?: readonly string[];
}

interface Planning {
  readonly plan: LinkPlan;
  readonly allowed: (path: string) => boolean;
  /** A maintenance-only pass uses just the caller's original file inventory
   * for resolution. It cannot turn a hidden target into a visible link. */
  readonly maintenance?: { directories: readonly VaultRelativePath[]; visible: ReadonlySet<string> };
}

/** Compare the existing visible file inventory with a projected rename. A
 * single bounded inventory includes attachments, while each visible Markdown
 * body is read and parsed once. Original text and link destinations stay local.
 * Content edits after each safe read can stale the report. Linked moves
 * reconstruct a separate plan and pin each edited document's version. */
export async function directoryMoveImpact(sandbox: VaultPathSandbox, source: VaultRelativePath,
  target: VaultRelativePath): Promise<DirectoryMoveImpact> {
  return (await scanMoveLinks(sandbox, source, target)).impact;
}

export async function scanMoveLinks(sandbox: VaultPathSandbox, source: VaultRelativePath, target: VaultRelativePath,
  planning?: Planning): Promise<{ impact: DirectoryMoveImpact; inventory: ReadonlySet<string> }> {
  source = sandbox.parse(source);
  target = sandbox.parse(target);
  const inside = (value: string, root: string): boolean => value === root || value.startsWith(root + "/");
  const projected = (value: string): string => inside(value, source) ? target + value.slice(source.length) : value;
  const counts = { preserved: 0, broken: 0, retargeted: 0, uncertain: 0 };
  const samples: DirectoryMoveImpact["samples"][number][] = [];
  const incomplete = new Set<string>();
  let entriesVisited = 0, inventoriedFiles = 0, sourcesScanned = 0, bytesRead = 0, linksExamined = 0;
  let sampleBytes = 2, samplesTruncated = false, failedReadReservation = 0;
  const deadline = Date.now() + DIRECTORY_MOVE_LINK_LIMITS.milliseconds;
  const withinTime = (): boolean => {
    if (Date.now() <= deadline) return true;
    incomplete.add("time_budget");
    return false;
  };
  const inventory = new Set<string>();
  const result = () => ({ inventory, impact: {
    coverage: {
      complete: incomplete.size === 0, atomicSnapshot: false, sourcesScanned,
      inventoriedFiles, entriesVisited: visibleEntries, bytesRead, linksExamined,
      excluded: ["protected_paths", "symlinks", "non_regular_entries", "non_markdown_sources",
        "frontmatter", "code", "comments", "balanced_math", "html", "external_urls", "heading_and_block_validation"],
      incompleteReasons: [...incomplete].sort(),
    }, counts, samples, samplesTruncated, linksRewritten: false,
  } satisfies DirectoryMoveImpact });
  const errors: VaultMarkdownScanErrorFactory = {
    budgetExceeded: budget => new ReferenceQueryError("budget_exceeded", budget),
    sourceUnavailable: () => new ReferenceQueryError("scan_failed", "source"),
    traversalChanged: () => new ReferenceQueryError("changed_during_query", "directory"),
    traversalUnavailable: () => new ReferenceQueryError("scan_failed", "directory"),
    unsafeEntryName: () => new ReferenceQueryError("scan_failed", "unsafe_entry"),
  };
  const walks: Awaited<ReturnType<typeof collectVaultCandidates>>[] = [];
  let visibleEntries = 0;
  const maintenance = planning?.maintenance;
  // An isolated view cannot establish uniqueness for another reader of the
  // same Vault. Do not consult hidden names to choose the output spelling.
  const allowShortName = !maintenance && !linkMaintenanceScope(sandbox);
  try {
    for (const directory of maintenance?.directories ?? [""]) {
      if (!withinTime()) return result();
      const walk = await collectVaultCandidates(sandbox, { ...DIRECTORY_MOVE_LINK_LIMITS,
        maxEntries: DIRECTORY_MOVE_LINK_LIMITS.maxEntries - entriesVisited,
        maxFiles: DIRECTORY_MOVE_LINK_LIMITS.maxFiles - inventoriedFiles }, errors,
      { directory, recursive: true, includeAttachments: !maintenance });
      walks.push(walk);
      // The traversal budget includes protected names. Do not report those
      // names even indirectly through changes to the physical entry count.
      visibleEntries += walk.candidates.length + walk.directories.length - 1 + walk.state.nonMarkdownFiles +
        walk.state.symlinks + walk.state.nonRegularEntries;
      entriesVisited += walk.state.entriesVisited;
      inventoriedFiles += walk.candidates.length;
      if (!maintenance) for (const entry of walk.candidates) inventory.add(entry.path);
    }
  } catch (error) {
    incomplete.add(error instanceof ReferenceQueryError ? `inventory_${error.code}_${error.reason}` : "inventory_unavailable");
    return result();
  }
  if (!withinTime()) return result();
  const before = maintenance?.visible ?? inventory;
  const after = new Set([...before].map(projected));
  const index = (files: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> => {
    const names = new Map<string, string[]>();
    for (const file of files) {
      const name = file.slice(file.lastIndexOf("/") + 1);
      const matches = names.get(name);
      if (matches) matches.push(file); else names.set(name, [file]);
    }
    return names;
  };
  const beforeNames = index(before), afterNames = index(after);
  const resolve = (link: ParsedReference, from: string, files: ReadonlySet<string>, names: ReadonlyMap<string, readonly string[]>): FileResolution | undefined => {
    const address = referenceAddress(link, from);
    if (!address || "status" in address) return address ? { status: "unsupported" } : undefined;
    try { sandbox.parse(address.path); }
    catch { return { status: "unsupported" }; }
    if (address.short) {
      const candidates = names.get(address.path) ?? [];
      return candidates.length > 1 ? { status: "ambiguous", candidates } : candidates.length === 1
        ? { status: "resolved", path: candidates[0]! } : { status: "unresolved", path: address.path };
    }
    return { status: files.has(address.path) ? "resolved" : "unresolved", path: address.path };
  };
  const associated = (resolution: FileResolution | undefined): boolean => resolution?.path !== undefined &&
    (inside(resolution.path, source) || inside(resolution.path, target)) ||
    resolution?.candidates?.some(value => inside(value, source) || inside(value, target)) === true;
  const add = (path: string, link: ParsedReference, effect: DirectoryMoveLinkEffect): void => {
    counts[effect]++;
    const sample = { path, line: link.line, effect, syntax: link.syntax, embed: link.embed };
    const size = Buffer.byteLength(JSON.stringify(sample), "utf8") + (samples.length > 0 ? 1 : 0);
    if (samples.length >= DIRECTORY_MOVE_LINK_LIMITS.maxSamples || sampleBytes + size > DIRECTORY_MOVE_LINK_LIMITS.maxSampleBytes) {
      samplesTruncated = true;
      return;
    }
    sampleBytes += size;
    samples.push(sample);
  };
  let parser: ReferenceParser;
  try { parser = new ReferenceParser(); }
  catch { incomplete.add("parser_unavailable"); return result(); }
  try {
    for (const entry of walks.flatMap(walk => walk.candidates)) {
      if (!entry.path.toLowerCase().endsWith(".md")) continue;
      if (!withinTime()) break;
      const remaining = DIRECTORY_MOVE_LINK_LIMITS.maxTotalBytes - bytesRead - failedReadReservation;
      if (remaining <= 0) { incomplete.add("maxTotalBytes"); break; }
      const readLimit = Math.min(DIRECTORY_MOVE_LINK_LIMITS.maxFileBytes, remaining);
      let document;
      try { document = await readVaultDocument(sandbox, entry.path, { maxBytes: readLimit }); }
      catch (error) {
        // A failed safe read may already have consumed bytes. Reserve its full
        // allowance before continuing so failures cannot bypass the total cap.
        failedReadReservation += readLimit;
        incomplete.add(error instanceof VaultDocumentReadError ? `source_${error.code}` : "source_unavailable");
        continue;
      }
      bytesRead += document.sizeBytes;
      if (!withinTime()) break;
      let parsed;
      try { parsed = await parser.parse(document.content); }
      catch (error) {
        incomplete.add(error instanceof ReferenceQueryError ? `source_${error.code}` : "source_parse_failed");
        continue;
      }
      sourcesScanned++;
      const movedSource = projected(entry.path), sourceMoves = movedSource !== entry.path;
      const changes = planning && movedSource.toLowerCase().endsWith(".md") &&
          planning.allowed(entry.path) && planning.allowed(movedSource)
        ? new NoteEdits(planning.plan, sandbox.parse(movedSource), document.sizeBytes) : undefined;
      for (const link of parsed.links) {
        if (!withinTime()) break;
        if (linksExamined >= DIRECTORY_MOVE_LINK_LIMITS.maxLinks) { incomplete.add("maxLinks"); break; }
        linksExamined++;
        const previous = resolve(link, entry.path, before, beforeNames);
        const next = resolve(link, movedSource, after, afterNames);
        if (!previous && !next) continue;
        if (planning && link.syntax === "wikilink" && previous?.status === "resolved") {
          const expected = projected(previous.path!);
          // An unchanged link can become ambiguous when a file acquires an
          // existing basename. Preserve its original unique target as well.
          if (next?.status !== "resolved" || next.path !== expected) {
            const address = referenceAddress(link, entry.path);
            if (!changes || (maintenance && (!address || !("path" in address) || address.short))) planning.plan.skipped++;
            else changes.replace(link, expected, allowShortName &&
              afterNames.get(expected.slice(expected.lastIndexOf("/") + 1))?.length === 1);
          }
        }
        if (previous?.status === "unsupported" || next?.status === "unsupported") {
          add(entry.path, link, "uncertain");
          continue;
        }
        if (!sourceMoves && !associated(previous) && !associated(next)) continue;
        if (previous?.status === "resolved") {
          if (next?.status === "resolved") {
            if (next.path === projected(previous.path!)) counts.preserved++;
            else add(entry.path, link, "retargeted");
          } else if (next?.status === "unresolved") add(entry.path, link, "broken");
          else add(entry.path, link, "uncertain");
        } else add(entry.path, link, "uncertain");
      }
      if (incomplete.has("maxLinks") || incomplete.has("time_budget")) break;
      if (changes) {
        try {
          await changes.finish(document, parsed.links, parser, link => {
            const resolved = resolve(link, movedSource, after, afterNames);
            return resolved?.status === "resolved" ? resolved.path : undefined;
          });
        } catch { incomplete.add("rewrite_validation"); break; }
      }
    }
    try { for (const walk of walks) await walk.verify(); }
    catch { incomplete.add("inventory_changed"); }
    withinTime();
    return result();
  } finally { await parser.close(); }
}
