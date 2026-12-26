import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, rmdir, symlink, unlink, utimes, writeFile, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { VaultMutationError } from "../../src/core/mutation/mutation-errors.js";
import { VaultPathError, VaultPathSandbox } from "../../src/core/path/vault-path.js";
import { VaultBackups } from "../../src/core/version/vault-backups.js";

const day = 24 * 60 * 60 * 1000;
const directoryName = ".obsidian-mcp-backups";
const magic = "OBSIDIAN-MCP-BACKUP 1 ";

async function fixture(t: TestContext) {
  const parent = path.resolve(".test-tmp/backup-unit-fixtures");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "vault-backups-"));
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const vault = path.join(root, "vault");
  await mkdir(vault);
  const sandbox = await VaultPathSandbox.create(vault);
  const backups = new VaultBackups(sandbox);
  const directory = path.join(vault, directoryName);
  const put = async (relative: string, bytes: Uint8Array) => {
    const target = path.join(vault, ...relative.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return sandbox.parse(relative);
  };
  const records = async () => (await readdir(directory)).filter(name => /^v1-[a-f0-9]{64}\.bak$/u.test(name));
  const record = async (name: string) => {
    const bytes = await readFile(path.join(directory, name));
    const end = bytes.indexOf(10);
    assert.ok(end >= magic.length);
    const header = bytes.subarray(0, end).toString("utf8");
    assert.ok(header.startsWith(magic));
    return { metadata: JSON.parse(header.slice(magic.length)) as { path: string; savedAt: string; size: number },
      bytes: bytes.subarray(end + 1), file: bytes };
  };
  return { root, vault, sandbox, backups, directory, put, records, record };
}
function backupFailure(error: unknown): boolean {
  return error instanceof VaultMutationError && error.code === "backup_failed";
}

test("constructing and cleaning an unused backup store creates no files and ordinary Vault access stays protected", async t => {
  const f = await fixture(t);
  assert.deepEqual(await readdir(f.vault), []);
  await f.backups.cleanup();
  assert.deepEqual(await readdir(f.vault), []);
  assert.throws(() => f.sandbox.parse(directoryName), error => error instanceof VaultPathError && error.code === "protected_path");
  await assert.rejects(f.sandbox.resolve(directoryName + "/any.bak"), error => error instanceof VaultPathError && error.code === "protected_path");
  assert.equal(f.sandbox.discover(directoryName), undefined);
});

test("backups contain their original relative paths and recover exact text, binary and empty bytes offline", async t => {
  const f = await fixture(t);
  const cases = new Map([
    ["资料/带 BOM 的笔记.md", Buffer.from("\uFEFF# 原文\r\n\r\n尾行", "utf8")],
    ["附件/数据.bin", Buffer.from([0, 255, 254, 128, 10, 13, 0, 1])],
    ["empty.md", Buffer.alloc(0)],
  ]);
  for (const [relative, bytes] of cases) await f.backups.save(await f.put(relative, bytes), bytes);
  assert.equal((await f.records()).length, cases.size);
  for (const name of await f.records()) {
    const stored = await f.record(name);
    const expected = cases.get(stored.metadata.path);
    assert.ok(expected);
    assert.deepEqual(stored.bytes, expected);
    assert.equal(stored.metadata.size, expected.length);
    assert.equal(new Date(stored.metadata.savedAt).toISOString(), stored.metadata.savedAt);
    const restored = path.join(f.root, "restored", ...stored.metadata.path.split("/"));
    await mkdir(path.dirname(restored), { recursive: true });
    await writeFile(restored, stored.bytes);
    assert.deepEqual(await readFile(restored), expected);
  }
  assert.ok((await readdir(f.directory)).every(name => /^v1-[a-f0-9]{64}\.bak$/u.test(name)));
  if (process.platform !== "win32") {
    assert.equal((await lstat(f.directory)).mode & 0o077, 0);
    for (const name of await f.records()) assert.equal((await lstat(path.join(f.directory, name))).mode & 0o077, 0);
  }
});

test("cleanup reads only bounded headers for fresh backups without per-file alias scans or writer locks", async t => {
  const f = await fixture(t);
  const bytes = Buffer.alloc(128 * 1024, 97);
  const relative = await f.put("large.md", bytes);
  await f.backups.save(relative, bytes);
  const name = (await f.records())[0]!;
  const probe = await open(path.join(f.directory, name), "r");
  const prototype = Object.getPrototypeOf(probe) as { read: FileHandle["read"] };
  const originalRead = prototype.read;
  let readBytes = 0;
  t.mock.method(prototype, "read", (function(this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number | null) {
    readBytes += length;
    return Reflect.apply(originalRead, this, [buffer, offset, length, position]);
  }) as typeof originalRead);
  await probe.close();
  const resolve = f.sandbox.resolveInternalBackups.bind(f.sandbox);
  t.mock.method(f.sandbox, "resolveInternalBackups", async (child = "", options: { readonly mustExist?: boolean; readonly rejectNameAliases?: boolean } = {}) => {
    assert.equal(child.startsWith("lock-"), false);
    if (child) assert.equal(options.rejectNameAliases, false);
    return resolve(child, options);
  });
  await f.backups.cleanup();
  assert.ok(readBytes > 0 && readBytes < 4096);
  assert.deepEqual(await f.records(), [name]);
});

test("save captures caller bytes before waiting and separates different paths and contents", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from("first");
  const relative = await f.put("note.md", bytes);
  const saving = f.backups.save(relative, bytes);
  bytes.fill(120);
  await saving;
  assert.equal((await f.record((await f.records())[0]!)).bytes.toString(), "first");
  const second = Buffer.from("second");
  await writeFile(path.join(f.vault, relative), second);
  await f.backups.save(relative, second);
  await f.backups.save(await f.put("other.md", second), second);
  assert.equal((await f.records()).length, 3);
});

test("duplicates renew retention and cleanup expires only after thirty full days using recorded save time", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const bytes = Buffer.from("unchanged");
  const relative = await f.put("note.md", bytes);
  await utimes(path.join(f.vault, relative), 0, 0);
  await f.backups.save(relative, bytes);
  const initial = (await f.records())[0]!;
  now += 29 * day;
  await f.backups.save(relative, bytes);
  assert.deepEqual(await f.records(), [initial]);
  const renewed = (await f.record(initial)).metadata.savedAt;
  assert.equal(renewed, new Date(now).toISOString());
  await utimes(path.join(f.directory, initial), 0, 0);
  now += day + 1;
  await f.backups.cleanup();
  assert.deepEqual(await f.records(), [initial]);
  now = Date.parse(renewed) + 30 * day;
  await f.backups.cleanup();
  assert.deepEqual(await f.records(), [initial]);
  now++;
  await f.backups.cleanup();
  assert.deepEqual(await f.records(), []);
  assert.equal((await readFile(path.join(f.vault, relative), "utf8")), "unchanged");
});

test("a backwards clock cannot shorten a duplicate backup's existing retention", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-06-01T00:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const bytes = Buffer.from("keep");
  const relative = await f.put("note.md", bytes);
  await f.backups.save(relative, bytes);
  const name = (await f.records())[0]!;
  const savedAt = (await f.record(name)).metadata.savedAt;
  now -= 2 * day;
  await f.backups.save(relative, bytes);
  assert.equal((await f.record(name)).metadata.savedAt, savedAt);
});

test("cleanup preserves unknown, corrupt, incomplete and linked files and directories", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const bytes = Buffer.from("old");
  await f.backups.save(await f.put("old.md", bytes), bytes);
  const valid = (await f.records())[0]!;
  const original = await readFile(path.join(f.directory, valid));
  const corrupt = "v1-" + "a".repeat(64) + ".bak";
  const malformed = "v1-" + "b".repeat(64) + ".bak";
  const folder = "v1-" + "c".repeat(64) + ".bak";
  const linked = "v1-" + "d".repeat(64) + ".bak";
  await writeFile(path.join(f.directory, corrupt), original); // The filename does not attest to these bytes.
  await writeFile(path.join(f.directory, malformed), magic + "{broken\npartial");
  await writeFile(path.join(f.directory, "readme.txt"), "someone else's file");
  await writeFile(path.join(f.directory, "tmp-foreign"), "an incomplete writer");
  await mkdir(path.join(f.directory, folder));
  await writeFile(path.join(f.directory, folder, "foreign.txt"), "keep this tree");
  await link(path.join(f.directory, valid), path.join(f.directory, linked));
  now += 31 * day;
  await f.backups.cleanup();
  assert.deepEqual(await readFile(path.join(f.directory, valid)), original);
  assert.deepEqual(await readFile(path.join(f.directory, corrupt)), original);
  assert.equal(await readFile(path.join(f.directory, malformed), "utf8"), magic + "{broken\npartial");
  assert.equal(await readFile(path.join(f.directory, "readme.txt"), "utf8"), "someone else's file");
  assert.equal(await readFile(path.join(f.directory, "tmp-foreign"), "utf8"), "an incomplete writer");
  assert.equal(await readFile(path.join(f.directory, folder, "foreign.txt"), "utf8"), "keep this tree");
  await unlink(path.join(f.directory, linked));
  await f.backups.cleanup();
  assert.equal((await readdir(f.directory)).includes(valid), false);
  assert.ok((await readdir(f.directory)).includes(corrupt));
});

test("independent stores respect a foreign lock and refresh safely when cleanup and save overlap", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const bytes = Buffer.from("original");
  const relative = await f.put("note.md", bytes);
  await f.backups.save(relative, bytes);
  const name = (await f.records())[0]!;
  const lock = path.join(f.directory, "lock-" + name.slice(3, -4));
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), "foreign owner");
  now += 31 * day;
  const other = new VaultBackups(await VaultPathSandbox.create(f.vault));
  await other.cleanup();
  assert.deepEqual(await f.records(), [name]);
  await assert.rejects(other.save(relative, bytes), backupFailure);
  assert.equal(await readFile(path.join(lock, "owner"), "utf8"), "foreign owner");
  await unlink(path.join(lock, "owner"));
  await rmdir(lock);
  await Promise.all([other.cleanup(), f.backups.save(relative, bytes)]);
  assert.deepEqual(await f.records(), [name]);
  assert.equal((await f.record(name)).metadata.savedAt, new Date(now).toISOString());
  assert.equal(await readFile(path.join(f.vault, relative), "utf8"), "original");
});

test("invalid existing backup data aborts the caller's overwrite without deleting the foreign data", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from("original");
  const relative = await f.put("note.md", bytes);
  await f.backups.save(relative, bytes);
  const name = (await f.records())[0]!;
  await writeFile(path.join(f.directory, name), "foreign or damaged data");
  await assert.rejects(async () => {
    await f.backups.save(relative, bytes);
    await writeFile(path.join(f.vault, relative), "replacement");
  }, error => {
    assert.ok(backupFailure(error));
    assert.equal(String(error).includes(f.root), false);
    assert.equal((error as Error).cause, undefined);
    return true;
  });
  assert.equal(await readFile(path.join(f.vault, relative), "utf8"), "original");
  assert.equal(await readFile(path.join(f.directory, name), "utf8"), "foreign or damaged data");
});

test("unsafe backup namespaces and symbolic-link source paths fail without reaching outside the disposable Vault", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from("original");
  const relative = await f.put("note.md", bytes);
  const external = path.join(f.root, "outside");
  await mkdir(external);
  await writeFile(path.join(external, "keep.md"), bytes);
  await symlink(external, f.directory, "junction");
  await assert.rejects(f.backups.save(relative, bytes), backupFailure);
  await assert.rejects(f.backups.cleanup(), backupFailure);
  assert.deepEqual(await readdir(external), ["keep.md"]);
  await unlink(f.directory);
  await symlink(external, path.join(f.vault, "linked"), "junction");
  await assert.rejects(f.backups.save(f.sandbox.parse("linked/keep.md"), bytes), backupFailure);
  assert.equal(await readFile(path.join(external, "keep.md"), "utf8"), "original");
  assert.equal(await readFile(path.join(f.vault, relative), "utf8"), "original");
});

test("background cleanup starts immediately, repeats daily, unrefs its timer and contains failures after stopping", async t => {
  const f = await fixture(t);
  let calls = 0, unrefs = 0, clears = 0;
  let interval: (() => void) | undefined;
  t.mock.method(f.backups, "cleanup", async () => { calls++; throw new Error("test cleanup failure"); });
  const timer = { unref() { unrefs++; } } as unknown as NodeJS.Timeout;
  t.mock.method(globalThis, "setInterval", ((callback: () => void, delay: number) => {
    assert.equal(delay, day);
    interval = callback;
    return timer;
  }) as typeof setInterval);
  t.mock.method(globalThis, "clearInterval", ((value: unknown) => { assert.equal(value, timer); clears++; }) as typeof clearInterval);
  const stop = f.backups.start();
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(unrefs, 1);
  assert.ok(interval);
  interval();
  await setImmediate();
  assert.equal(calls, 2);
  stop();
  assert.equal(clears, 1);
  interval();
  await setImmediate();
  assert.equal(calls, 2);
  assert.deepEqual(await readdir(f.vault), []);
});
