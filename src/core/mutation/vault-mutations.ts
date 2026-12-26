import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { Warning } from "markdown-patch";
import { requireJson } from "../document/note-json.js";
import { readVaultDocument, VaultDocumentNotFoundError, DEFAULT_MAX_VAULT_DOCUMENT_BYTES,
  MAX_VAULT_DOCUMENT_BYTES, type VaultDocumentReadResult } from "../file/read-vault-document.js";
import { assertTextContent, assertTextPath } from "../file/text-policy.js";
import { VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";
import { MAX_PATCH_INPUT_BYTES, prepareVaultPatch } from "../patch/prepare-vault-patch.js";
import { MAX_HEADING_INSERT_INPUT_BYTES, prepareHeadingInsertion, type PreparedHeadingInsertion } from "../patch/prepare-heading-insertion.js";
import { assertVersionMatch, assertVersionPrecondition, computeContentVersion, getVersionGuard, parseVersionPrecondition,
  type ContentVersion, type VersionGuard, type VersionPrecondition, type VersionPreconditionInput } from "../version/content-version.js";
import { nativeMutationIO, type MutationIO } from "./mutation-io.js";
import { VaultBackups } from "../version/vault-backups.js";
import { withPathLock } from "./path-lock.js";
import { DirectoryMoves } from "./directory-moves.js";
import { checkDirectories, ensureParentDirectories, hasCode, sameIdentity, sameSnapshot } from "./filesystem-checks.js";
import { changed, VaultMutationError } from "./mutation-errors.js";
import { assertTextReplacementInput, prepareTextReplacement } from "./prepare-text-replacement.js";
import { deleteVaultFile, moveVaultFile, type VaultDeleteOptions, type VaultDeleteResult, type VaultMoveOptions, type VaultMoveResult } from "./file-operations.js";
export { VaultMutationError, type VaultMutationErrorCode } from "./mutation-errors.js";

export interface VaultMutationOptions {
  /** Default 4 MiB; inclusive hard maximum 64 MiB for old AND new bytes. */
  readonly maxBytes?: number;
  /** Trusted test adapter, never a tool input or a permissions policy. */
  readonly io?: MutationIO;
}
export interface VaultMutationResult {
  readonly message: "OK";
  readonly path: VaultRelativePath;
  readonly version: ContentVersion;
  readonly versionGuard: VersionGuard;
  readonly beforeSizeBytes: number;
  readonly sizeBytes: number;
  readonly created: boolean;
  readonly warnings?: readonly (Warning | { readonly code: "temporary_cleanup_failed"; readonly message: string })[];
}
export interface VaultTextReplacementResult extends VaultMutationResult {
  readonly replacementCount: 1;
}
export interface VaultHeadingInsertionResult extends VaultMutationResult {
  readonly headingPath: readonly string[];
  readonly headingLevel: number;
}
interface Snapshot { readonly document: VaultDocumentReadResult; readonly stats: BigIntStats }

// A local edit supplies its own target. A reviewed edit depends on the last
// complete read made on this connection. Never use a fresh disk read for that.
type Edit = "reviewed" | "append" | "insert" | "exact";
const MAX_CONNECTION_READS = 1024;
function additivePatch(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const op = input as Record<string, unknown>;
  return (op["operation"] === "prepend" || op["operation"] === "append") &&
    (op["targetType"] === "heading" || op["targetType"] === "block") &&
    op["within"] === undefined && op["destination"] === undefined &&
    (op["scope"] === undefined || op["scope"] === "content" || op["scope"] === "markerAndContent");
}

// An additive patch may not silently reformat or remove existing bytes.
function onlyInserted(before: string, after: string): boolean {
  if (after.length < before.length) return false;
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  return after.endsWith(before.slice(start));
}

/** Lightweight file operations. Deployment filesystem permissions decide access.
 * Parent identities are revalidated; directories must still be a trusted
 * namespace. Node path-based calls are not a cross-process directory lock/CAS.
 */
export class VaultMutationStore {
  // Different grants (and even different sandboxes) can use the same root.
  // Invalidate observed descendants without keeping closed connections alive.
  static readonly #connections = new Set<WeakRef<VaultMutationStore>>();
  static readonly #removed = new FinalizationRegistry<WeakRef<VaultMutationStore>>(ref => {
    VaultMutationStore.#connections.delete(ref);
  });
  readonly #sandbox: VaultPathSandbox;
  readonly #io: MutationIO;
  readonly #maxBytes: number;
  readonly #reads = new Map<VaultRelativePath, ContentVersion | null>();
  readonly #backups?: VaultBackups;
  #directoryMoves?: DirectoryMoves;
  private constructor(sandbox: VaultPathSandbox, options: VaultMutationOptions, backups?: VaultBackups) {
    this.#sandbox = sandbox;
    this.#io = options.io ?? nativeMutationIO;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_VAULT_DOCUMENT_BYTES;
    if (backups) {
      this.#backups = backups;
      const ref = new WeakRef(this);
      VaultMutationStore.#connections.add(ref);
      VaultMutationStore.#removed.register(this, ref);
    }
  }
  /** Keep the returned session for one connection. Managed stores are
   * already per grant, while legacy hosts can share a file store. */
  directoryMovesForConnection(): DirectoryMoves {
    if (this.#directoryMoves) return this.#directoryMoves;
    const moves = new DirectoryMoves(this.#sandbox, this.#io, {
      invalidate: paths => this.#invalidateTrees(paths),
      maxBytes: this.#maxBytes,
      sourceCondition: (path, precondition) => {
        const condition = this.#review(path, precondition);
        if (this.managed && !condition) {
          throw new VaultMutationError("if_match_required", "Read the source again before moving it", { path });
        }
        return condition;
      },
      // Mechanical edits use full server-side versions and backups in both
      // profiles. They must never count as a complete read by the caller.
      writer: sandbox => {
        const writer = new VaultMutationStore(sandbox, { io: this.#io, maxBytes: this.#maxBytes },
          new VaultBackups(sandbox));
        return async edit => { await writer.write(edit.destination, edit.content, { ifMatch: edit.version }); };
      },
    });
    if (this.managed) this.#directoryMoves = moves;
    return moves;
  }
  #invalidateTrees(paths: readonly string[]): void {
    const roots = new Set(paths.map(path => path.normalize("NFC").toLowerCase()));
    for (const ref of VaultMutationStore.#connections) {
      const store = ref.deref();
      if (!store || store.#sandbox.root !== this.#sandbox.root) continue;
      for (const path of store.#reads.keys()) {
        const key = path.normalize("NFC").toLowerCase();
        // A stale draft must not silently re-create its former directory.
        for (let prefix = key; prefix; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")))) {
          if (roots.has(prefix)) { store.#reads.set(path, null); break; }
        }
      }
    }
  }
  static async create(sandbox: VaultPathSandbox, options: VaultMutationOptions = {}): Promise<VaultMutationStore> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_VAULT_DOCUMENT_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_VAULT_DOCUMENT_BYTES) {
      throw new VaultMutationError("invalid_configuration", "Invalid mutation byte limit");
    }
    await sandbox.resolve("", { allowRoot: true });
    return new VaultMutationStore(sandbox, options);
  }

  /** Reuse the returned store for one trusted connection only.
   * Direct core callers retain the original explicit precondition contract. */
  forConnection(): VaultMutationStore {
    return new VaultMutationStore(this.#sandbox, { io: this.#io, maxBytes: this.#maxBytes },
      this.#backups ?? new VaultBackups(this.#sandbox));
  }
  get managed(): boolean { return this.#backups !== undefined; }
  startBackupMaintenance(): () => void {
    if (!this.#backups) throw new VaultMutationError("invalid_configuration", "Backup maintenance requires a managed store");
    return this.#backups.start();
  }
  rememberRead(inputPath: string, version: ContentVersion): void {
    if (!this.managed) return;
    const key = this.#sandbox.parse(inputPath);
    this.#reads.delete(key);
    if (this.#reads.size >= MAX_CONNECTION_READS) this.#reads.delete(this.#reads.keys().next().value!);
    this.#reads.set(key, version);
  }
  /** An explicit whole-file read confirmed that this path is now absent.
   * Creation can proceed, but a file that appears meanwhile remains protected. */
  forgetMissing(inputPath: string): void {
    this.#reads.delete(this.#sandbox.parse(inputPath));
  }
  #review(path: VaultRelativePath, explicit?: VersionPrecondition): VersionPrecondition | undefined {
    if (explicit) return explicit;
    const value = this.#reads.get(path);
    if (value === null) throw changed(path);
    return value ? { kind: "version", value } : undefined;
  }

  async write(inputPath: string, content: string, options: VersionPreconditionInput = {}): Promise<VaultMutationResult> {
    this.#validateText(inputPath, content);
    return this.#mutate(inputPath, parseVersionPrecondition(options), false, "reviewed", () => ({ content, warnings: [] }));
  }
  async move(inputPath: string, destination: string, options: VaultMoveOptions = {}): Promise<VaultMoveResult> {
    if (!this.#backups) return moveVaultFile(this.#sandbox, inputPath, destination, options, this.#io);
    const source = this.#sandbox.parse(inputPath);
    const target = this.#sandbox.parseMoveDestination(source, destination);
    const destinationVersion = this.#reads.get(target);
    const condition = this.#review(source, parseVersionPrecondition(options));
    const result = await moveVaultFile(this.#sandbox, source, destination,
      { ...options, ...(condition?.kind === "version" && { ifMatch: condition.value }) }, this.#io,
      { backups: this.#backups, ...(destinationVersion && { destinationVersion }) });
    this.#reads.delete(source);
    this.#reads.delete(target);
    return result;
  }
  async delete(inputPath: string, options: VaultDeleteOptions = {}): Promise<VaultDeleteResult> {
    if (!this.#backups) return deleteVaultFile(this.#sandbox, inputPath, options, this.#io);
    const source = this.#sandbox.parse(inputPath);
    const condition = this.#review(source, parseVersionPrecondition(options));
    const result = await deleteVaultFile(this.#sandbox, source,
      { ...options, ...(condition?.kind === "version" && { ifMatch: condition.value }) }, this.#io, { backups: this.#backups });
    this.#reads.delete(source);
    return result;
  }
  async append(inputPath: string, content: string, options: VersionPreconditionInput = {}): Promise<VaultMutationResult> {
    this.#validateText(inputPath, content);
    return this.#mutate(inputPath, parseVersionPrecondition(options), false, "append", previous => ({
      // Local REST 5.3.1 adds LF even when an existing file is empty.
      content: previous ? previous.content + (previous.content.endsWith("\n") ? "" : "\n") + content : content,
      warnings: [],
    }));
  }
  async patch(inputPath: string, instruction: unknown): Promise<VaultMutationResult> {
    requireJson(instruction);
    // Capture caller-owned JSON before waiting on the path lock.
    const serialized = JSON.stringify(instruction);
    if (Buffer.byteLength(serialized, "utf8") > MAX_PATCH_INPUT_BYTES) {
      throw new VaultMutationError("too_large", "Patch input exceeds 4 MiB", { path: inputPath });
    }
    const captured: unknown = JSON.parse(serialized);
    const precondition = captured && typeof captured === "object"
      ? parseVersionPrecondition(captured as VersionPreconditionInput) : undefined;
    if (!precondition && !this.managed) {
      throw new VaultMutationError("if_match_required", "vault_patch requires ifMatch or ifMatchGuard", { path: inputPath });
    }
    return this.#mutate(inputPath, precondition, true, additivePatch(captured) ? "insert" : "reviewed", previous => {
      const prepared = prepareVaultPatch(previous!, precondition ? captured : { ...captured as object, ifMatch: previous!.version });
      return { content: prepared.document, warnings: prepared.warnings };
    });
  }
  async replaceText(inputPath: string, oldText: string, newText: string,
    options: VersionPreconditionInput = {}): Promise<VaultTextReplacementResult> {
    this.#sandbox.parse(inputPath);
    assertTextPath(inputPath);
    // Strings and the version are captured before waiting on the path lock.
    const precondition = parseVersionPrecondition(options ?? {});
    if (!precondition && !this.managed) {
      throw new VaultMutationError("if_match_required", "vault_replace_text requires ifMatch or ifMatchGuard", { path: inputPath });
    }
    assertTextReplacementInput(inputPath, oldText, newText);
    const result = await this.#mutate(inputPath, precondition, true, "exact", previous => ({
      content: prepareTextReplacement(inputPath, previous!.content, oldText, newText),
      warnings: [],
    }));
    return { ...result, replacementCount: 1 };
  }
  async insertHeading(inputPath: string, instruction: unknown): Promise<VaultHeadingInsertionResult> {
    requireJson(instruction);
    // Capture structured placement and the precondition before the path lock.
    const serialized = JSON.stringify(instruction);
    if (Buffer.byteLength(serialized, "utf8") > MAX_HEADING_INSERT_INPUT_BYTES) {
      throw new VaultMutationError("too_large", "Heading insertion input exceeds 4 MiB", { path: inputPath });
    }
    const captured: unknown = JSON.parse(serialized);
    const precondition = captured && typeof captured === "object"
      ? parseVersionPrecondition(captured as VersionPreconditionInput) : undefined;
    if (!precondition && !this.managed) throw new VaultMutationError("if_match_required", "vault_insert_heading requires ifMatch or ifMatchGuard", { path: inputPath });
    let prepared!: PreparedHeadingInsertion;
    const result = await this.#mutate(inputPath, precondition, true, "insert", previous => {
      prepared = prepareHeadingInsertion(previous!, precondition ? captured : { ...captured as object, ifMatch: previous!.version });
      return { content: prepared.document, warnings: prepared.warnings };
    });
    // The callback verified this location before staging; report it only once
    // the same prepared bytes have passed the shared publication checks.
    return { ...result, headingPath: prepared.headingPath, headingLevel: prepared.headingLevel };
  }
  #validateText(inputPath: string, content: string): void {
    this.#sandbox.parse(inputPath);
    assertTextPath(inputPath);
    assertTextContent(inputPath, content);
    if (Buffer.byteLength(content, "utf8") > this.#maxBytes) {
      throw new VaultMutationError("too_large", "Mutation exceeds the configured exact-byte limit", { path: inputPath });
    }
  }
  async #snapshot(inputPath: string): Promise<Snapshot | undefined> {
    const resolved = await this.#sandbox.resolve(inputPath, { rejectNameAliases: true });
    let stats: BigIntStats;
    try { stats = await lstat(resolved.absolutePath, { bigint: true }); }
    catch (error) { if (hasCode(error, "ENOENT")) return undefined; throw error; }
    if (!stats.isFile() || stats.nlink !== 1n) {
      throw new VaultMutationError("unsafe_target", "Mutation target must be a regular file with one hard link; multiple hard links may indicate stale temporary cleanup residue", { path: inputPath });
    }
    const document = await readVaultDocument(this.#sandbox, inputPath, { maxBytes: this.#maxBytes });
    const after = await lstat(resolved.absolutePath, { bigint: true });
    if (!sameSnapshot(stats, after)) throw changed(inputPath);
    return { document, stats: after };
  }

  async #mutate(inputPath: string, explicit: VersionPrecondition | undefined, mustExist: boolean, edit: Edit,
    prepare: (previous: VaultDocumentReadResult | undefined) => { content: string; warnings: readonly Warning[] }): Promise<VaultMutationResult> {
    const relative = this.#sandbox.parse(inputPath);
    assertTextPath(inputPath);
    const reviewed = this.#review(relative, explicit);
    const precondition = edit === "reviewed" ? reviewed : explicit;
    return withPathLock(this.#sandbox.root, relative, async () => {
      const previous = await this.#snapshot(relative);
      if (previous) {
        if (precondition) assertVersionPrecondition(previous.document.version, precondition);
        else if (!this.managed || edit === "reviewed") throw new VaultMutationError("if_match_required",
          this.managed ? "Read the complete file on this connection before replacing it." : "Existing-file mutations require ifMatch or ifMatchGuard", { path: relative });
      } else {
        if (mustExist) throw new VaultDocumentNotFoundError(relative);
        if (reviewed) throw new VaultMutationError("version_conflict", "The versioned mutation target no longer exists", { path: relative });
      }
      const prepared = prepare(previous?.document);
      this.#validateText(relative, prepared.content);
      const bytes = Buffer.from(prepared.content, "utf8");
      const version = computeContentVersion(bytes);
      if (previous && this.#backups && edit !== "append" && previous.document.version !== version) {
        const prior = previous.document;
        if (edit !== "insert" || !onlyInserted(prior.content, prepared.content)) {
          if (edit === "insert") {
            if (!reviewed) throw new VaultMutationError("if_match_required", "This edit changes existing text. Read the complete file first.", { path: relative });
            assertVersionPrecondition(prior.version, reviewed);
          }
          await this.#backups.save(relative, Buffer.from(prior.content, "utf8"));
        }
      }
      const beforeSizeBytes = previous?.document.sizeBytes ?? 0;
      const parents = await ensureParentDirectories(this.#sandbox, relative);
      const destination = (await this.#sandbox.resolve(relative, { rejectNameAliases: true })).absolutePath;
      // Same directory => same filesystem and natural owner/group/default-ACL
      // inheritance. Dot-prefix + .tmp keeps artifacts out of all MCP discovery
      // and direct access through the shared protected-internal path policy.
      const temporary = path.join(path.dirname(destination), `.obsidian-mcp-${randomUUID()}.tmp`);
      let identity: BigIntStats | undefined;
      let file: FileHandle | undefined;
      let temporaryExists = false;
      let published = false;
      let failure: unknown;
      let cleanupFailure: unknown;
      try {
        await this.#sandbox.resolve(relative, { rejectNameAliases: true });
        await checkDirectories(parents, relative);
        // Default creation mode: OS umask/default ACLs decide access. No chmod,
        // chown, ACL editor or post-creation permissions hook exists here.
        file = await open(temporary, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL |
          (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
        temporaryExists = true;
        identity = await file.stat({ bigint: true });
        await this.#io.writeFile(file, bytes);
        // One pre-publication file fsync; no directory fsync or durability state.
        await this.#io.syncFile(file);
        const ready = await file.stat({ bigint: true });
        if (!ready.isFile() || ready.nlink !== 1n || ready.size !== BigInt(bytes.length) || !sameIdentity(identity, ready)) {
          throw new VaultMutationError("temporary_changed", "Temporary file changed before publication");
        }
        await this.#io.closeFile(file); file = undefined;
        const finalPath = await this.#sandbox.resolve(relative, { rejectNameAliases: true });
        await checkDirectories(parents, relative);
        if (!sameSnapshot(ready, await lstat(temporary, { bigint: true }))) {
          throw new VaultMutationError("temporary_changed", "Temporary file changed before publication");
        }
        // Exact bytes and metadata are checked after staging, with no rebase or
        // transparent retry. This checkpoint is not a CAS with external Sync.
        const current = await this.#snapshot(relative);
        if (previous) {
          if (!current) throw changed(relative);
          // A short initial guard never weakens the full in-flight byte pin.
          assertVersionMatch(current.document.version, previous.document.version);
          if (!sameSnapshot(previous.stats, current.stats)) throw changed(relative);
          await this.#io.rename(temporary, finalPath.absolutePath);
          temporaryExists = false; // Rename consumed the temporary name.
        } else {
          if (current) throw changed(relative);
          try { await this.#io.link(temporary, finalPath.absolutePath); }
          catch (error) { if (hasCode(error, "EEXIST")) throw changed(relative); throw error; }
        }
        published = true;
        this.#reads.delete(relative);
      } catch (error) { failure = error; }
      try {
        if (file) await file.close();
        if (temporaryExists) {
          const parentRelative = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : "";
          await this.#sandbox.resolve(parentRelative, { allowRoot: true, rejectNameAliases: true });
          await checkDirectories(parents, relative);
          const remaining = await lstat(temporary, { bigint: true });
          if (!identity || !sameIdentity(identity, remaining)) throw new Error("Temporary file identity changed");
          await this.#io.unlink(temporary);
        }
      } catch (error) { if (!hasCode(error, "ENOENT")) cleanupFailure = error; }
      if (!published) {
        if (cleanupFailure) throw new VaultMutationError("cleanup_failed", "Mutation was not published; a protected temporary file may remain", { path: relative }, { cause: new AggregateError([failure, cleanupFailure]) });
        if (hasCode(failure, "EXDEV")) throw new VaultMutationError("cross_device", "Atomic publication requires the same filesystem", { path: relative }, { cause: failure });
        throw failure;
      }
      // A successful create is still successful if its extra hidden hard-link
      // name cannot be cleaned. Warn instead of inviting a repeated append.
      const warnings = [...prepared.warnings, ...(cleanupFailure ? [{ code: "temporary_cleanup_failed" as const,
        message: "The note was saved, but a protected temporary file remains; filesystem cleanup is needed." }] : [])];
      return { message: "OK", path: relative, version, versionGuard: getVersionGuard(version), beforeSizeBytes, sizeBytes: bytes.length, created: previous === undefined,
        ...(warnings.length ? { warnings } : {}) };
    });
  }

}
