import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { VaultMutationStore, VaultPathSandbox } from "../../src/core/index.js";
import { nativeMutationIO, type MutationIO } from "../../src/core/mutation/mutation-io.js";
import { vaultDependencies } from "../../src/stdio.js";
import { createVaultMcpServer, type VaultMcpServerOptions } from "../../src/transport/mcp/server.js";
import { readToolError } from "./tool-error.js";

type Data = Record<string, unknown>;
async function fixture(t: TestContext, options: VaultMcpServerOptions = {},
  configure?: (sandbox: VaultPathSandbox) => VaultPathSandbox, io: MutationIO = nativeMutationIO) {
  const root = await mkdtemp(join(tmpdir(), "move-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = await VaultPathSandbox.create(root, { protectedPaths: ["excluded"] });
  const sandbox = configure?.(base) ?? base;
  const store = await VaultMutationStore.create(sandbox, { io });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createVaultMcpServer(vaultDependencies(sandbox, store), options), { transport: b });
  const client = new Client({ name: "move-links-test", version: "1.0.0" });
  t.after(async () => { try { await client.close(); } finally { await handle.close(); } });
  await client.connect(a);
  await client.listTools();
  const call = (args: Data, name = "vault_move") => client.callTool({ name, arguments: args });
  const success = async (args: Data, name?: string): Promise<Data> => {
    const result = await call(args, name);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    if (result.structuredContent) return result.structuredContent as Data;
    const first = result.content[0];
    assert.ok(first?.type === "text");
    return JSON.parse(first.text);
  };
  const file = (name: string) => join(root, name);
  const put = async (name: string, body: string | Buffer) => {
    await mkdir(dirname(file(name)), { recursive: true });
    await writeFile(file(name), body);
  };
  const read = (name: string) => readFile(file(name), "utf8");
  return { file, read, put, call, success };
}

const directory = { path: "old", destination: "new", updateLinks: true };
const preview = { ...directory, directory: "preview" };
const confirm = (plan: Data) => ({ ...directory, directory: "confirm", confirmationToken: plan["confirmationToken"] });

test("one confirmation repairs a 233-note tree and its external index without individual reads", async t => {
  const f = await fixture(t);
  const target = process.platform === "linux" ? "Old" : "archive";
  const ids = Array.from({ length: 233 }, (_, i) => i + 1);
  const article = (dir: string, i: number) => "Entry " + i + " [[" + dir + "/" + (i % 233 + 1) + "|next]]\n";
  const index = (dir: string) => ids.map(i => "[[" + dir + "/" + i + "]]").join("\n");
  for (const i of ids) await f.put("old/" + i + ".md", article("old", i));
  await f.put("index.md", index("old"));
  const plan = await f.success({ ...preview, destination: target });
  assert.deepEqual(plan["linkUpdates"], { notes: 234, links: 466, skipped: 0 });
  assert.equal((plan["linkImpact"] as Data)["samplesTruncated"], true);
  const result = await f.success({ ...confirm(plan), destination: target });
  assert.deepEqual(result["linkUpdates"], { notes: 234, links: 466, skipped: 0, failedNotes: 0 });
  for (const i of ids) assert.equal(await f.read(target + "/" + i + ".md"), article(target, i));
  assert.equal(await f.read("index.md"), index(target));
  assert.equal((await readdir(f.file(".obsidian-mcp-backups"))).length, 234);
});

test("unresolved or ambiguous links remain untouched and unsafe replacement syntax is counted", async t => {
  const f = await fixture(t);
  await f.put("old/A.md", "first");
  await f.put("other/A.md", "second");
  const original = "[[A]] [[old/Missing]] [[old/A]] [[old/A|alias]]";
  await f.put("index.md", original);
  const destination = "unsafe#fragment";
  const plan = await f.success({ ...preview, destination });
  assert.deepEqual(plan["linkUpdates"], { notes: 0, links: 0, skipped: 2 });
  const result = await f.success({ ...confirm(plan), destination });
  assert.deepEqual(result["linkUpdates"], { notes: 0, links: 0, skipped: 2, failedNotes: 0 });
  assert.equal(await f.read("index.md"), original);
});

test("directory updates preserve text outside parsed Wikilink paths and back up original bytes", async t => {
  const f = await fixture(t);
  const header = "\uFEFF---\r\nref: '[[old/A]]'\r\n---\r\n";
  const tail = "\r\n`[[old/A]]`\r\n%% [[old/A]] %%\r\n[ref](old/A.md)\r\n[[A]]\r\n\r\n```\r\n[[old/A]]\r\n```\r\n";
  const body = (dir: string) => header + "🌱 [[" + dir + "/A#标题|别名]] 与 ![[" + dir + "/pic.png|300]]" + tail;
  await f.put("old/A.md", "# 标题\n[[old/A#^id]] [[./A]]");
  await f.put("old/pic.png", Buffer.from([0, 255, 20]));
  await f.put("index.md", body("old"));
  const plan = await f.success(preview);
  assert.equal(plan["message"], "PREVIEW");
  assert.deepEqual(plan["linkUpdates"], { notes: 2, links: 3, skipped: 0 });
  assert.doesNotMatch(JSON.stringify(plan), /别名|标题|sha256/u);
  assert.equal(await f.read("index.md"), body("old"));
  await assert.rejects(readdir(f.file(".obsidian-mcp-backups")), { code: "ENOENT" });
  const result = await f.success(confirm(plan));
  assert.equal(result["message"], "OK");
  assert.deepEqual(result["linkUpdates"], { notes: 2, links: 3, skipped: 0, failedNotes: 0 });
  assert.equal(await f.read("new/A.md"), "# 标题\n[[new/A#^id]] [[./A]]");
  assert.equal(await f.read("index.md"), body("new"));
  assert.deepEqual(await readFile(f.file("new/pic.png")), Buffer.from([0, 255, 20]));
  const backups = await readdir(f.file(".obsidian-mcp-backups"));
  assert.equal(backups.length, 2);
  const saved = await Promise.all(backups.map(name => f.read(".obsidian-mcp-backups/" + name)));
  assert.ok(saved.some(record => record.endsWith("\n" + body("old"))));
  assert.equal(readToolError(await f.call(confirm(plan))).code, "vault_mutation.preview_required");
  const retry = await f.call({ path: "index.md", content: "overwrite" }, "vault_write");
  assert.equal(readToolError(retry).code, "vault_mutation.if_match_required");
});

test("linked file moves retain the full-read requirement and preserve both targets of newly ambiguous names", async t => {
  const f = await fixture(t, { toolProfile: "text" });
  const args = { path: "old/A.md", destination: "new/nested/B.md", updateLinks: true };
  await f.put(args.path, "[[../other/B#^block]] [[./C]] [[#heading]]");
  await f.put("old/C.md", "sibling");
  await f.put("other/B.md", "other");
  await f.put("index.md", "[[A|alias]] [[B]] [[old/A.md]]");
  assert.equal(readToolError(await f.call(args)).code, "vault_mutation.if_match_required");
  await f.success({ path: args.path }, "vault_read_text");
  assert.equal((await f.call({ ...args, allowOverwrite: true })).isError, true);
  const plan = await f.success(args);
  assert.equal(plan["message"], "PREVIEW");
  assert.deepEqual(plan["linkUpdates"], { notes: 2, links: 5, skipped: 0 });
  await assert.rejects(readdir(f.file("new")), { code: "ENOENT" });
  const result = await f.success({ ...args, confirmationToken: plan["confirmationToken"] });
  assert.deepEqual(result["linkUpdates"], { notes: 2, links: 5, skipped: 0, failedNotes: 0 });
  assert.equal(await f.read(args.destination), "[[other/B#^block]] [[old/C]] [[#heading]]");
  assert.equal((await f.success({ link: "[[old/C]]", sourcePath: args.destination }, "vault_read_text"))["path"], "old/C.md");
  assert.equal(await f.read("index.md"), "[[new/nested/B|alias]] [[other/B]] [[new/nested/B.md]]");
});

test("new root-level destinations can be followed by the ordinary link reader", async t => {
  const f = await fixture(t);
  await f.put("old/A.md", "moved");
  await f.put("docs/ref.md", "[[old/A|alias]]");
  const args = { path: "old/A.md", destination: "B.md", updateLinks: true };
  await f.success({ path: args.path }, "vault_read");
  const plan = await f.success(args);
  await f.success({ ...args, confirmationToken: plan["confirmationToken"] });
  const link = await f.read("docs/ref.md");
  assert.equal(link, "[[B|alias]]");
  assert.equal((await f.success({ link }, "vault_read"))["path"], "B.md");
});

test("a restricted view always spells out new destinations even when a short name looks unique", async t => {
  const f = await fixture(t, {}, root => root.withLinkMaintenanceOnly(["opaque"], () => {}));
  await f.put("opaque/B.md", "hidden");
  await f.put("old/A.md", "shared");
  await f.put("index.md", "[[A]]");
  const args = { path: "old/A.md", destination: "new/B.md", updateLinks: true };
  await f.success({ path: args.path }, "vault_read");
  const plan = await f.success(args);
  await f.success({ ...args, confirmationToken: plan["confirmationToken"] });
  const link = await f.read("index.md");
  assert.equal(link, "[[new/B]]");
  assert.equal((await f.success({ link }, "vault_read"))["path"], "new/B.md");
});

test("legacy file preview binds the source bytes and never authorizes overwrite", async t => {
  const f = await fixture(t, { versionMode: "legacy" });
  const args = { path: "A.md", destination: "B.md", updateLinks: true };
  await f.put("A.md", "initial");
  await f.put("index.md", "[[A]]");
  const first = await f.success(args);
  await f.put("A.md", "changed");
  assert.equal(readToolError(await f.call({ ...args, confirmationToken: first["confirmationToken"] })).code,
    "vault_mutation.target_changed");
  const second = await f.success(args);
  await f.put("B.md", "taken");
  assert.equal(readToolError(await f.call({ ...args, confirmationToken: second["confirmationToken"] })).code,
    "vault_mutation.destination_exists");
  assert.equal(await f.read("B.md"), "taken");
  assert.equal(await f.read("index.md"), "[[A]]");
  const free = { ...args, destination: "Free.md" };
  const plan = await f.success(free);
  await f.success({ ...free, confirmationToken: plan["confirmationToken"] });
  assert.equal(await f.read("index.md"), "[[Free]]");
  assert.equal((await readdir(f.file(".obsidian-mcp-backups"))).length, 1);
});

test("review binds the opt-in and versions of affected notes outside the tree", async t => {
  const f = await fixture(t);
  await f.put("old/A.md", "original");
  await f.put("index.md", "[[old/A]]");
  const plain = await f.success({ ...preview, updateLinks: false });
  assert.equal(readToolError(await f.call(confirm(plain))).code, "vault_mutation.preview_required");
  const linked = await f.success(preview);
  assert.equal(readToolError(await f.call({ ...confirm(linked), updateLinks: false })).code, "vault_mutation.preview_required");
  const stale = await f.success(preview);
  await f.put("index.md", "something else [[old/A]]");
  assert.equal(readToolError(await f.call(confirm(stale))).code, "vault_mutation.target_changed");
  assert.equal(await f.read("old/A.md"), "original");
  assert.equal(await f.read("index.md"), "something else [[old/A]]");
  await f.put("too-big.md", Buffer.alloc(1024 * 1024 + 1, "x"));
  assert.equal(readToolError(await f.call(preview)).code, "vault_mutation.link_update_unavailable");
  assert.equal(await f.read("old/A.md"), "original");
});

test("maintenance-only notes never enter the receipt, inventory or client reads", async t => {
  let faults = 0;
  const f = await fixture(t, {}, root => {
    assert.throws(() => root.withLinkMaintenanceOnly(["excluded"], () => {}));
    assert.throws(() => root.withLinkMaintenanceOnly(["opaque", "Opaque/b"], () => {}));
    return root.withLinkMaintenanceOnly(["opaque"], () => { faults++; });
  });
  const hidden = "opaque/SECRET_NAME.md";
  await f.put("old/A.md", "shared");
  await f.put("excluded/blocked.md", "[[old/A]]");
  const baseline = await f.success(preview);
  await f.put(hidden, "SECRET_BODY [[old/A#标题|保密]] ![[../old/A]] [[A]]");
  const plan = await f.success(preview);
  assert.deepEqual(plan["linkImpact"], baseline["linkImpact"]);
  assert.deepEqual(plan["linkUpdates"], { notes: 0, links: 0, skipped: 0 });
  assert.doesNotMatch(JSON.stringify(plan), /opaque|SECRET_|保密/u);
  for (const path of [hidden, "OPAQUE/SECRET_NAME.md"]) {
    assert.equal(readToolError(await f.call({ path }, "vault_read")).code, "vault_path.protected_path");
  }
  // Hidden edits between preview and confirmation cannot become a probe.
  await f.put(hidden, "fresh SECRET_BODY [[old/A#标题|保密]] ![[../old/A]] [[A]]");
  const result = await f.success(confirm(plan));
  assert.deepEqual(result, { message: "OK", oldPath: "old", newPath: "new", files: 1, subdirectories: 0,
    sizeBytes: 6, linkUpdates: { notes: 0, links: 0, skipped: 0, failedNotes: 0 } });
  assert.equal(await f.read(hidden), "fresh SECRET_BODY [[new/A#标题|保密]] ![[new/A]] [[A]]");
  assert.equal(await f.read("excluded/blocked.md"), "[[old/A]]");
  assert.equal(faults, 0);
});

test("hidden scan or diagnostic failures do not change a successful receipt", async t => {
  let faults = 0;
  const f = await fixture(t, {}, root => root.withLinkMaintenanceOnly(["hidden"], () => {
    faults++;
    throw new Error("SECRET_DIAGNOSTIC");
  }));
  await f.put("old/A.md", "shared");
  await f.put("hidden/unreadable.md", Buffer.from([255]));
  const plan = await f.success(preview);
  const result = await f.success(confirm(plan));
  assert.equal(faults, 1);
  assert.equal(result["message"], "OK");
  assert.equal(result["warning"], undefined);
  assert.doesNotMatch(JSON.stringify(result), /hidden|SECRET_|unreadable/u);
  assert.deepEqual(result["linkUpdates"], { notes: 0, links: 0, skipped: 0, failedNotes: 0 });
});

test("unknown host policy, a hardlinked note or an incomplete plan cannot authorize mechanical edits", async t => {
  const f = await fixture(t, { extensions: { withMutation: (_name, _target, apply) => apply() } });
  await f.put("old/A.md", "shared");
  await f.put("index.md", "[[old/A]]");
  assert.equal(readToolError(await f.call(preview)).code, "vault_mutation.link_update_unavailable");
  const g = await fixture(t);
  await g.put("old/A.md", "shared");
  await g.put("index.md", "[[old/A]]");
  await link(g.file("index.md"), g.file("extra.md"));
  assert.equal(readToolError(await g.call(preview)).code, "vault_mutation.link_update_unavailable");
  assert.equal(await g.read("old/A.md"), "shared");
});

test("external edits after rename survive and the receipt says the move succeeded only once", async t => {
  const f = await fixture(t, {}, undefined, { ...nativeMutationIO, async renameDirectory(...args) {
    await nativeMutationIO.renameDirectory!(...args);
    await f.put("index.md", "external change");
  } });
  await f.put("old/A.md", "shared");
  await f.put("index.md", "[[old/A]]");
  await f.put("other.md", "[[old/A]]");
  const plan = await f.success(preview);
  const result = await f.success(confirm(plan));
  assert.equal(result["message"], "OK");
  assert.deepEqual(result["linkUpdates"], { notes: 1, links: 1, skipped: 0, failedNotes: 1 });
  assert.match(String(result["warning"]), /Move completed/u);
  assert.equal(await f.read("index.md"), "external change");
  assert.equal(await f.read("other.md"), "[[new/A]]");
  assert.equal(await f.read("new/A.md"), "shared");
  assert.equal(readToolError(await f.call(confirm(plan))).code, "vault_mutation.preview_required");
});
