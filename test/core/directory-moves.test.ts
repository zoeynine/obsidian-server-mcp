import assert from "node:assert/strict";
import { link, lstat, mkdir, open, readFile, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { VaultMutationStore, VaultPathSandbox, computeContentVersion, nativeMutationIO, type MutationIO } from "../../src/core/index.js";
import { binaryFixture } from "../helpers/binary-fixture.js";

async function fixture(t: TestContext, io: MutationIO = nativeMutationIO, protectedPaths: string[] = []) {
  const { vault } = await binaryFixture(t);
  const sandbox = await VaultPathSandbox.create(vault, { protectedPaths });
  const store = await VaultMutationStore.create(sandbox, { io });
  const file = (name: string) => join(vault, name);
  await mkdir(file("old"));
  await mkdir(file("archive"));
  return { store, moves: store.directoryMovesForConnection(), file, sandbox };
}
const missing = (name: string) => assert.rejects(lstat(name), { code: "ENOENT" });

if (process.platform === "linux") {
  test("Linux permits a case-only rename on a case-sensitive volume and rejects ambiguous or undecodable children", async t => {
    const { moves, file } = await fixture(t);
    await rename(file("old"), file("Memory"));
    const p = await moves.preview("Memory", "memory");
    await moves.confirm("Memory", "memory", p.confirmationToken);
    await missing(file("Memory"));
    for (const name of ["A", "a"]) await writeFile(file("memory/" + name), name);
    await assert.rejects(moves.preview("memory", "archive/"), { code: "filename_conflict" });
    await unlink(file("memory/A"));
    await writeFile(Buffer.concat([Buffer.from(file("memory") + "/"), Buffer.of(0xff)]), "hidden");
    await assert.rejects(moves.preview("memory", "archive/"), { code: "unsafe_target" });
  });
}

test("one confirmed rename preserves a 233-note tree, attachments, empty directories and the original link text", async t => {
  const { moves, file } = await fixture(t);
  await mkdir(file("old/empty"));
  await mkdir(file("old/中文"));
  const bytes = Buffer.from([0, 255, 1, 2]);
  await writeFile(file("old/中文/picture.png"), bytes);
  const note = "\uFEFF[[old/中文/1]]\r\n";
  for (let i = 1; i <= 233; i++) await writeFile(file("old/中文/" + i + ".md"), note);
  await writeFile(file("ref.md"), "[[old/中文/2]]");
  const original = await lstat(file("old"), { bigint: true });
  const p = await moves.preview("old", "memory");
  assert.equal(p.message, "PREVIEW");
  assert.equal(p.files, 234);
  assert.equal(p.subdirectories, 2);
  assert.equal(p.sizeBytes, Buffer.byteLength(note) * 233 + bytes.length);
  assert.equal(p.samplePaths.length, 12);
  assert.equal(p.linkImpact.counts.broken, 234);
  assert.equal(p.linkImpact.coverage.complete, true);
  assert.equal(JSON.stringify(p).includes("[["), false);
  await missing(file("memory"));
  const moved = await moves.confirm("old", "memory", p.confirmationToken);
  assert.deepEqual(moved, { message: "OK", oldPath: "old", newPath: "memory", files: 234, subdirectories: 2,
    sizeBytes: p.sizeBytes, linksRewritten: false });
  await missing(file("old"));
  assert.equal((await lstat(file("memory"), { bigint: true })).ino, original.ino);
  assert.deepEqual(await readdir(file("memory/empty")), []);
  assert.equal((await readdir(file("memory/中文"))).length, 234);
  assert.deepEqual(await readFile(file("memory/中文/picture.png")), bytes);
  assert.equal(await readFile(file("memory/中文/233.md"), "utf8"), note);
  assert.equal(await readFile(file("ref.md"), "utf8"), "[[old/中文/2]]");
  await assert.rejects(moves.confirm("old", "memory", p.confirmationToken), { code: "preview_required" });
});

test("confirmation binds both paths, expires and rejects changes to bytes, membership, empty directories and destination parent", async t => {
  const { moves, file } = await fixture(t);
  await writeFile(file("old/data.bin"), "old");
  const plan = () => moves.preview("old", "archive/");
  const p = await plan();
  assert.equal(p.newPath, "archive/old");
  await assert.rejects(moves.confirm("old", "other", p.confirmationToken), { code: "preview_required" });
  await assert.rejects(moves.confirm("old", "archive/", p.confirmationToken), { code: "preview_required" });
  const stale = await plan();
  const now = t.mock.method(Date, "now", () => Date.parse(stale.expiresAt));
  await assert.rejects(moves.confirm("old", "archive/", stale.confirmationToken), { code: "preview_required" });
  now.mock.restore();
  for (const edit of [
    () => writeFile(file("old/data.bin"), "new"),
    () => mkdir(file("old/empty")),
    () => unlink(file("old/data.bin")),
    async () => { await rename(file("archive"), file("other")); await mkdir(file("archive")); },
  ]) {
    const { confirmationToken } = await plan();
    await edit();
    await assert.rejects(moves.confirm("old", "archive/", confirmationToken), { code: "target_changed" });
    await missing(file("archive/old"));
  }
});

test("preflight refuses overlapping, absent, protected and unsafe trees without preparing any destination", async t => {
  const { moves, file } = await fixture(t, nativeMutationIO, ["secure/reserved", "future/secret"]);
  await mkdir(file("secure"));
  await writeFile(file("plain.md"), "fixture");
  await symlink(file("archive"), file("shortcut"), "junction");
  for (const [from, to, code] of [
    ["old", "old", "unsafe_target"], ["old", "OLD/child", "unsafe_target"], ["old", "archive", "destination_exists"],
    ["old", "plain.md", "destination_exists"], ["plain.md", "other", "unsafe_target"], ["old", "missing/other", "not_found"],
    ["old", "shortcut/other", "symlink_traversal"], ["shortcut", "other", "symlink_traversal"],
    ["secure", "other", "protected_path"], ["old", "future", "protected_path"], ["old", "secure/RESERVED/their", "protected_path"],
    ["old", ".hidden", "protected_path"], ["", "new", "empty_path"], ["old", "../new", "parent_traversal"],
  ] as const) await assert.rejects(moves.preview(from, to), { code });
  await missing(file("missing"));
  await mkdir(file("old/nested"));
  const unsafe = file("old/nested/.internal");
  await writeFile(unsafe, "hidden");
  await assert.rejects(moves.preview("old", "other"), { code: "protected_path" });
  await unlink(unsafe);
  await link(file("plain.md"), file("old/nested/hard.md"));
  await assert.rejects(moves.preview("old", "other"), { code: "unsafe_target" });
  await unlink(file("old/nested/hard.md"));
  await symlink(file("archive"), file("old/nested/link"), "junction");
  await assert.rejects(moves.preview("old", "other"), { code: "symlink_traversal" });
  await missing(file("other"));
});

test("large files and deep trees fail without returning a partial tree review", async t => {
  const { moves, file } = await fixture(t);
  const fd = await open(file("old/oversize"), "w");
  try { await fd.truncate(64 * 1024 * 1024 + 1); } finally { await fd.close(); }
  await assert.rejects(moves.preview("old", "new"), { code: "too_large" });
  await unlink(file("old/oversize"));
  await mkdir(file("old" + "/a".repeat(65)), { recursive: true });
  await assert.rejects(moves.preview("old", "new"), { code: "too_large" });
  await missing(file("new"));
});

test("the publication primitive itself refuses an empty directory arriving after the final preflight", async t => {
  let raced = 0n;
  const { moves, file } = await fixture(t, { ...nativeMutationIO, async renameDirectory(source, target, from, to) {
    await mkdir(target);
    raced = (await lstat(target, { bigint: true })).ino;
    await nativeMutationIO.renameDirectory!(source, target, from, to);
  } });
  const p = await moves.preview("old", "new");
  await assert.rejects(moves.confirm("old", "new", p.confirmationToken), { code: "destination_exists" });
  assert.equal((await lstat(file("new"), { bigint: true })).ino, raced);
  assert.ok((await lstat(file("old"))).isDirectory());
});

test("cross-device refusal never retries, copies or falls back to ordinary rename", async t => {
  let calls = 0;
  const { moves, file } = await fixture(t, { ...nativeMutationIO, async renameDirectory() {
    calls++;
    throw Object.assign(new Error("fixture"), { code: "EXDEV" });
  } });
  const p = await moves.preview("old", "new");
  await assert.rejects(moves.confirm("old", "new", p.confirmationToken), { code: "cross_device" });
  assert.equal(calls, 1);
  assert.ok((await lstat(file("old"))).isDirectory());
  await missing(file("new"));
});

test("a successful move invalidates both subtrees across stores and queued writes cannot re-create the old directory", async t => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { moves, file, sandbox } = await fixture(t, { ...nativeMutationIO, async renameDirectory(...args) {
    entered.resolve();
    await resume.promise;
    await nativeMutationIO.renameDirectory!(...args);
  } });
  const sibling = (await VaultMutationStore.create(sandbox)).forConnection();
  for (const name of ["old/note.md", "archive/old/note.md", "old-other.md"]) sibling.rememberRead(name, computeContentVersion("before"));
  await writeFile(file("old/note.md"), "before");
  await writeFile(file("old-other.md"), "before");
  const p = await moves.preview("old", "archive/");
  const moving = moves.confirm("old", "archive/old", p.confirmationToken);
  await entered.promise;
  const pending = ["old/new.md", "archive/old/new.md"].map(path => assert.rejects(sibling.append(path, "racing"), { code: "target_changed" }));
  resume.resolve();
  await moving;
  await Promise.all(pending);
  await assert.rejects(sibling.write("old/note.md", "stale draft"), { code: "target_changed" });
  await assert.rejects(sibling.delete("archive/old/note.md"), { code: "target_changed" });
  await missing(file("old"));
  assert.equal(await readFile(file("archive/old/note.md"), "utf8"), "before");
  await sibling.write("old-other.md", "unaffected");
  sibling.rememberRead("archive/old/note.md", computeContentVersion("before"));
  await sibling.write("archive/old/note.md", "fresh");
});
