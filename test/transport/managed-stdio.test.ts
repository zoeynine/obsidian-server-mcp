import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readToolError } from "./tool-error.js";

async function stdio(t: TestContext) {
  const vault = await mkdtemp(path.join(tmpdir(), "managed-stdio-"));
  const clients: Client[] = [];
  t.after(async () => {
    try { for (const client of clients) await client.close(); }
    finally { await rm(vault, { recursive: true, force: true }); }
  });
  async function open(env: Record<string, string> = {}) {
    const client = new Client({ name: "managed-stdio", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [path.resolve(".test-dist/src/stdio-main.js")], env: { ...env, OBSIDIAN_VAULT_ROOT: vault }, stderr: "pipe" }));
    const { tools } = await client.listTools();
    assert.deepEqual(Object.keys(tools.find(tool => tool.name === "vault_write")!.inputSchema.properties ?? {}).sort(),
      ["content", "path"]);
    const call = (name: string, input: Record<string, unknown>) => client.callTool({ name, arguments: input });
    async function ok(name: string, input: Record<string, unknown>) {
      const result = await call(name, input);
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      assert.deepEqual(result.content, []);
      const payload = result.structuredContent as Record<string, unknown>;
      assert.ok(payload);
      assert.equal(Object.hasOwn(payload, "version"), false);
      assert.equal(Object.hasOwn(payload, "versionGuard"), false);
      return payload;
    }
    return { ok, call };
  }
  return { vault, open, backup: path.join(vault, ".obsidian-mcp-backups") };
}

test("default stdio protects a stale draft across processes and preserves user-owned version fields", async t => {
  const { vault, open, backup } = await stdio(t);
  const a = await open(), b = await open();
  const note = { path: "共享.md" }, file = path.join(vault, note.path);
  const properties = { version: "personal", versionGuard: "user field" };
  const source = "\uFEFF---\r\nversion: personal\r\nversionGuard: user field\r\n---\r\n# Root\r\n原文 🌱\r\n";
  await writeFile(file, source);
  assert.deepEqual((await a.ok("vault_read", note))["frontmatter"], properties);
  assert.equal(readToolError(await b.call("vault_write", { ...note, content: "unread" })).code, "vault_mutation.if_match_required");
  await b.ok("vault_append", { ...note, content: "another person's edit\n" });
  const current = await readFile(file, "utf8");
  assert.deepEqual(await a.ok("search_query", { query: { var: "frontmatter" } }),
    { results: [{ filename: note.path, result: properties }] });
  assert.equal((await a.ok("vault_read", { ...note, targetType: "frontmatter", target: "version" }))["result"], "personal");
  await a.ok("vault_get_document_map", note);
  assert.equal(readToolError(await a.call("vault_write", { ...note, content: "stale draft" })).code, "vault_mutation.version_conflict");
  assert.equal(await readFile(file, "utf8"), current);
  assert.deepEqual(await readdir(vault), [note.path]);
  await a.ok("vault_read", note);
  const receipt = await a.ok("vault_write", { ...note, content: "" });
  assert.equal(receipt["sizeBytes"], 0);
  assert.equal(await readFile(file, "utf8"), "");
  const records = await readdir(backup);
  assert.equal(records.length, 1);
  const record = await readFile(path.join(backup, records[0]!));
  const lf = record.indexOf(10);
  assert.ok(record.subarray(0, lf).toString("utf8").startsWith("OBSIDIAN-MCP-BACKUP 1 "));
  assert.deepEqual(record.subarray(lf + 1), Buffer.from(current));
  assert.deepEqual(await a.ok("vault_list", {}), { files: [note.path] });
  assert.equal((await a.call("vault_read", { path: ".obsidian-mcp-backups/" + records[0] })).isError, true);
  assert.equal(readToolError(await a.call("vault_write", { ...note, content: current })).code, "vault_mutation.if_match_required");
  await a.ok("vault_read", note);
  await b.ok("vault_read", note);
  await b.ok("vault_delete", note);
  assert.equal(readToolError(await a.call("vault_write", { ...note, content: "old draft" })).code, "vault_mutation.version_conflict");
  assert.equal(readToolError(await a.call("vault_read", note)).code, "vault_read.not_found");
  assert.equal((await a.ok("vault_write", { ...note, content: "intentional creation" }))["created"], true);
});

test("default stdio backs up unique changes but leaves no history for appends or rejected replacements", async t => {
  const { vault, open, backup } = await stdio(t);
  const mcp = await open(), note = { path: "memory.md" };
  await mcp.ok("vault_write", { ...note, content: "same same\nunique\n" });
  await mcp.ok("vault_read", note);
  for (let i = 0; i < 12; i++) await mcp.ok("vault_append", { ...note, content: String(i) + "\n" });
  for (const [oldText, code] of [["same", "ambiguous_text"], ["absent", "text_not_found"]]) {
    const error = readToolError(await mcp.call("vault_replace_text", { ...note, oldText, newText: "no" }));
    assert.equal(error.code, "vault_mutation." + code);
  }
  assert.deepEqual(await readdir(vault), [note.path]);
  const before = await readFile(path.join(vault, note.path));
  await mcp.ok("vault_replace_text", { ...note, oldText: "unique", newText: "edited" });
  const [name] = await readdir(backup);
  const record = await readFile(path.join(backup, name!));
  assert.deepEqual(record.subarray(record.indexOf(10) + 1), before);
  assert.equal(readToolError(await mcp.call("vault_delete", note)).code, "vault_mutation.if_match_required");
});

test("a broken backup location blocks replacement and deletion and does not leak the host path", async t => {
  const { vault, open, backup } = await stdio(t);
  const note = { path: "note.md" }, file = path.join(vault, note.path);
  await writeFile(backup, "unrelated file");
  await writeFile(file, "keep me");
  const mcp = await open();
  await mcp.ok("vault_read", note);
  for (const [name, input] of [
    ["vault_replace_text", { ...note, oldText: "keep", newText: "lose" }],
    ["vault_write", { ...note, content: "clobber" }],
    ["vault_delete", { ...note, permanent: true }],
  ] as const) {
    const error = readToolError(await mcp.call(name, input));
    assert.equal(error.code, "vault_mutation.backup_failed");
    assert.equal(error.message.includes(vault), false);
    assert.equal(await readFile(file, "utf8"), "keep me");
  }
  assert.equal(await readFile(backup, "utf8"), "unrelated file");
});
