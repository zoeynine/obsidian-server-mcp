import * as assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { invalidateQueuedPaths, withPathLock, withPathLocks } from "../../src/core/mutation/path-lock.js";
import { VaultMutationError } from "../../src/core/mutation/mutation-errors.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("directory reservations block ancestors and descendants while unrelated paths stay concurrent", { timeout: 5_000 }, async () => {
  for (const [held, waiting] of [["room/memory", "room/memory/note.md"], ["room/memory/note.md", "room/memory"], ["", "room/note.md"]]) {
    const root = "directory-conflicts/" + held + ":" + waiting;
    const entered = deferred(), release = deferred();
    const active = withPathLock(root, held!, async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    let blocked = false;
    const next = withPathLock(root, waiting!, async () => { blocked = true; });
    if (held !== "") {
      await withPathLock(root, "room/memory-other/note.md", async () => {});
      await withPathLock(root + "-other-vault", waiting!, async () => {});
    }
    await setImmediate();
    assert.equal(blocked, false);
    release.resolve();
    await Promise.all([active, next]);
    assert.equal(blocked, true);
  }
});

test("case and Unicode spelling aliases share ancestor reservations", { timeout: 5_000 }, async () => {
  const entered = deferred(), release = deferred();
  const first = withPathLock("Alias-Vault", "Room/Café", async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  let enteredSecond = false;
  const second = withPathLock("ALIAS-VAULT", "room/Cafe\u0301/Note.md", async () => { enteredSecond = true; });
  await setImmediate();
  assert.equal(enteredSecond, false);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(enteredSecond, true);
});

test("multi-path reservations acquire all paths together without holding a free path while waiting", { timeout: 5_000 }, async () => {
  const entered = deferred(), release = deferred();
  const active = withPathLock("atomic-reservations", "source/note.md", async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const order: string[] = [];
  const move = withPathLocks("atomic-reservations", ["destination", "source"], async () => { order.push("move"); });
  const destinationWrite = withPathLock("atomic-reservations", "destination/note.md", async () => { order.push("destination"); });
  await withPathLock("atomic-reservations", "unrelated/note.md", async () => { order.push("unrelated"); });
  assert.deepEqual(order, ["unrelated"]);
  release.resolve();
  await Promise.all([active, move, destinationWrite]);
  assert.deepEqual(order, ["unrelated", "move", "destination"]);

  const firstEntered = deferred(), firstRelease = deferred();
  const firstMove = withPathLocks("opposite-moves", ["source", "destination"], async () => { firstEntered.resolve(); await firstRelease.promise; });
  await firstEntered.promise;
  let secondEntered = false;
  const secondMove = withPathLocks("opposite-moves", ["destination", "source", "source"], async () => { secondEntered = true; });
  await setImmediate();
  assert.equal(secondEntered, false);
  firstRelease.resolve();
  await Promise.all([firstMove, secondMove]);
  assert.equal(secondEntered, true);
});

test("a queued directory operation runs before later descendant writes", { timeout: 5_000 }, async () => {
  const entered = deferred(), release = deferred();
  const active = withPathLock("directory-priority", "room/first.md", async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const order: string[] = [];
  const move = withPathLocks("directory-priority", ["room", "renamed-room"], async () => { order.push("move"); });
  const later = Array.from({ length: 5 }, (_, index) =>
    withPathLock("directory-priority", `room/later-${index}.md`, async () => { order.push(String(index)); }));
  await setImmediate();
  assert.deepEqual(order, []);
  release.resolve();
  await Promise.all([active, move, ...later]);
  assert.equal(order[0], "move");
  assert.equal(order.length, 6);
});

test("nested backup and writer reservation locks finish while an earlier directory reservation waits for their parent", { timeout: 5_000 }, async () => {
  for (const parent of ["room/note.md", "letters/note.md.writing"]) {
    const root = "nested-publication/" + parent;
    const entered = deferred(), continueWrite = deferred();
    const order: string[] = [];
    const publication = withPathLock(root, parent, async () => {
      entered.resolve();
      await continueWrite.promise;
      // A sibling .writing reservation may remain held while the ordinary note
      // store acquires its file path and then a backup path.
      await withPathLock(root, parent.replace(/\.writing$/u, ""), async () => {
        await withPathLock(root, ".obsidian-mcp-backups/record.bak", async () => { order.push("backup"); });
        order.push("write");
      });
    });
    await entered.promise;
    const directory = withPathLocks(root, [parent.split("/")[0]!, ".obsidian-mcp-backups"], async () => { order.push("directory"); });
    continueWrite.resolve();
    await Promise.all([publication, directory]);
    assert.deepEqual(order, ["backup", "write", "directory"]);
  }
});

test("nested sibling operations still serialize their overlapping paths", { timeout: 5_000 }, async () => {
  await withPathLock("nested-siblings", "room", async () => {
    const entered = deferred(), release = deferred();
    const first = withPathLock("nested-siblings", "room/note.md", async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    let secondEntered = false;
    const second = withPathLock("nested-siblings", "room/note.md", async () => { secondEntered = true; });
    await setImmediate();
    assert.equal(secondEntered, false);
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(secondEntered, true);
  });
});

test("rejected operations release every reserved path and preserve their error", { timeout: 5_000 }, async () => {
  const entered = deferred(), release = deferred(), failure = new Error("injected failure");
  const failed = withPathLocks("release-on-error", ["source", "destination"], async () => {
    entered.resolve();
    await release.promise;
    throw failure;
  });
  const rejection = assert.rejects(failed, error => error === failure);
  await entered.promise;
  const next = withPathLocks("release-on-error", ["destination/note.md", "source/note.md"], async () => "released");
  release.resolve();
  await rejection;
  assert.equal(await next, "released");
  assert.equal(await withPathLocks("release-on-error", [], async () => 42), 42);
});

test("directory publication invalidates queued source and destination work until its locks are released", { timeout: 5_000 }, async () => {
  const entered = deferred(), publish = deferred(), invalidated = deferred(), release = deferred();
  const root = "invalidation";
  const directory = withPathLocks(root, ["Source", "Destination"], async () => {
    entered.resolve();
    await publish.promise;
    invalidateQueuedPaths(root.toUpperCase(), ["Source", "Destination"]);
    invalidated.resolve();
    await release.promise;
  });
  await entered.promise;
  let applied = false;
  const oldSource = withPathLock(root, "Source/note.md", async () => { applied = true; });
  const destination = withPathLocks(root, ["unrelated.md", "destination/note.md"], async () => { applied = true; });
  const assertChanged = (promise: Promise<void>, path: string) => assert.rejects(promise,
    error => error instanceof VaultMutationError && error.code === "target_changed" && error.details.path === path);
  const sourceRejected = assertChanged(oldSource, "Source/note.md");
  const destinationRejected = assertChanged(destination, "destination/note.md");
  publish.resolve();
  await invalidated.promise;
  // This request arrives after invalidation but before the publication lock is
  // released. It must not recreate the old directory after waiting for it.
  const lateRejected = assertChanged(withPathLock(root, "SOURCE/late.md", async () => { applied = true; }), "SOURCE/late.md");
  await withPathLock(root, "unrelated/note.md", async () => {});
  await setImmediate();
  assert.equal(applied, false);
  release.resolve();
  await Promise.all([directory, sourceRejected, destinationRejected, lateRejected]);
  assert.equal(applied, false);
  // Requests made after the move has returned may explicitly create new paths.
  await withPathLock(root, "Source/new.md", async () => { applied = true; });
  assert.equal(applied, true);
});
