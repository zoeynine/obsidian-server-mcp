import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { computeContentVersion, VaultMutationStore, VaultPathSandbox, VersionConflictError } from "../../src/core/index.js";
import { nativeMutationIO, type MutationIO } from "../../src/core/mutation/mutation-io.js";

const note = "memory.md";
async function fixture(t: TestContext, io: MutationIO = nativeMutationIO) {
  const root = await mkdtemp(path.join(tmpdir(), "managed-mutations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = await VaultMutationStore.create(await VaultPathSandbox.create(root), { io });
  return { root, file: path.join(root, note), a: base.forConnection(), b: base.forConnection() };
}

test("concurrent appends on two connections serialize against current bytes and invalidate a prior read", async t => {
  const { a, b, root, file } = await fixture(t);
  await writeFile(file, "seed");
  a.rememberRead(note, computeContentVersion("seed"));
  const entries = Array.from({ length: 32 }, (_, i) => "entry " + i);
  await Promise.all(entries.map((entry, i) => (i % 2 ? a : b).append(note, entry)));
  const expected = ["seed", ...entries].join("\n");
  assert.equal(await readFile(file, "utf8"), expected);
  assert.deepEqual(await readdir(root), [note]);
  await assert.rejects(a.write(note, "clobber"), { code: "if_match_required" });
});

test("local edits can preserve unrelated changes and never relax an explicit guard", async t => {
  const { a, b, file } = await fixture(t);
  const source = "# Root\n\nbody\n", old = computeContentVersion(source);
  await writeFile(file, source);
  a.rememberRead(note, old);
  await b.append(note, "unrelated change\n");
  for (const attempt of [
    () => a.patch(note, { targetType: "heading", target: ["Root"], operation: "append", content: "new", ifMatch: old }),
    () => a.insertHeading(note, { parent: ["Root"], place: "last", title: "New", body: "", ifMatch: old }),
    () => a.replaceText(note, "body", "edit", { ifMatch: old }),
    () => a.patch(note, { targetType: "heading", target: ["Root"], within: 0, operation: "append", content: "new" }),
  ]) await assert.rejects(attempt(), VersionConflictError);
  await a.replaceText(note, "body", "edit");
  assert.equal(await readFile(file, "utf8"), "# Root\n\nedit\nunrelated change\n");
  await assert.rejects(a.delete(note), { code: "if_match_required" });
});

test("managed publication detects a change made during staging and never retries", async t => {
  let attempts = 0;
  const { a, file } = await fixture(t, {
    ...nativeMutationIO,
    async syncFile(handle) {
      await nativeMutationIO.syncFile(handle);
      attempts++;
      await writeFile(file, "external save during staging");
    },
  });
  await writeFile(file, "original");
  a.rememberRead(note, computeContentVersion("original"));
  await assert.rejects(a.write(note, "new content"), VersionConflictError);
  assert.equal(await readFile(file, "utf8"), "external save during staging");
  assert.equal(attempts, 1);
});

test("a remembered file that disappears is never silently recreated by an old draft", async t => {
  const { a, file } = await fixture(t);
  await writeFile(file, "original");
  a.rememberRead(note, computeContentVersion("original"));
  await unlink(file);
  await assert.rejects(a.write(note, "old draft"), { code: "version_conflict" });
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("eviction only removes authorization, and a more recent read refreshes its place in the cache", async t => {
  const { a, root, file } = await fixture(t);
  await writeFile(file, "original");
  await writeFile(path.join(root, "second.md"), "original");
  const version = computeContentVersion("original");
  a.rememberRead(note, version);
  a.rememberRead("second.md", version);
  for (let i = 0; i < 1022; i++) a.rememberRead("other-" + i + ".md", version);
  a.rememberRead(note, version);
  a.rememberRead("one-more.md", version);
  await assert.rejects(a.write("second.md", "draft"), { code: "if_match_required" });
  await a.write(note, "reviewed");
  assert.equal(await readFile(file, "utf8"), "reviewed");
});
