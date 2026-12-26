import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { MAX_VAULT_DOCUMENT_BYTES, readVaultFileBytes } from "../file/read-vault-document.js";
import { VaultPathError, type VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";
import { hasCode, parentPath, sameIdentity, sameSnapshot, type DirectoryIdentity } from "./filesystem-checks.js";
import { changed, VaultMutationError } from "./mutation-errors.js";

const MAX_ENTRIES = 4096, MAX_DEPTH = 64, MAX_BYTES = 256 * 1024 * 1024;
const MAX_SAMPLES = 12, SAMPLE_BYTES = 8192;

export interface DirectorySummary {
  readonly files: number;
  readonly subdirectories: number;
  readonly sizeBytes: number;
}

function tooLarge(): never {
  throw new VaultMutationError("too_large",
    "Directory move limits: 4096 descendants, 64 levels, 64 MiB per file and 256 MiB total.");
}

export function crossDevice(): never {
  throw new VaultMutationError("cross_device", "Directory moves require one filesystem. No copy fallback.");
}

export function alreadyExists(): never {
  throw new VaultMutationError("destination_exists", "Directory destination must be absent. Cannot overwrite or merge.");
}

async function directory(sandbox: VaultPathSandbox, relative: string): Promise<DirectoryIdentity> {
  const { absolutePath } = await sandbox.resolve(relative, { allowRoot: true, mustExist: true, rejectNameAliases: true });
  const stats = await lstat(absolutePath, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new VaultMutationError("unsafe_target", "Expected a real directory", { path: relative });
  }
  return { absolutePath, stats };
}

async function absent(sandbox: VaultPathSandbox, source: string, target: string) {
  // On case-sensitive filesystems a case-only rename may have exactly one
  // spelling alias: the source itself, already checked for other aliases.
  const caseOnly = parentPath(source) === parentPath(target) && source.toLowerCase() === target.toLowerCase();
  const { absolutePath } = await sandbox.resolve(target, { rejectNameAliases: !caseOnly });
  try { await lstat(absolutePath); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return absolutePath;
    throw error;
  }
  alreadyExists();
}

/** Hash the complete tree, including empty directories, without returning or
 * retaining note contents. No hidden, unsafe or unexamined entries may move. */
export async function directorySnapshot(sandbox: VaultPathSandbox, source: VaultRelativePath, target: VaultRelativePath) {
  const from = await directory(sandbox, parentPath(source)), to = await directory(sandbox, parentPath(target));
  const root = await directory(sandbox, source);
  const destination = await absent(sandbox, source, target);
  if (root.stats.dev !== from.stats.dev || root.stats.dev !== to.stats.dev) crossDevice();

  const hash = createHash("sha256");
  for (const { stats } of [from, to]) hash.update(JSON.stringify([String(stats.dev), String(stats.ino)]));
  const entries: DirectoryIdentity[] = [];
  const summary = { files: 0, subdirectories: 0, sizeBytes: 0 };
  const samplePaths: string[] = [];
  let count = 0, sampleBytes = 0;

  function record(relative: string, entry: DirectoryIdentity, version?: string) {
    const s = entry.stats;
    hash.update(JSON.stringify([relative, version ?? "directory", ...[s.dev, s.ino, s.size, s.mtimeNs,
      s.ctimeNs, s.birthtimeNs, s.mode, s.nlink, s.uid, s.gid].map(String)]));
    entries.push(entry);
    const length = Buffer.byteLength(JSON.stringify(relative)) + 1;
    if (relative !== source && samplePaths.length < MAX_SAMPLES && sampleBytes + length <= SAMPLE_BYTES) {
      samplePaths.push(relative);
      sampleBytes += length;
    }
  }

  async function walk(relative: string, dir: DirectoryIdentity, depth: number): Promise<void> {
    record(relative, dir);
    const resolved = await sandbox.resolve(relative, { mustExist: true });
    if (!sameSnapshot(dir.stats, await lstat(resolved.absolutePath, { bigint: true }))) throw changed(source);
    const names: string[] = [];
    const spellings = new Set<string>();
    // Node 22's DirOptions types omit the supported raw-buffer encoding.
    for await (const child of await opendir(dir.absolutePath, { encoding: "buffer" as BufferEncoding })) {
      if (++count > MAX_ENTRIES || depth >= MAX_DEPTH) tooLarge();
      const raw = child.name;
      if (Buffer.isBuffer(raw) && !isUtf8(raw)) {
        throw new VaultMutationError("unsafe_target", "Directory contains a non-UTF-8 name");
      }
      const name = raw.toString();
      const key = name.normalize("NFC").toLowerCase();
      if (spellings.has(key)) throw new VaultPathError("filename_conflict", source, "Directory contains conflicting spellings");
      spellings.add(key);
      names.push(name);
    }
    for (const name of names.sort()) {
      if (name.startsWith(".")) throw new VaultPathError("protected_path", source, "Directory contains a hidden entry");
      const path = sandbox.parse(relative + "/" + name);
      sandbox.parse(target + path.slice(source.length));
      const absolutePath = join(dir.absolutePath, name);
      const stats = await lstat(absolutePath, { bigint: true });
      if (stats.isSymbolicLink()) throw new VaultPathError("symlink_traversal", source, "Directory contains a symbolic link");
      if (stats.dev !== root.stats.dev) crossDevice();
      const entry = { absolutePath, stats };
      if (stats.isDirectory()) {
        summary.subdirectories++;
        await walk(path, entry, depth + 1);
      } else {
        if (!stats.isFile() || stats.nlink !== 1n) {
          throw new VaultMutationError("unsafe_target", "Directory contains a special file or additional hard link");
        }
        if (stats.size > BigInt(Math.min(MAX_VAULT_DOCUMENT_BYTES, MAX_BYTES - summary.sizeBytes))) tooLarge();
        const { version, sizeBytes } = await readVaultFileBytes(sandbox, path, { maxBytes: Number(stats.size) });
        if (sizeBytes !== Number(stats.size)) throw changed(source);
        summary.files++;
        summary.sizeBytes += sizeBytes;
        record(path, entry, version);
      }
    }
  }
  await walk(source, root, 0);

  // Revisit earlier entries after hashing the last one or scanning references.
  // The final synchronous syscall is still not a CAS with external editors.
  const verify = async () => {
    for (const entry of entries) {
      if (!sameSnapshot(entry.stats, await lstat(entry.absolutePath, { bigint: true }))) throw changed(source);
    }
    for (const [path, previous] of [[parentPath(source), from], [parentPath(target), to]] as const) {
      if (!sameIdentity(previous.stats, (await directory(sandbox, path)).stats)) throw changed(source);
    }
    if (!sameSnapshot(root.stats, (await directory(sandbox, source)).stats)) throw changed(source);
    await absent(sandbox, source, target);
  };
  return { digest: hash.digest("hex"), summary, samplePaths, root, destination, from, to, verify };
}
