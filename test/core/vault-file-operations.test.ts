import * as assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { VaultPathError, VaultPathSandbox } from "../../src/core/path/vault-path.js";
import { computeContentVersion, getVersionGuard, VersionConflictError, VersionGuardConflictError } from "../../src/core/version/content-version.js";
import { VaultMutationError, VaultMutationStore } from "../../src/core/mutation/vault-mutations.js";
import { nativeMutationIO, type MutationIO } from "../../src/core/mutation/mutation-io.js";
import { deleteVaultFile, moveVaultFile } from "../../src/core/mutation/file-operations.js";
import { VaultBackups } from "../../src/core/version/vault-backups.js";
import { listVaultFiles, listVaultTags, readVaultDocument, searchVaultQuery } from "../../src/core/index.js";

async function fixture(t: TestContext, io: MutationIO = nativeMutationIO) {
  const temporary = path.resolve(".test-dist", ".test-tmp");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(path.join(temporary, "obsidian-file-ops-"));
  const vault = path.join(root, "vault");
  await mkdir(vault);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const sandbox = await VaultPathSandbox.create(vault);
  const store = await VaultMutationStore.create(sandbox, { io });
  return { root, vault, sandbox, store };
}
const code = (expected: string) => (e: unknown) => e instanceof VaultMutationError && e.code === expected;
const errno = (value: string) => Object.assign(new Error(`injected ${value}`), { code: value });
const missing = (filename: string) => assert.rejects(lstat(filename), { code: "ENOENT" });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function backupRecorder(t: TestContext, sandbox: VaultPathSandbox,
  beforeSave?: (relative: string, bytes: Uint8Array) => Promise<void>) {
  const backups = new VaultBackups(sandbox);
  const saved: { path: string; bytes: Buffer }[] = [];
  t.mock.method(backups, "save", async (relative: string, bytes: Uint8Array) => {
    await beforeSave?.(relative, bytes);
    saved.push({ path: relative, bytes: Buffer.from(bytes) });
  });
  return { backups, saved };
}

test("managed moves and deletions require a reviewed source before creating backups", async t => {
  const f = await fixture(t);
  const policy = backupRecorder(t, f.sandbox);
  await writeFile(path.join(f.vault, "source.md"), "current");
  await assert.rejects(moveVaultFile(f.sandbox, "source.md", "new.md", {}, nativeMutationIO, policy), code("if_match_required"));
  await assert.rejects(moveVaultFile(f.sandbox, "source.md", "source.md", {}, nativeMutationIO, policy), code("if_match_required"));
  await assert.rejects(deleteVaultFile(f.sandbox, "source.md", {}, nativeMutationIO, policy), code("if_match_required"));
  const stale = { ifMatchGuard: getVersionGuard(computeContentVersion("old")) };
  await assert.rejects(moveVaultFile(f.sandbox, "source.md", "new.md", stale, nativeMutationIO, policy), VersionGuardConflictError);
  await assert.rejects(deleteVaultFile(f.sandbox, "source.md", stale, nativeMutationIO, policy), VersionGuardConflictError);
  assert.deepEqual(policy.saved, []);
  assert.deepEqual(await readdir(f.vault), ["source.md"]);
  assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "current");
});

test("managed trash and permanent deletion save exact binary bytes before removing the source", async t => {
  for (const permanent of [false, true]) await t.test(String(permanent), async t => {
    const f = await fixture(t);
    const bytes = Buffer.from([0, 255, 254, 13, 10]);
    const file = path.join(f.vault, "asset.png");
    await writeFile(file, bytes);
    const policy = backupRecorder(t, f.sandbox, async (relative, original) => {
      assert.equal(relative, "asset.png");
      assert.deepEqual(original, bytes);
      assert.deepEqual(await readFile(file), bytes);
    });
    const version = computeContentVersion(bytes);
    const condition = permanent ? { ifMatchGuard: getVersionGuard(version) } : { ifMatch: version };
    const result = await deleteVaultFile(f.sandbox, "asset.png", { permanent, ...condition }, nativeMutationIO, policy);
    assert.equal(result.permanent, permanent);
    assert.deepEqual(policy.saved, [{ path: "asset.png", bytes }]);
    await missing(file);
    if (!result.permanent) assert.deepEqual(await readFile(path.join(f.vault, result.trashPath)), bytes);
  });
});

test("managed moves back up only a reviewed overwritten destination and preserve its original bytes", async t => {
  const f = await fixture(t);
  const source = Buffer.from([0, 255, 1]);
  const destination = Buffer.from([254, 0, 13, 10]);
  const sourceFile = path.join(f.vault, "source.png"), targetFile = path.join(f.vault, "target.png");
  const condition = { ifMatch: computeContentVersion(source), allowOverwrite: true };
  const policy = backupRecorder(t, f.sandbox, async (relative, bytes) => {
    assert.equal(relative, "target.png");
    assert.deepEqual(bytes, destination);
    assert.deepEqual(await readFile(sourceFile), source);
    assert.deepEqual(await readFile(targetFile), destination);
  });
  await writeFile(sourceFile, source);
  await moveVaultFile(f.sandbox, "source.png", "new.png", condition, nativeMutationIO, policy);
  assert.deepEqual(policy.saved, []);
  await rename(path.join(f.vault, "new.png"), sourceFile);
  const expected = { ...policy, destinationVersion: computeContentVersion(destination) };
  await assert.rejects(moveVaultFile(f.sandbox, "source.png", "target.png", condition, nativeMutationIO, expected), code("target_changed"));
  await writeFile(targetFile, destination);
  await assert.rejects(moveVaultFile(f.sandbox, "source.png", "target.png", { ifMatch: condition.ifMatch }, nativeMutationIO, expected), code("destination_exists"));
  await assert.rejects(moveVaultFile(f.sandbox, "source.png", "target.png", condition, nativeMutationIO, policy), code("if_match_required"));
  await assert.rejects(moveVaultFile(f.sandbox, "source.png", "target.png", condition, nativeMutationIO,
    { ...policy, destinationVersion: computeContentVersion("stale") }), VersionConflictError);
  assert.deepEqual(policy.saved, []);
  await moveVaultFile(f.sandbox, "source.png", "target.png", condition, nativeMutationIO, expected);
  assert.deepEqual(policy.saved, [{ path: "target.png", bytes: destination }]);
  await missing(sourceFile);
  assert.deepEqual(await readFile(targetFile), source);
});

test("managed moves keep a raced-in new destination when overwrite was allowed without a destination read", async t => {
  const f = await fixture(t);
  const policy = backupRecorder(t, f.sandbox);
  await writeFile(path.join(f.vault, "source.md"), "source");
  const io = { ...nativeMutationIO, link: async (source: string, target: string) => {
    await writeFile(target, "raced-in", { flag: "wx" });
    await nativeMutationIO.link(source, target);
  } };
  await assert.rejects(moveVaultFile(f.sandbox, "source.md", "target.md",
    { ifMatch: computeContentVersion("source"), allowOverwrite: true }, io, policy), code("destination_exists"));
  assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "source");
  assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), "raced-in");
  assert.deepEqual(policy.saved, []);
});

test("managed operations stop on a failed backup and recheck files changed during a successful backup", async t => {
  for (const operation of ["trash", "permanent", "move"] as const) await t.test(operation, async t => {
    const f = await fixture(t);
    const sourceFile = path.join(f.vault, "source.md"), targetFile = path.join(f.vault, "target.md");
    await writeFile(sourceFile, "source"); await writeFile(targetFile, "target");
    const backups = new VaultBackups(f.sandbox);
    const policy = { backups, destinationVersion: computeContentVersion("target") };
    const save = t.mock.method(backups, "save", async () => { throw new Error("backup unavailable"); });
    const run = () => operation === "move"
      ? moveVaultFile(f.sandbox, "source.md", "target.md", { ifMatch: computeContentVersion("source"), allowOverwrite: true }, nativeMutationIO, policy)
      : deleteVaultFile(f.sandbox, "source.md", { ifMatch: computeContentVersion("source"), permanent: operation === "permanent" }, nativeMutationIO, policy);
    await assert.rejects(run(), /backup unavailable/u);
    assert.deepEqual(await readdir(f.vault), ["source.md", "target.md"]);
    assert.equal(await readFile(sourceFile, "utf8"), "source");
    assert.equal(await readFile(targetFile, "utf8"), "target");
    const changingFile = operation === "move" ? targetFile : sourceFile;
    save.mock.mockImplementation(async () => { await writeFile(changingFile, "external edit"); });
    await assert.rejects(run(), VersionConflictError);
    assert.equal(await readFile(changingFile, "utf8"), "external edit");
    if (operation === "move") assert.equal(await readFile(sourceFile, "utf8"), "source");
  });
});

test("move follows pinned destination normalization, directory suffix, overwrite flag and OK shape", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from([0, 255, 254, 1]);
  await writeFile(path.join(f.vault, "image.png"), bytes);
  assert.deepEqual(await f.store.move("image.png", "  archive\\nested//  "), {
    message: "OK", oldPath: "image.png", newPath: "archive/nested/image.png",
  });
  await missing(path.join(f.vault, "image.png"));
  assert.deepEqual(await readFile(path.join(f.vault, "archive/nested/image.png")), bytes);
  await f.store.move("archive/nested/image.png", "");
  await writeFile(path.join(f.vault, "destination.png"), "old destination");
  await assert.rejects(f.store.move("image.png", "destination.png"), code("destination_exists"));
  assert.equal(await readFile(path.join(f.vault, "destination.png"), "utf8"), "old destination");
  await f.store.move("image.png", "destination.png", { allowOverwrite: true });
  await missing(path.join(f.vault, "image.png"));
  assert.deepEqual(await readFile(path.join(f.vault, "destination.png")), bytes);
  assert.deepEqual(await f.store.move("missing.md", "missing.md"), { message: "OK", oldPath: "missing.md", newPath: "missing.md" });
  await assert.rejects(f.store.move("missing.md", "other.md"), code("not_found"));
});

test("move retains source bytes and leaves referring notes unchanged", async t => {
  const f = await fixture(t);
  const content = "\uFEFF# Title\r\nbody\r\n";
  await writeFile(path.join(f.vault, "note.md"), content);
  await writeFile(path.join(f.vault, "referrer.md"), "[[note]]");
  await assert.rejects(f.store.move("note.md", "new.md", { ifMatch: computeContentVersion(content.slice(1)) }), VersionConflictError);
  await f.store.move("note.md", "new.md", { ifMatch: computeContentVersion(content) });
  assert.equal(await readFile(path.join(f.vault, "new.md"), "utf8"), content);
  assert.equal(await readFile(path.join(f.vault, "referrer.md"), "utf8"), "[[note]]");
  assert.equal((await lstat(path.join(f.vault, "new.md"))).nlink, 1);
});

test("default move never clobbers a destination created at the final syscall", async t => {
  let calls = 0;
  const f = await fixture(t, { ...nativeMutationIO, link: async (source, target) => {
    calls++;
    await writeFile(target, "raced-in", { flag: "wx" });
    await nativeMutationIO.link(source, target);
  } });
  await writeFile(path.join(f.vault, "source.md"), "source");
  await assert.rejects(f.store.move("source.md", "target.md"), code("destination_exists"));
  assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "source");
  assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), "raced-in");
  assert.equal(calls, 1);
});

test("a denied source unlink rolls back only the created destination link", async t => {
  let sourceUnlinks = 0;
  const f = await fixture(t, { ...nativeMutationIO, unlink: async filename => {
    if (path.basename(filename) === "source.md") { sourceUnlinks++; throw errno("EACCES"); }
    await nativeMutationIO.unlink(filename);
  } });
  await writeFile(path.join(f.vault, "source.md"), "source");
  await assert.rejects(f.store.move("source.md", "target.md"), { code: "EACCES" });
  assert.equal(sourceUnlinks, 1);
  assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "source");
  assert.equal((await lstat(path.join(f.vault, "source.md"))).nlink, 1);
  await missing(path.join(f.vault, "target.md"));
});

test("move cleanup failure preserves both copies and reports paths without retry", async t => {
  const f = await fixture(t, { ...nativeMutationIO, unlink: async () => { throw errno("EPERM"); } });
  await writeFile(path.join(f.vault, "source.md"), "retained");
  await assert.rejects(f.store.move("source.md", "target.md"), e => {
    assert.ok(e instanceof VaultMutationError);
    assert.equal(e.code, "source_cleanup_failed");
    assert.deepEqual(e.details, { path: "source.md", destination: "target.md" });
    return true;
  });
  assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "retained");
  assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), "retained");
});

test("move detects a source edit after link publication and safely rolls back without retry", async t => {
  for (const kind of ["full", "guard"] as const) await t.test(kind, async t => {
    let calls = 0; let sourceUnlinks = 0; let rollbacks = 0;
    const f = await fixture(t, { ...nativeMutationIO,
      link: async (source, target) => {
        calls++; await nativeMutationIO.link(source, target); await writeFile(source, "external edit");
      },
      unlink: async filename => {
        if (path.basename(filename) === "source.md") sourceUnlinks++;
        if (path.basename(filename) === "target.md") rollbacks++;
        await nativeMutationIO.unlink(filename);
      },
    });
    await writeFile(path.join(f.vault, "source.md"), "original");
    const version = computeContentVersion("original");
    const options = kind === "full" ? { ifMatch: version } : { ifMatchGuard: getVersionGuard(version) };
    await assert.rejects(f.store.move("source.md", "target.md", options), (error: unknown) =>
      error instanceof VersionConflictError && error.expected === version && error.actual === computeContentVersion("external edit"));
    assert.equal(calls, 1);
    assert.equal(sourceUnlinks, 0);
    assert.equal(rollbacks, 1);
    assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "external edit");
    await missing(path.join(f.vault, "target.md"));
    assert.equal((await lstat(path.join(f.vault, "source.md"))).nlink, 1);
    assert.deepEqual(await readdir(f.vault), ["source.md"]);
  });
});

test("move rollback refuses changed destinations and the sole surviving file", async t => {
  for (const change of ["destination", "source"] as const) {
    const f = await fixture(t, { ...nativeMutationIO, unlink: async filename => {
      if (path.basename(filename) === "source.md") {
        const target = path.join(path.dirname(filename), "target.md");
        if (change === "destination") { await unlink(target); await writeFile(target, "external"); }
        else await unlink(filename);
        throw errno("EACCES");
      }
      await nativeMutationIO.unlink(filename);
    } });
    await writeFile(path.join(f.vault, "source.md"), "source");
    await assert.rejects(f.store.move("source.md", "target.md"), code("source_cleanup_failed"));
    assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), change === "destination" ? "external" : "source");
  }
});

test("delete defaults to unique protected Vault trash and preserves attachment bytes", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from([0, 255, 254, 1]);
  const paths: string[] = [];
  for (let i = 0; i < 2; i++) {
    await writeFile(path.join(f.vault, "asset.png"), bytes);
    const receipt = await f.store.delete("asset.png");
    assert.equal(receipt.message, "OK");
    assert.equal(receipt.permanent, false);
    if (receipt.permanent) throw new Error("Expected recoverable deletion");
    assert.match(receipt.trashPath, /^\.trash\/[^/]+\/asset\.png$/u);
    assert.deepEqual(await readFile(path.join(f.vault, receipt.trashPath)), bytes);
    paths.push(receipt.trashPath);
    await missing(path.join(f.vault, "asset.png"));
    await assert.rejects(f.store.delete(receipt.trashPath), VaultPathError);
    await assert.rejects(f.store.move(receipt.trashPath, "restore.png"), VaultPathError);
  }
  assert.notEqual(paths[0], paths[1]);
  await writeFile(path.join(f.vault, "note.md"), "#hidden");
  await f.store.delete("note.md");
  assert.deepEqual(await listVaultFiles(f.sandbox), { files: [] });
  const reader = (p: string) => readVaultDocument(f.sandbox, p);
  assert.deepEqual(await searchVaultQuery(f.sandbox, reader, {var: "path"}), []);
  assert.deepEqual(await listVaultTags(f.sandbox, reader), {tags: []});
});

test("delete preserves the permanent flag, missing-file failure and optional exact-byte precondition", async t => {
  for (const kind of ["full", "guard"] as const) await t.test(kind, async t => {
    const f = await fixture(t);
    const content = "\uFEFFline\r\n";
    await writeFile(path.join(f.vault, "note.md"), content);
    const version = computeContentVersion(content);
    const stale = computeContentVersion(content.slice(1));
    const options = kind === "full" ? { ifMatch: version } : { ifMatchGuard: getVersionGuard(version) };
    const staleOptions = kind === "full" ? { ifMatch: stale } : { ifMatchGuard: getVersionGuard(stale) };
    await assert.rejects(f.store.delete("note.md", staleOptions), kind === "full" ? VersionConflictError : VersionGuardConflictError);
    assert.deepEqual(await readdir(f.vault), ["note.md"]);
    assert.deepEqual(await f.store.delete("note.md", { permanent: true, ...options }), {
      message: "OK", path: "note.md", permanent: true,
    });
    assert.deepEqual(await readdir(f.vault), []);
    await assert.rejects(f.store.delete("note.md"), code("not_found"));
  });
});

test("delete rechecks exact bytes after reserving trash and cleans an aborted reservation", async t => {
  for (const kind of ["full", "guard"] as const) await t.test(kind, async t => {
    let publishes = 0; let unlinks = 0;
    const f = await fixture(t, { ...nativeMutationIO,
      rename: async (source, target) => { publishes++; await nativeMutationIO.rename(source, target); },
      unlink: async filename => { unlinks++; await nativeMutationIO.unlink(filename); },
    });
    await writeFile(path.join(f.vault, "note.md"), "original");
    const resolve = f.sandbox.resolveInternalTrash.bind(f.sandbox);
    let changed = false;
    f.sandbox.resolveInternalTrash = async (child = "", options = {}) => {
      const result = await resolve(child, options);
      if (!changed && child.includes("/")) { changed = true; await writeFile(path.join(f.vault, "note.md"), "external"); }
      return result;
    };
    const version = computeContentVersion("original");
    const options = kind === "full" ? { ifMatch: version } : { ifMatchGuard: getVersionGuard(version) };
    await assert.rejects(f.store.delete("note.md", options), (error: unknown) =>
      error instanceof VersionConflictError && error.expected === version && error.actual === computeContentVersion("external"));
    assert.equal(publishes, 0);
    assert.equal(unlinks, 0);
    assert.equal(await readFile(path.join(f.vault, "note.md"), "utf8"), "external");
    assert.deepEqual(await readdir(path.join(f.vault, ".trash")), []);
  });
});

test("move and delete refuse escape, protected internals, aliases, directories and hard links", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.vault, "note.md"), "safe");
  for (const unsafe of ["../escape.md", "/absolute.md", "C:\\absolute.md", "NUL.md", ".obsidian/settings.json", ".trash/x", "note.md\0"]) {
    await assert.rejects(f.store.delete(unsafe), VaultPathError);
    await assert.rejects(f.store.move("note.md", unsafe), VaultPathError);
  }
  for (const suffix of ["../escape.md", "nested/../../escape.md", "nested\\..\\escape.md"]) {
    await assert.rejects(f.store.move("note.md", suffix), VaultPathError);
  }
  await assert.rejects(f.store.move("note.md", "NOTE.md"), VaultPathError);
  await mkdir(path.join(f.vault, "directory"));
  await assert.rejects(f.store.delete("directory"), code("unsafe_target"));
  await assert.rejects(f.store.move("directory", "another"), code("unsafe_target"));
  await assert.rejects(f.store.move("note.md", "directory", { allowOverwrite: true }), code("unsafe_target"));
  await link(path.join(f.vault, "note.md"), path.join(f.vault, "extra.md"));
  await assert.rejects(f.store.delete("note.md"), code("unsafe_target"));
  await assert.rejects(f.store.move("note.md", "moved.md"), code("unsafe_target"));
});

test("symlinked sources, destinations and trash never reach their external targets", async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "note.md"), "external");
  await writeFile(path.join(f.vault, "note.md"), "inside");
  await symlink(outside, path.join(f.vault, "linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.store.move("linked/note.md", "moved.md"), VaultPathError);
  await assert.rejects(f.store.move("note.md", "linked/moved.md"), VaultPathError);
  await assert.rejects(f.store.delete("linked/note.md"), VaultPathError);
  await symlink(outside, path.join(f.vault, ".trash"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.store.delete("note.md"), VaultPathError);
  assert.equal(await readFile(path.join(outside, "note.md"), "utf8"), "external");
  assert.equal(await readFile(path.join(f.vault, "note.md"), "utf8"), "inside");
  assert.deepEqual(await readdir(outside), ["note.md"]);
});

test("move/delete revalidation rejects a source parent replaced by a junction", async t => {
  for (const operation of ["move", "delete"] as const) {
    const f = await fixture(t);
    const parent = path.join(f.vault, "folder");
    const retired = path.join(f.vault, "retired");
    const outside = path.join(f.root, "outside");
    await mkdir(parent); await mkdir(outside);
    await writeFile(path.join(parent, "note.md"), "inside");
    await writeFile(path.join(outside, "note.md"), "outside");
    const resolve = f.sandbox.resolve.bind(f.sandbox);
    let swapped = false;
    f.sandbox.resolve = async (relative, options = {}) => {
      if (!swapped && relative === "folder/note.md" && options.mustExist) {
        swapped = true;
        await rename(parent, retired);
        await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
      }
      return resolve(relative, options);
    };
    await assert.rejects(operation === "move" ? f.store.move("folder/note.md", "moved.md") : f.store.delete("folder/note.md"), VaultPathError);
    assert.equal(await readFile(path.join(retired, "note.md"), "utf8"), "inside");
    assert.equal(await readFile(path.join(outside, "note.md"), "utf8"), "outside");
    assert.deepEqual(await readdir(outside), ["note.md"]);
  }
});

test("rename, unlink and cross-device failures preserve files and never trigger a copy or permanent fallback", async t => {
  for (const failure of ["EACCES", "EXDEV"]) {
    let calls = 0;
    const fault = async () => { calls++; throw errno(failure); };
    const f = await fixture(t, { ...nativeMutationIO, rename: fault, link: fault, unlink: fault });
    await writeFile(path.join(f.vault, "source.md"), "source");
    await writeFile(path.join(f.vault, "target.md"), "target");
    await assert.rejects(f.store.move("source.md", "new.md"), failure === "EXDEV" ? code("cross_device") : {code: failure});
    await assert.rejects(f.store.move("source.md", "target.md", { allowOverwrite: true }), failure === "EXDEV" ? code("cross_device") : {code: failure});
    await assert.rejects(f.store.delete("source.md"), failure === "EXDEV" ? code("cross_device") : {code: failure});
    await assert.rejects(f.store.delete("source.md", { permanent: true }), {code: failure});
    assert.equal(calls, 4);
    assert.equal(await readFile(path.join(f.vault, "source.md"), "utf8"), "source");
    assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), "target");
    assert.deepEqual(await readdir(path.join(f.vault, ".trash")), []);
    await missing(path.join(f.vault, "new.md"));
  }
});

test("move locks both paths across stores while delete and write wait without stale retries", async t => {
  for (const kind of ["full", "guard"] as const) await t.test(kind, async t => {
    const entered = deferred(); const release = deferred();
    let publishes = 0;
    const f = await fixture(t, { ...nativeMutationIO, rename: async (a, b) => {
      publishes++; entered.resolve(); await release.promise; await nativeMutationIO.rename(a, b);
    } });
    const other = await VaultMutationStore.create(f.sandbox);
    await writeFile(path.join(f.vault, "source.md"), "source");
    await writeFile(path.join(f.vault, "target.md"), "old target");
    const source = computeContentVersion("source");
    const target = computeContentVersion("old target");
    const sourceOptions = kind === "full" ? { ifMatch: source } : { ifMatchGuard: getVersionGuard(source) };
    const targetOptions = kind === "full" ? { ifMatch: target } : { ifMatchGuard: getVersionGuard(target) };
    const moving = f.store.move("source.md", "target.md", { allowOverwrite: true, ...sourceOptions });
    await entered.promise;
    const waiting = Promise.allSettled([
      other.delete("source.md", sourceOptions),
      other.write("target.md", "stale", targetOptions),
    ]);
    release.resolve();
    await moving;
    const results = await waiting;
    assert.equal(results[0]?.status, "rejected");
    assert.equal(results[1]?.status, "rejected");
    if (results[0]?.status === "rejected") assert.ok(results[0].reason instanceof VaultMutationError && results[0].reason.code === "not_found");
    if (results[1]?.status === "rejected") assert.ok(results[1].reason instanceof (kind === "full" ? VersionConflictError : VersionGuardConflictError));
    assert.equal(publishes, 1);
    assert.equal(await readFile(path.join(f.vault, "target.md"), "utf8"), "source");
    assert.deepEqual(await readdir(f.vault), ["target.md"]);
  });
});

test("inverse moves and file-as-parent races terminate without nested-lock deadlock", {timeout: 5000}, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.vault, "a.md"), "A");
  await writeFile(path.join(f.vault, "b.md"), "B");
  const inverse = await Promise.allSettled([f.store.move("a.md", "b.md"), f.store.move("b.md", "a.md")]);
  assert.ok(inverse.every(result => result.status === "rejected"));
  await assert.rejects(f.store.move("a.md", "a.md/child.md"));
  await mkdir(path.join(f.vault, "parent"));
  await writeFile(path.join(f.vault, "parent/child.md"), "child");
  const conflict = await Promise.allSettled([
    f.store.write("parent/child.md", "new", { ifMatch: computeContentVersion("child") }),
    f.store.move("parent/child.md", "parent", { allowOverwrite: true }),
  ]);
  assert.equal(conflict[0]?.status, "fulfilled");
  assert.equal(conflict[1]?.status, "rejected");
});
