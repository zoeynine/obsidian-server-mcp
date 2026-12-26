import { constants, lstatSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, toNamespacedPath } from "node:path";
import { constants as os } from "node:os";
import { sameIdentity, sameSnapshot, type DirectoryIdentity } from "./filesystem-checks.js";
import { VaultMutationError } from "./mutation-errors.js";

export function unavailable(): VaultMutationError {
  return new VaultMutationError("directory_move_unavailable",
    "Atomic no-replace directory rename is unavailable on this host or filesystem. No copy or replacement was attempted.");
}

function checkSource(source: DirectoryIdentity): void {
  if (!sameSnapshot(source.stats, lstatSync(source.absolutePath, { bigint: true }))) {
    throw new VaultMutationError("target_changed", "Directory changed before publication. Preview again.");
  }
}

async function bindRename() {
  // Load the native bridge only for directory moves. Bind fixed system symbols;
  // no executable, library name, signature or flag comes from a tool argument.
  const koffi = await import("koffi");
  if (process.platform === "linux") {
    const { errno } = os;
    const rename = koffi.load(null).func("int renameat2(int, const char *, int, const char *, unsigned int)");
    return async (source: DirectoryIdentity, target: string, from: DirectoryIdentity, to: DirectoryIdentity) => {
      const handles: FileHandle[] = [];
      async function pin(parent: DirectoryIdentity) {
        const handle = await open(parent.absolutePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        handles.push(handle);
        if (!sameIdentity(parent.stats, await handle.stat({ bigint: true }))) {
          throw new VaultMutationError("target_changed", "Directory parent changed. Preview again.");
        }
        return handle.fd;
      }
      try {
        const left = await pin(from), right = await pin(to);
        checkSource(source);
        const RENAME_NOREPLACE = 1;
        if (rename(left, basename(source.absolutePath), right, basename(target), RENAME_NOREPLACE) !== 0) {
          const code = koffi.errno();
          if (code === errno.EEXIST || code === errno.ENOTEMPTY) throw osError("EEXIST");
          if (code === errno.EXDEV) throw osError("EXDEV");
          if (code === errno.EPERM || code === errno.EACCES || code === errno.EROFS) throw osError("EACCES");
          if (code === errno.EINVAL || code === errno.ENOSYS || code === errno.ENOTSUP) throw unavailable();
          throw osError("EIO");
        }
      } finally {
        // A close error after a successful rename cannot undo publication.
        await Promise.allSettled(handles.map(handle => handle.close()));
      }
    };
  }
  if (process.platform === "win32") {
    const system = koffi.load("kernel32.dll");
    const rename = system.func("int __stdcall MoveFileExW(str16, str16, uint32_t)");
    const lastError = system.func("uint32_t __stdcall GetLastError()");
    return async (source: DirectoryIdentity, target: string, from: DirectoryIdentity, to: DirectoryIdentity) => {
      for (const parent of [from, to]) {
        if (!sameIdentity(parent.stats, lstatSync(parent.absolutePath, { bigint: true }))) {
          throw new VaultMutationError("target_changed", "Directory parent changed. Preview again.");
        }
      }
      checkSource(source);
      // Zero flags: neither REPLACE_EXISTING nor COPY_ALLOWED.
      if (!rename(toNamespacedPath(source.absolutePath), toNamespacedPath(target), 0)) {
        const code = lastError();
        if (code === 80 || code === 183) throw osError("EEXIST");
        if (code === 17) throw osError("EXDEV");
        if (code === 5 || code === 32) throw osError("EACCES");
        throw osError("EIO");
      }
    };
  }
  throw unavailable();
}

function osError(code: string) {
  return Object.assign(new Error("Directory rename failed"), { code });
}

let binding: ReturnType<typeof bindRename> | undefined;
/** Plain fs.rename can replace an empty directory. Never fall back to it. */
export async function renameDirectoryNoReplace(source: DirectoryIdentity, target: string,
  from: DirectoryIdentity, to: DirectoryIdentity): Promise<void> {
  const rename = await (binding ??= bindRename()).catch(() => { throw unavailable(); });
  await rename(source, target, from, to);
}
