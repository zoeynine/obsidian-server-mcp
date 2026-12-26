import { createHash } from "node:crypto";
import type { VaultDocumentReadResult } from "../file/read-vault-document.js";
import type { VaultRelativePath } from "../path/vault-path.js";
import { computeContentVersion, type ContentVersion } from "../version/content-version.js";
import { movedWikilink } from "./moved-wikilink.js";
import type { ReferenceParser } from "./reference-parser.js";
import { referenceAddress } from "./resolve-reference.js";
import type { ParsedReference } from "./types.js";

export interface LinkEdit {
  readonly path: VaultRelativePath;
  readonly destination: VaultRelativePath;
  readonly version: ContentVersion;
  readonly beforeBytes: number;
  readonly content: string;
  readonly links: number;
}

export interface LinkPlan {
  readonly edits: LinkEdit[];
  skipped: number;
  outputBytes: number;
}

export function newPlan(): LinkPlan {
  return { edits: [], skipped: 0, outputBytes: 0 };
}

/** Only this digest survives the preview. Confirmation independently
 * reconstructs the exact edits, including both filenames and full versions. */
export function planDigest(plan: LinkPlan): string {
  const digest = createHash("sha256");
  digest.update(JSON.stringify(plan.skipped));
  for (const edit of plan.edits) {
    digest.update(JSON.stringify([edit.path, edit.destination, edit.links, edit.version, computeContentVersion(edit.content)]));
  }
  return digest.digest("hex");
}

interface Replacement {
  readonly raw: string;
  readonly expected: string;
}

/** Collect substitutions by parser occurrence, never by searching prose.
 * A second parse verifies link boundaries and targets in their real context. */
export class NoteEdits {
  readonly #changes = new Map<ParsedReference, Replacement>();
  readonly #destination: VaultRelativePath;
  readonly #plan: LinkPlan;
  #bytes: number;
  constructor(plan: LinkPlan, destination: VaultRelativePath, sizeBytes: number) {
    this.#plan = plan;
    this.#destination = destination;
    this.#bytes = sizeBytes;
  }

  replace(link: ParsedReference, expected: string, unique: boolean) {
    const raw = movedWikilink(link, this.#destination, expected, unique);
    if (!raw || raw === link.raw) { this.#plan.skipped++; return; }
    this.#bytes += Buffer.byteLength(raw) - Buffer.byteLength(link.raw);
    if (this.#bytes > 1024 * 1024 || this.#plan.outputBytes + this.#bytes > 16 * 1024 * 1024) {
      throw new Error("Link update output exceeds scan limits");
    }
    this.#changes.set(link, { raw, expected });
  }

  async finish(document: VaultDocumentReadResult, links: readonly ParsedReference[], parser: ReferenceParser,
    resolveAfter: (link: ParsedReference) => string | undefined) {
    if (!this.#changes.size) return;
    const parts: string[] = [];
    let offset = 0;
    for (const [link, replacement] of this.#changes) {
      if (offset > link.start || document.content.slice(link.start, link.end) !== link.raw) {
        this.#plan.skipped += this.#changes.size;
        return;
      }
      parts.push(document.content.slice(offset, link.start), replacement.raw);
      offset = link.end;
    }
    const content = parts.join("") + document.content.slice(offset);
    const parsed = await parser.parse(content);
    let shift = 0;
    const safe = parsed.links.length === links.length && links.every((link, i) => {
      const change = this.#changes.get(link);
      const after = parsed.links[i]!;
      const raw = change?.raw ?? link.raw;
      if (after.start !== link.start + shift || after.raw !== raw || after.syntax !== link.syntax ||
          after.embed !== link.embed || after.unsupported !== link.unsupported) return false;
      shift += raw.length - link.raw.length;
      if (!change) return link.href === after.href;
      const oldAddress = referenceAddress(link, document.path);
      const newAddress = referenceAddress(after, this.#destination);
      return !!oldAddress && "path" in oldAddress && !!newAddress && "path" in newAddress &&
        oldAddress.fragment === newAddress.fragment && resolveAfter(after) === change.expected;
    });
    if (!safe) { this.#plan.skipped += this.#changes.size; return; }
    this.#plan.outputBytes += this.#bytes;
    this.#plan.edits.push({ path: document.path, destination: this.#destination, version: document.version,
      beforeBytes: document.sizeBytes, content, links: this.#changes.size });
  }
}
