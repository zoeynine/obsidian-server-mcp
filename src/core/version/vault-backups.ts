import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rmdir, unlink, link, type FileHandle } from "node:fs/promises";
import { hasCode, sameIdentity, sameSnapshot } from "../mutation/filesystem-checks.js";
import { VaultMutationError } from "../mutation/mutation-errors.js";
import { withPathLock } from "../mutation/path-lock.js";
import { parseVaultRelativePath, type ResolvedVaultPath, type VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";

const directoryName = ".obsidian-mcp-backups";
const magic = "OBSIDIAN-MCP-BACKUP 1 ";
const filePattern = /^v1-([a-f0-9]{64})\.bak$/u;
const day = 24 * 60 * 60 * 1000;
const retention = 30 * day;
const headerLimit = 64 * 1024;
const readFlags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
type Directory = ResolvedVaultPath & { readonly stats: BigIntStats };
interface RecordMetadata { readonly path: VaultRelativePath; readonly savedAt: string; readonly size: number }
interface BackupRecord {
  readonly absolutePath: string;
  readonly stats: BigIntStats;
  readonly metadata: RecordMetadata;
  readonly savedAt: number;
}

function fingerprint(path: string, bytes: Uint8Array): string {
  return createHash("sha256").update(path, "utf8").update("\0").update(bytes).digest("hex");
}
function failure(path?: VaultRelativePath): VaultMutationError {
  // Filesystem errors can include absolute paths. Do not expose their causes.
  return new VaultMutationError("backup_failed", "The Vault backup could not be handled safely; no original file was overwritten", path ? { path } : {});
}

/** Each v1-<path-and-content SHA-256>.bak contains a magic-prefixed JSON line
 * with path/savedAt/size, then the exact original bytes. For offline recovery,
 * read that first line and copy every byte after its LF to the chosen path.
 * savedAt is renewed on duplicate saves; original note timestamps are unused.
 */
export class VaultBackups {
  readonly #sandbox: VaultPathSandbox;
  constructor(sandbox: VaultPathSandbox) { this.#sandbox = sandbox; }

  async save(path: VaultRelativePath, bytes: Uint8Array): Promise<void> {
    let relative: VaultRelativePath | undefined;
    try {
      relative = this.#sandbox.parse(path);
      // Capture caller-owned bytes before the first asynchronous operation.
      const content = Buffer.from(bytes);
      await this.#sandbox.resolve(relative, { mustExist: true, rejectNameAliases: true });
      const name = `v1-${fingerprint(relative, content)}.bak`;
      await withPathLock(this.#sandbox.root, `${directoryName}/${name}`, async () => {
        const directory = (await this.#directory(true))!;
        await this.#locked(directory, name, false, async lock => {
          const previous = await this.#record(name);
          if (previous === null) throw failure(relative);
          // Never shorten retention if the host clock moves backwards.
          const savedAt = Math.max(Date.now(), previous?.savedAt ?? -Infinity);
          const metadata: RecordMetadata = { path: relative!, savedAt: new Date(savedAt).toISOString(), size: content.length };
          const header = Buffer.from(magic + JSON.stringify(metadata) + "\n", "utf8");
          if (header.length > headerLimit) throw failure(relative);
          await this.#publish(directory, lock, name, header, content, previous);
        });
      });
    } catch { throw failure(relative); }
  }

  async cleanup(): Promise<void> {
    try {
      const directory = await this.#directory(false);
      if (!directory) return;
      const cutoff = Date.now() - retention;
      for (const entry of await readdir(directory.absolutePath, { withFileTypes: true })) {
        if (!entry.isFile() || !filePattern.test(entry.name)) continue;
        // Discovery supplies the exact generated name. Fresh headers need no
        // body hashing, cross-process lock or repeated directory alias scan.
        const candidate = await this.#record(entry.name, { expiredBefore: cutoff, headerOnly: true, rejectNameAliases: false });
        if (!candidate) continue;
        await withPathLock(this.#sandbox.root, `${directoryName}/${entry.name}`, () =>
          this.#locked(directory, entry.name, true, async lock => {
            // A save may have renewed it after discovery. Recheck its header
            // under the lock before verifying any expired content for removal.
            const record = await this.#record(entry.name, { expiredBefore: cutoff, rejectNameAliases: false });
            if (!record) return;
            await this.#check(directory, lock, false);
            const current = await this.#sandbox.resolveInternalBackups(entry.name, { mustExist: true });
            if (!sameSnapshot(record.stats, await lstat(current.absolutePath, { bigint: true }))) return;
            await unlink(current.absolutePath);
            await this.#syncDirectory(directory.absolutePath);
          }, false));
      }
    } catch { throw failure(); }
  }

  /** Cleanup is best effort in the background. Explicit cleanup() reports a
   * failure, and save() always refuses to authorize an unverified backup.
   */
  start(): () => void {
    let active = true;
    const run = () => { if (active) void this.cleanup().catch(() => {}); };
    run();
    const timer = setInterval(run, day);
    timer.unref();
    return () => { active = false; clearInterval(timer); };
  }

  async #directory(create: boolean): Promise<Directory | undefined> {
    const initial = await this.#sandbox.resolveInternalBackups("", { rejectNameAliases: true });
    if (create) {
      try { await mkdir(initial.absolutePath, { mode: 0o700 }); }
      catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    }
    let stats: BigIntStats;
    try { stats = await lstat(initial.absolutePath, { bigint: true }); }
    catch (error) { if (!create && hasCode(error, "ENOENT")) return undefined; throw error; }
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw failure();
    const checked = await this.#sandbox.resolveInternalBackups("", { mustExist: true, rejectNameAliases: true });
    if (!sameIdentity(stats, await lstat(checked.absolutePath, { bigint: true }))) throw failure();
    return { ...checked, stats };
  }

  async #check(directory: Directory, lock?: Directory, rejectNameAliases = true): Promise<void> {
    const checked = await this.#sandbox.resolveInternalBackups("", { mustExist: true, rejectNameAliases });
    if (!sameIdentity(directory.stats, await lstat(checked.absolutePath, { bigint: true }))) throw failure();
    if (lock) {
      const child = lock.relativePath.slice(directoryName.length + 1);
      const resolved = await this.#sandbox.resolveInternalBackups(child, { mustExist: true, rejectNameAliases });
      const stats = await lstat(resolved.absolutePath, { bigint: true });
      if (!stats.isDirectory() || !sameIdentity(lock.stats, stats)) throw failure();
    }
  }

  /** An exclusive directory orders refresh and expiry across host instances.
   * A busy or abandoned lock is never taken over or removed by another owner.
   */
  async #locked(directory: Directory, name: string, skipBusy: boolean, operation: (lock: Directory) => Promise<void>,
    rejectNameAliases = true): Promise<void> {
    await this.#check(directory, undefined, rejectNameAliases);
    const child = "lock-" + filePattern.exec(name)![1];
    const resolved = await this.#sandbox.resolveInternalBackups(child, { rejectNameAliases });
    try { await mkdir(resolved.absolutePath, { mode: 0o700 }); }
    catch (error) {
      if (skipBusy && hasCode(error, "EEXIST")) return;
      throw error;
    }
    const lock = { ...resolved, stats: await lstat(resolved.absolutePath, { bigint: true }) };
    try {
      await this.#check(directory, lock, rejectNameAliases);
      await operation(lock);
    } finally {
      await this.#check(directory, lock, rejectNameAliases);
      await rmdir(lock.absolutePath); // Empty, identity-checked reservation only.
      await this.#syncDirectory(directory.absolutePath);
    }
  }

  /** undefined means missing; null means an unowned, unsafe or invalid file. */
  async #record(name: string, options: { readonly expiredBefore?: number; readonly headerOnly?: boolean;
    readonly rejectNameAliases?: boolean } = {}): Promise<BackupRecord | null | undefined> {
    const rejectNameAliases = options.rejectNameAliases ?? true;
    const resolved = await this.#sandbox.resolveInternalBackups(name, { rejectNameAliases });
    let stats: BigIntStats;
    try { stats = await lstat(resolved.absolutePath, { bigint: true }); }
    catch (error) { if (hasCode(error, "ENOENT")) return undefined; throw error; }
    if (!stats.isFile() || stats.nlink !== 1n || stats.size === 0n) return null;
    const handle = await open(resolved.absolutePath, readFlags);
    try {
      if (!sameSnapshot(stats, await handle.stat({ bigint: true }))) return null;
      const prefix = Buffer.alloc(Number(stats.size < BigInt(headerLimit) ? stats.size : BigInt(headerLimit)));
      let filled = 0, end = -1;
      while (filled < prefix.length && end < 0) {
        const { bytesRead } = await handle.read(prefix, filled, Math.min(256, prefix.length - filled), filled);
        if (!bytesRead) return null;
        filled += bytesRead;
        end = prefix.subarray(0, filled).indexOf(10);
      }
      if (end < 0) return null;
      let metadata: RecordMetadata, savedAt: number;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(prefix.subarray(0, end));
        if (!text.startsWith(magic)) return null;
        const value: unknown = JSON.parse(text.slice(magic.length));
        if (!value || typeof value !== "object" || Array.isArray(value) ||
            Object.keys(value).length !== 3 || !("path" in value) || !("savedAt" in value) || !("size" in value) ||
            typeof value.path !== "string" || typeof value.savedAt !== "string" ||
            typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0) return null;
        const source = parseVaultRelativePath(value.path);
        if (source.split("/").some(part => part.startsWith("."))) return null;
        savedAt = Date.parse(value.savedAt);
        if (!Number.isFinite(savedAt) || new Date(savedAt).toISOString() !== value.savedAt) return null;
        metadata = { path: source, savedAt: value.savedAt, size: value.size };
      } catch { return null; }
      if (BigInt(end + 1) + BigInt(metadata.size) !== stats.size) return null;
      if (options.expiredBefore !== undefined && savedAt >= options.expiredBefore) return null;
      if (!options.headerOnly) {
        const hash = createHash("sha256").update(metadata.path, "utf8").update("\0");
        const chunk = Buffer.alloc(64 * 1024);
        let position = end + 1, remaining = metadata.size;
        while (remaining) {
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, remaining), position);
          if (!bytesRead) return null;
          hash.update(chunk.subarray(0, bytesRead));
          position += bytesRead;
          remaining -= bytesRead;
        }
        if (hash.digest("hex") !== filePattern.exec(name)?.[1]) return null;
      }
      if (!sameSnapshot(stats, await handle.stat({ bigint: true }))) return null;
      const current = await this.#sandbox.resolveInternalBackups(name, { mustExist: true, rejectNameAliases });
      if (!sameSnapshot(stats, await lstat(current.absolutePath, { bigint: true }))) return null;
      return { absolutePath: resolved.absolutePath, stats, metadata, savedAt };
    } finally { await handle.close(); }
  }

  async #publish(directory: Directory, lock: Directory, name: string, header: Uint8Array, bytes: Uint8Array,
    previous: BackupRecord | undefined): Promise<void> {
    const child = "tmp-" + randomUUID();
    let temporary: ResolvedVaultPath | undefined, identity: BigIntStats | undefined, handle: FileHandle | undefined;
    let present = false;
    try {
      await this.#check(directory, lock);
      temporary = await this.#sandbox.resolveInternalBackups(child, { rejectNameAliases: true });
      handle = await open(temporary.absolutePath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL |
        (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
      present = true;
      identity = await handle.stat({ bigint: true });
      await handle.writeFile(header);
      await handle.writeFile(bytes);
      await handle.sync();
      const ready = await handle.stat({ bigint: true });
      if (!ready.isFile() || ready.nlink !== 1n || !sameIdentity(identity, ready) || ready.size !== BigInt(header.byteLength + bytes.byteLength)) throw failure();
      await handle.close(); handle = undefined;
      await this.#check(directory, lock);
      await this.#sandbox.resolveInternalBackups(child, { mustExist: true, rejectNameAliases: true });
      if (!sameSnapshot(ready, await lstat(temporary.absolutePath, { bigint: true }))) throw failure();
      const target = await this.#sandbox.resolveInternalBackups(name, { rejectNameAliases: true });
      if (previous) {
        if (!sameSnapshot(previous.stats, await lstat(target.absolutePath, { bigint: true }))) throw failure();
        await rename(temporary.absolutePath, target.absolutePath);
        present = false;
      } else {
        // Publication must not replace an unowned file that raced into this name.
        await link(temporary.absolutePath, target.absolutePath);
        await this.#check(directory, lock);
        await this.#sandbox.resolveInternalBackups(child, { mustExist: true, rejectNameAliases: true });
        if (!sameIdentity(identity, await lstat(temporary.absolutePath, { bigint: true }))) throw failure();
        await unlink(temporary.absolutePath);
        present = false;
      }
      await this.#check(directory, lock);
      await this.#syncDirectory(directory.absolutePath);
      await this.#syncDirectory(this.#sandbox.root);
    } finally {
      if (handle) await handle.close();
      if (present && temporary && identity) {
        await this.#check(directory, lock);
        await this.#sandbox.resolveInternalBackups(child, { mustExist: true, rejectNameAliases: true });
        if (sameIdentity(identity, await lstat(temporary.absolutePath, { bigint: true }))) await unlink(temporary.absolutePath);
      }
    }
  }

  async #syncDirectory(path: string): Promise<void> {
    // Node cannot fsync directory handles on Windows. Linux publication syncs
    // both the backup directory and Vault root after syncing the file itself.
    if (process.platform === "win32") return;
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); }
    finally { await handle.close(); }
  }
}
