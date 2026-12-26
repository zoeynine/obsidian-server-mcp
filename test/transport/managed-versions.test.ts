import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  VaultMutationStore, VaultPathSandbox, computeContentVersion, getVersionGuard,
  getVaultDocumentMap, listVaultFiles, listVaultTags, readLinkedVaultNote, readVaultDocument, readVaultNote, searchVaultQuery,
  type ReadVaultDocumentOptions,
} from "../../src/core/index.js";
import { createVaultMcpServer, type VaultMcpServerDependencies, type VaultMcpServerOptions } from "../../src/transport/mcp/server.js";
import { readToolError } from "./tool-error.js";

type Profile = "standard" | "text";
type Data = Record<string, unknown>;
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
interface Endpoint { readonly client: Client; readonly profile: Profile }
const profiles: readonly Profile[] = ["standard", "text"];
const readName = (profile: Profile) => profile === "text" ? "vault_read_text" : "vault_read";
const mapName = (profile: Profile) => profile === "text" ? "vault_get_document_map_text" : "vault_get_document_map";
const searchName = (profile: Profile) => profile === "text" ? "search_query_text" : "search_query";

async function fixture(t: TestContext) {
  const vault = await mkdtemp(path.join(tmpdir(), "obsidian-managed-transport-"));
  const endpoints: { close(): Promise<void> }[] = [];
  t.after(async () => {
    try { for (const endpoint of endpoints) await endpoint.close(); }
    finally { await rm(vault, { recursive: true, force: true }); }
  });
  const sandbox = await VaultPathSandbox.create(vault);
  const store = await VaultMutationStore.create(sandbox);
  const reader = (input: string, options?: ReadVaultDocumentOptions) => readVaultDocument(sandbox, input, options);
  const dependencies: VaultMcpServerDependencies = {
    readDocument: (input, options) => readVaultNote(reader, input, options),
    getDocumentMap: (input, options) => getVaultDocumentMap(reader, input, options),
    listEntries: (input, options) => listVaultFiles(sandbox, input, options),
    searchQuery: (query, options) => searchVaultQuery(sandbox, reader, query, { ...options,
      wholeVaultPreviewExclusions: ["Room/记忆", "Room/diary", "Room/private-index.md", "OwnerJournal"] }),
    tagList: options => listVaultTags(sandbox, reader, options),
  };
  async function open(profile: Profile, mutations = store, options: VaultMcpServerOptions = {}, links = false): Promise<Endpoint> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const reads: VaultMcpServerDependencies = links ? { ...dependencies,
      readLink: (link, options) => readLinkedVaultNote(sandbox, reader, link, options),
    } : dependencies;
    const handle = serveStdio(() => createVaultMcpServer({ ...reads, mutations },
      { ...options, toolProfile: profile }), { transport: serverTransport });
    const client = new Client({ name: "managed-versions-test", version: "1.0.0" });
    endpoints.push({ async close() { try { await client.close(); } finally { await handle.close(); } } });
    await client.connect(clientTransport);
    await client.listTools();
    return { client, profile };
  }
  const openLinked = (profile: Profile, mutations = store, options: VaultMcpServerOptions = {}) =>
    open(profile, mutations, options, true);
  return { vault, store, open, openLinked };
}

function payload(result: ToolResult, profile: Profile): Data {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  if (profile === "standard") {
    assert.deepEqual(result.content, []);
    assert.ok(result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent));
    return result.structuredContent as Data;
  }
  assert.equal(Object.hasOwn(result, "structuredContent"), false);
  const first = result.content[0];
  assert.ok(first?.type === "text");
  const metadata = JSON.parse(first.text) as Data;
  assert.equal(first.text, JSON.stringify(metadata));
  const field = metadata["textField"];
  if (field === "content" || field === "result") {
    assert.equal(result.content.length, 2);
    const body = result.content[1];
    assert.ok(body?.type === "text");
    assert.equal(Object.hasOwn(metadata, field), false);
    const { textField: _textField, ...rest } = metadata;
    return { ...rest, [field]: body.text };
  }
  assert.equal(result.content.length, 1);
  return metadata;
}
async function call(endpoint: Endpoint, name: string, args: Data = {}): Promise<Data> {
  return payload(await endpoint.client.callTool({ name, arguments: args }), endpoint.profile);
}
function noVersions(value: unknown): void {
  if (Array.isArray(value)) { for (const item of value) noVersions(item); return; }
  if (value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    assert.ok(!["version", "versionGuard", "ifMatch", "ifMatchGuard", "expected", "actual", "expectedGuard", "actualGuard"].includes(key), key);
    noVersions(item);
  }
}
function conflict(result: ToolResult, code: string, automatic = true): void {
  const error = readToolError(result);
  assert.equal(error.code, code);
  if (automatic) {
    noVersions(error);
    assert.doesNotMatch(JSON.stringify(error), /sha256:[a-f0-9]{64}|\b[a-f0-9]{16}\b/u);
  }
}
function versions(value: Data, bytes: string): void {
  const version = computeContentVersion(bytes);
  assert.equal(value["version"], version);
  assert.equal(value["versionGuard"], getVersionGuard(version));
}

for (const profile of profiles) {
  test("managed " + profile + " follows whole, heading and block links with canonical paths and strict inputs", async t => {
    const f = await fixture(t), endpoint = await f.openLinked(profile);
    const name = readName(profile), note = "notes/target.md";
    const source = "# Root\r\n\r\n## Section\r\n来自链接 🌱。 ^block-1\r\n\r\n## Other\r\n其他正文。\r\n";
    await mkdir(path.join(f.vault, "notes"));
    await writeFile(path.join(f.vault, note), source);
    await writeFile(path.join(f.vault, "notes/origin.md"), "# Index\n");
    const tool = (await endpoint.client.listTools()).tools.find(tool => tool.name === name)!;
    assert.equal((tool.inputSchema.properties?.["link"] as Data)["type"], "string");
    assert.equal((tool.inputSchema.properties?.["sourcePath"] as Data)["type"], "string");
    assert.deepEqual((tool.inputSchema["oneOf"] as Data[]).map(branch => branch["required"]), [["path"], ["link"]]);

    const whole = await call(endpoint, name, { link: "[[notes/target|显示名称]]" });
    assert.equal(whole["path"], note);
    assert.equal(whole["content"], source);
    noVersions(whole);
    const heading = await call(endpoint, name, { link: "[[notes/target#Section|片段]]", includeVersion: true });
    assert.equal(heading["path"], note);
    assert.match(String(heading["result"]), /来自链接 🌱。/u);
    assert.equal(Object.hasOwn(heading, "content"), false);
    versions(heading, source);
    assert.deepEqual(await call(endpoint, name, {
      link: "[[#Section]]", sourcePath: note, scope: "marker",
    }), { path: note, result: "Section" });
    const block = await call(endpoint, name, {
      link: "[[./target#^block-1]]", sourcePath: "notes/origin.md", includeVersion: true,
    });
    assert.equal(block["path"], note);
    assert.equal(block["result"], "来自链接 🌱。");
    versions(block, source);
    const tooLarge = await endpoint.client.callTool({ name, arguments: {
      link: "[[notes/target#Section]]", maxBytes: Buffer.byteLength(source) - 1,
    } });
    assert.equal(readToolError(tooLarge).code, "vault_read.too_large");
    for (const arguments_ of [
      { link: "[[notes/target]]", path: note },
      { link: "[[notes/target]]", targetType: "heading", target: "Section" },
      { link: "[[notes/target]]", startLine: 1 },
      { link: "[[notes/target]]", endLine: 1 },
      { link: "[[#Section]]" },
      { link: "[[notes/target#Missing]]" },
    ]) {
      const rejected = await endpoint.client.callTool({ name, arguments: arguments_ });
      assert.equal(rejected.isError, true, JSON.stringify(arguments_));
      assert.equal(Object.hasOwn(rejected, "structuredContent"), false);
      assert.equal(JSON.stringify(rejected).includes("来自链接"), false);
    }
    assert.equal(await readFile(path.join(f.vault, note), "utf8"), source);
  });

  test("managed " + profile + " records only complete linked reads and retains the observed target version", async t => {
    const f = await fixture(t), endpoint = await f.openLinked(profile);
    const name = readName(profile), note = "notes/target.md", file = path.join(f.vault, note);
    const initial = "# Root\n\n## Section\ninitial ^part\n", saved = initial.replace("initial", "saved");
    await mkdir(path.dirname(file));
    await writeFile(file, initial);
    const save = () => endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: saved } });
    const missing = () => endpoint.client.callTool({ name, arguments: { link: "[[notes/target#Missing]]" } });
    for (const link of ["[[notes/target#Section]]", "[[notes/target#^part]]"]) {
      noVersions(await call(endpoint, name, { link }));
      conflict(await save(), "vault_mutation.if_match_required");
    }
    assert.equal((await missing()).isError, true);
    conflict(await save(), "vault_mutation.if_match_required");
    const invalid = await endpoint.client.callTool({ name, arguments: { path: note, link: "[[notes/target]]" } });
    assert.equal(invalid.isError, true);
    conflict(await save(), "vault_mutation.if_match_required");
    assert.equal(await readFile(file, "utf8"), initial);

    const complete = await call(endpoint, name, { link: "[[notes/target|完整笔记]]", includeVersion: true });
    assert.equal(complete["path"], note);
    versions(complete, initial);
    assert.equal(payload(await save(), profile)["message"], "OK");
    conflict(await save(), "vault_mutation.if_match_required");
    await call(endpoint, name, { link: "[[notes/target]]" });
    const changed = initial.replace("initial", "concurrent");
    await writeFile(file, changed);
    versions(await call(endpoint, name, { link: "[[notes/target#Section]]", includeVersion: true }), changed);
    conflict(await save(), "vault_mutation.version_conflict");
    assert.equal((await missing()).isError, true);
    conflict(await save(), "vault_mutation.version_conflict");
    assert.equal(await readFile(file, "utf8"), changed);

    await call(endpoint, name, { link: "[[notes/target]]" });
    await call(endpoint, name, { link: "[[notes/target#^part]]" });
    assert.equal((await missing()).isError, true);
    assert.equal(payload(await save(), profile)["message"], "OK");
    assert.equal(await readFile(file, "utf8"), saved);
  });

  test("managed " + profile + " clears stale review only on a missing whole-note link", async t => {
    const f = await fixture(t), endpoint = await f.openLinked(profile);
    const name = readName(profile), note = "notes/target.md", file = path.join(f.vault, note);
    await mkdir(path.dirname(file));
    await writeFile(file, "# Heading\n");
    await call(endpoint, name, { link: "[[notes/target]]" });
    await rm(file);
    const readMissing = (link: string) => endpoint.client.callTool({ name, arguments: { link } });
    const save = () => endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "new" } });
    assert.equal((await readMissing("[[notes/target#Heading]]")).isError, true);
    conflict(await save(), "vault_mutation.version_conflict");
    assert.equal((await readMissing("[[notes/target]]")).isError, true);
    assert.equal(payload(await save(), profile)["created"], true);
  });

  test("managed " + profile + " hides versions and retains explicit compatibility inputs", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const source = "# Root\n\ninitial\n";
    await writeFile(path.join(f.vault, "note.md"), source);
    for (const tool of (await endpoint.client.listTools()).tools) {
      assert.doesNotMatch(JSON.stringify({ input: tool.inputSchema, description: tool.description }), /\b(?:ifMatch|ifMatchGuard|includeVersion)\b/u, tool.name);
    }
    const reads = [
      [readName(profile), { path: "note.md" }],
      [mapName(profile), { path: "note.md" }],
      [searchName(profile), { query: { var: "content" } }],
    ] as const;
    for (const [name, args] of reads) {
      noVersions(await call(endpoint, name, args));
      const advanced = await call(endpoint, name, { ...args, includeVersion: true });
      if (name === searchName(profile)) {
        const rows = advanced["results"] as Data[];
        assert.equal(rows.length, 1);
        versions(rows[0]!, source);
      } else versions(advanced, source);
    }
    const stale = computeContentVersion("stale");
    const current = computeContentVersion(source);
    for (const condition of [{ ifMatch: stale }, { ifMatchGuard: getVersionGuard(stale) }]) {
      conflict(await endpoint.client.callTool({ name: "vault_append", arguments: { path: "note.md", content: "must not append", ...condition } }),
        "vault_mutation.version_conflict", false);
    }
    conflict(await endpoint.client.callTool({ name: "vault_append", arguments: {
      path: "note.md", content: "must not append", ifMatch: current, ifMatchGuard: getVersionGuard(current),
    } }), "vault_mutation.conflicting_preconditions", false);
    assert.equal(await readFile(path.join(f.vault, "note.md"), "utf8"), source);
    const replaced = await call(endpoint, "vault_replace_text", {
      path: "note.md", oldText: "initial", newText: "changed", ifMatch: current, includeVersion: true,
    });
    versions(replaced, await readFile(path.join(f.vault, "note.md"), "utf8"));
    const appended = await call(endpoint, "vault_append", {
      path: "note.md", content: "explicit guard", ifMatchGuard: replaced["versionGuard"], includeVersion: true,
    });
    versions(appended, await readFile(path.join(f.vault, "note.md"), "utf8"));
  });

  test("managed " + profile + " delivers raw source lines even when parsing fails and rejects invalid ranges", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const source = '\uFEFF---\r\nstatus: [broken\r\n---\n\n原文 "你好" 🌱\t字面 \\n\r';
    const note = { path: "note.md" };
    await writeFile(path.join(f.vault, note.path), source);
    const read = (options: Data) => endpoint.client.callTool({ name: readName(profile), arguments: { ...note, ...options } });
    const raw = await read({ startLine: 1, endLine: 5, includeVersion: true });
    const version = computeContentVersion(source);
    assert.deepEqual(payload(raw, profile), { ...note, version, versionGuard: getVersionGuard(version), result: source.slice(0, -1) });
    const blank = await read({ startLine: 4 });
    assert.deepEqual(payload(blank, profile), { ...note, result: "" });
    if (profile === "text") {
      assert.equal(raw.content.length, 2);
      assert.deepEqual(blank.content[1], { type: "text", text: "" });
    }
    assert.equal(readToolError(await read({})).code, "vault_semantic.invalid_frontmatter");
    assert.equal(readToolError(await read({ startLine: 5, maxBytes: Buffer.byteLength(source) - 1 })).code, "vault_read.too_large");
    for (const options of [{ endLine: 1 }, { startLine: 2, endLine: 1 }, { startLine: 6 },
      { startLine: 1, targetType: "heading", target: ["Root"] }]) {
      assert.equal(readToolError(await read(options)).code, "vault_semantic.invalid_line_range");
    }
    for (const options of [{ startLine: 0 }, { startLine: 1, endLine: Number.MAX_SAFE_INTEGER + 1 }]) {
      const invalid = await read(options);
      assert.equal(invalid.isError, true);
      assert.match(JSON.stringify(invalid.content), /Input validation error/u);
    }
  });

  test("managed " + profile + " never authorizes, refreshes or consumes a whole-file review through line reads", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const note = { path: "note.md" }, file = path.join(f.vault, note.path);
    await writeFile(file, "# Root\r\nfirst\r\nlast\n");
    const range = { ...note, startLine: 1, endLine: 3, includeVersion: true };
    const save = () => endpoint.client.callTool({ name: "vault_write", arguments: { ...note, content: "saved\n" } });
    await call(endpoint, readName(profile), range);
    conflict(await save(), "vault_mutation.if_match_required");
    await call(endpoint, readName(profile), note);
    const changed = "# Root\r\nchanged\r\nlast\n";
    await writeFile(file, changed);
    versions(await call(endpoint, readName(profile), range), changed);
    conflict(await save(), "vault_mutation.version_conflict");
    assert.equal(await readFile(file, "utf8"), changed);
    await call(endpoint, readName(profile), note);
    await call(endpoint, readName(profile), { ...note, startLine: 2 });
    assert.equal(payload(await save(), profile)["message"], "OK");
    assert.equal(await readFile(file, "utf8"), "saved\n");
  });

  test("managed " + profile + " recovers a mistyped long row by reading the indicated line and replacing only an exact copy", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const file = path.join(f.vault, "note.md"), prefix = "# Work\r\n\r\n";
    const row = "| 134 | " + "资料".repeat(72) + " | 联01/联02 | 待确认 |";
    const original = prefix + row + "\r\n", newText = row.replace("待确认", "完成");
    await writeFile(file, original);
    const request = { path: "note.md", oldText: row.replace("/联", "/"), newText };
    const failure = readToolError(await endpoint.client.callTool({ name: "vault_replace_text", arguments: request }));
    assert.equal(failure.code, "vault_mutation.text_not_found");
    const hint = failure.details?.["difference"] as Data;
    assert.equal(hint["line"], 3);
    assert.match(String(hint["provided"]), /联01\/02/u);
    assert.match(String(hint["actual"]), /联01\/联02/u);
    assert.equal(await readFile(file, "utf8"), original);
    const line = await call(endpoint, readName(profile), { path: request.path, startLine: hint["line"] });
    assert.deepEqual(line, { path: request.path, result: row });
    const saved = await call(endpoint, "vault_replace_text", { ...request, oldText: line["result"] });
    assert.equal(saved["replacementCount"], 1);
    assert.equal(await readFile(file, "utf8"), prefix + newText + "\r\n");
  });

  test("managed " + profile + " preserves search match lines and version options without authorizing whole-file writes", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const note = "搜索原文.md", file = path.join(f.vault, note);
    const line = '  交接 "原文" 🌱 字面 \\n\t' + "甲".repeat(150);
    const source = "# Root\r\n\r\n" + line;
    await writeFile(file, source, "utf8");
    const matches = [{ line: 3, text: line.slice(0, 120), truncated: true }];
    const args = { query: { in: ["交接", { var: "content" }] } };
    assert.deepEqual(await call(endpoint, searchName(profile), args),
      { results: [{ filename: note, result: true, matches }] });
    const version = computeContentVersion(source);
    assert.deepEqual(await call(endpoint, searchName(profile), { ...args, includeVersion: true }),
      { results: [{ filename: note, result: true, matches, version, versionGuard: getVersionGuard(version) }] });
    conflict(await endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "unreviewed replacement" } }),
      "vault_mutation.if_match_required");
    assert.equal(await readFile(file, "utf8"), source);
  });

  test("managed " + profile + " preserves search reports while stripping only entry version metadata", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const note = "note.md", damaged = "格式问题.md";
    const source = "---\nselection: {version: stored-version, versionGuard: stored-guard, label: selected}\n---\nordinary body\n";
    const damagedSource = "---\nprivateField: [broken\n---\nprivate-body-secret\n";
    await writeFile(path.join(f.vault, note), source);
    await writeFile(path.join(f.vault, damaged), damagedSource);
    const query = { var: "frontmatter.selection" };
    assert.equal(readToolError(await endpoint.client.callTool({ name: searchName(profile), arguments: { query } })).code,
      "vault_semantic.invalid_frontmatter");
    const report = { complete: false, evaluated: 1, skipped: 1,
      details: [{ filename: damaged, reason: "invalid_frontmatter" }], detailsTruncated: false };
    const result = { version: "stored-version", versionGuard: "stored-guard", label: "selected" };
    const args = { query, invalidDocuments: "report" };
    assert.deepEqual(await call(endpoint, searchName(profile), args), { results: [{ filename: note, result }], report });
    const version = computeContentVersion(source);
    const withVersion = await call(endpoint, searchName(profile), { ...args, includeVersion: true });
    assert.deepEqual(withVersion, { results: [{ filename: note, result, version, versionGuard: getVersionGuard(version) }], report });
    for (const secret of [f.vault, "privateField", "private-body-secret"]) assert.equal(JSON.stringify(withVersion).includes(secret), false, secret);
    conflict(await endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "unreviewed replacement" } }),
      "vault_mutation.if_match_required");
    assert.equal(await readFile(path.join(f.vault, note), "utf8"), source);
    assert.equal(await readFile(path.join(f.vault, damaged), "utf8"), damagedSource);
  });

  test("managed " + profile + " hides excluded previews for whole-Vault searches and restores them in a named room", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const notes: Record<string, string[]> = {
      "Room/记忆/private.md": ["needle memory-private-source", "needle second", "needle third", "needle fourth"],
      "Room/diary/private.md": ["needle diary-private-source"],
      "Room/private-index.md": ["needle mirror-private-source"],
      "OwnerJournal/private.md": ["needle owner-private-source"],
      "Room/ordinary.md": ["needle ordinary public source"],
    };
    for (const [filename, lines] of Object.entries(notes)) {
      const file = path.join(f.vault, filename);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, lines.join("\n") + "\n", "utf8");
    }
    const query = { in: ["needle", { var: "content" }] };
    const wholeVaultCalls: readonly Data[] = [{}, { scope: { directory: "", recursive: true }, includeVersion: true }];
    for (const options of wholeVaultCalls) {
      const raw = await endpoint.client.callTool({ name: searchName(profile), arguments: { query, ...options } });
      const result = payload(raw, profile), rows = result["results"] as Data[];
      assert.deepEqual(rows.map(row => row["filename"]).sort(), Object.keys(notes).sort());
      for (const row of rows) {
        const filename = row["filename"] as string, lines = notes[filename]!;
        const version = computeContentVersion(lines.join("\n") + "\n");
        assert.deepEqual(row, { filename, result: true,
          ...(filename === "Room/ordinary.md" ? { matches: [{ line: 1, text: lines[0] }] } : {}),
          ...(options["includeVersion"] === true ? { version, versionGuard: getVersionGuard(version) } : {}),
        });
      }
      for (const marker of ["memory-private-source", "diary-private-source", "mirror-private-source", "owner-private-source"]) {
        assert.equal(JSON.stringify(raw).includes(marker), false, marker);
      }
    }
    const scoped = await call(endpoint, searchName(profile), {
      query, scope: { directory: "Room", recursive: true }, includeVersion: true,
    });
    const scopedRows = scoped["results"] as Data[];
    assert.deepEqual(scopedRows.map(row => row["filename"]).sort(), Object.keys(notes).filter(filename => filename.startsWith("Room/")).sort());
    for (const row of scopedRows) {
      const filename = row["filename"] as string, lines = notes[filename]!;
      const version = computeContentVersion(lines.join("\n") + "\n");
      assert.deepEqual(row, { filename, result: true, version, versionGuard: getVersionGuard(version),
        matches: lines.slice(0, 3).map((text, index) => ({ line: index + 1, text })),
        ...(lines.length > 3 ? { moreLines: true } : {}),
      });
    }
  });

  test("managed " + profile + " supports consecutive memory edits without rereading or displaying versions", async t => {
    const f = await fixture(t), endpoint = await f.open(profile);
    const note = "memory.md";
    noVersions(await call(endpoint, "vault_write", { path: note, content: "# Memories\n\nSeed.\n" }));
    for (let i = 1; i <= 10; i++) noVersions(await call(endpoint, "vault_append", { path: note, content: "memory " + i + "\n" }));
    for (const [oldText, newText] of [["Seed.", "Seed revised."], ["Seed revised.", "Seed final."]]) {
      const receipt = await call(endpoint, "vault_replace_text", { path: note, oldText, newText });
      assert.equal(receipt["replacementCount"], 1);
      noVersions(receipt);
    }
    const inserted = await call(endpoint, "vault_insert_heading", {
      path: note, parent: ["Memories"], place: "last", title: "Next", body: "next-body\n",
    });
    noVersions(inserted);
    assert.deepEqual(inserted["headingPath"], ["Memories", "Next"]);
    assert.equal(inserted["headingLevel"], 2);
    for (const operation of ["prepend", "append"]) noVersions(await call(endpoint, "vault_patch", {
      path: note, targetType: "heading", target: ["Memories", "Next"], operation, content: operation + " text\n",
    }));
    const saved = await readFile(path.join(f.vault, note), "utf8");
    for (let i = 1; i <= 10; i++) assert.equal(saved.split("memory " + i + "\n").length, 2);
    for (const fragment of ["Seed final.", "## Next", "next-body", "prepend text", "append text"]) assert.ok(saved.includes(fragment), fragment);
    conflict(await endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "old draft" } }), "vault_mutation.if_match_required");
    assert.equal(await readFile(path.join(f.vault, note), "utf8"), saved);
  });

  test("managed " + profile + " authorizes destructive edits only after a whole read and invalidates it on write", async t => {
    const f = await fixture(t), endpoint = await f.open(profile), other = await f.open(profile);
    const note = "note.md", file = path.join(f.vault, note), source = "# Root\n\nfirst paragraph\n\nsecond paragraph\n";
    await writeFile(file, source);
    const destructive = [
      ["vault_write", { path: note, content: "replace all" }],
      ["vault_patch", { path: note, targetType: "heading", target: ["Root"], operation: "replace", content: "replacement" }],
      ["vault_patch", { path: note, targetType: "heading", target: ["Root"], operation: "append", within: 0, content: "position edit" }],
      ["vault_delete", { path: note }],
      ["vault_move", { path: note, destination: "moved.md" }],
    ] as const;
    for (const authorizer of [
      () => call(endpoint, readName(profile), { path: note, targetType: "heading", target: ["Root"] }),
      () => call(endpoint, mapName(profile), { path: note }),
      () => call(endpoint, searchName(profile), { query: { var: "content" } }),
      () => call(other, readName(profile), { path: note }),
    ]) {
      await authorizer();
      for (const [name, args] of destructive) conflict(await endpoint.client.callTool({ name, arguments: args }), "vault_mutation.if_match_required");
      assert.equal(await readFile(file, "utf8"), source);
    }
    await call(endpoint, readName(profile), { path: note });
    noVersions(await call(other, "vault_write", { path: note, content: "# Root\n\nother connection saved\n" }));
    conflict(await endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "stale draft" } }), "vault_mutation.version_conflict");
    assert.equal(await readFile(file, "utf8"), "# Root\n\nother connection saved\n");
    await call(endpoint, readName(profile), { path: note });
    noVersions(await call(endpoint, "vault_write", { path: note, content: "# Root\n\nreviewed content\n" }));
    conflict(await endpoint.client.callTool({ name: "vault_write", arguments: { path: note, content: "repeat draft" } }), "vault_mutation.if_match_required");
    await call(endpoint, readName(profile), { path: note });
    noVersions(await call(endpoint, "vault_patch", {
      path: note, targetType: "heading", target: ["Root"], operation: "replace", within: 0, content: "reviewed paragraph",
    }));
    conflict(await endpoint.client.callTool({ name: "vault_delete", arguments: { path: note } }), "vault_mutation.if_match_required");
    await call(endpoint, readName(profile), { path: note });
    noVersions(await call(endpoint, "vault_delete", { path: note }));
    await assert.rejects(readFile(file), { code: "ENOENT" });
  });
}

test("an explicitly shared managed store preserves one connection's reads across standard and Text requests", async t => {
  const f = await fixture(t), shared = f.store.forConnection();
  const standard = await f.open("standard", shared), text = await f.open("text", shared);
  await writeFile(path.join(f.vault, "note.md"), "# Root\n\noriginal\n");
  await call(standard, "vault_read", { path: "note.md" });
  noVersions(await call(text, "vault_write", { path: "note.md", content: "# Root\n\nshared read saved\n" }));
  conflict(await standard.client.callTool({ name: "vault_write", arguments: { path: "note.md", content: "already consumed" } }), "vault_mutation.if_match_required");
  await call(text, "vault_read_text", { path: "note.md" });
  noVersions(await call(standard, "vault_move", { path: "note.md", destination: "moved.md" }));
  assert.equal(await readFile(path.join(f.vault, "moved.md"), "utf8"), "# Root\n\nshared read saved\n");
  conflict(await text.client.callTool({ name: "vault_delete", arguments: { path: "moved.md" } }), "vault_mutation.if_match_required");
  await call(standard, "vault_read", { path: "moved.md" });
  noVersions(await call(text, "vault_delete", { path: "moved.md" }));
});

test("directory preview and confirmation share only one grant across standard and Text requests", async t => {
  const f = await fixture(t), shared = f.store.forConnection();
  const first = await f.open("standard", shared), other = await f.open("text");
  const source = "room/notes", target = "room/archive";
  const paths = { path: source, destination: target };
  await mkdir(path.join(f.vault, source), { recursive: true });
  await writeFile(path.join(f.vault, source, "note.md"), "unchanged");
  const tool = (await first.client.listTools()).tools.find(item => item.name === "vault_move")!;
  assert.deepEqual(Object.keys(tool.inputSchema.properties!).sort(),
    ["allowOverwrite", "confirmationToken", "destination", "directory", "path", "updateLinks"]);
  const move = (endpoint: Endpoint, options: Data) =>
    endpoint.client.callTool({ name: "vault_move", arguments: { ...paths, ...options } });
  conflict(await move(first, {}), "vault_mutation.if_match_required");
  const preview = await call(first, "vault_move", { ...paths, directory: "preview" });
  assert.equal(preview["message"], "PREVIEW");
  assert.equal(preview["files"], 1);
  noVersions(preview);
  const confirmationToken = preview["confirmationToken"];
  assert.equal(typeof confirmationToken, "string");
  const confirmation = { directory: "confirm", confirmationToken };
  for (const bad of [{ confirmationToken }, { directory: "preview", confirmationToken }, { directory: "confirm" },
    { ...confirmation, allowOverwrite: true }, { directory: "preview", ifMatch: computeContentVersion("unchanged") },
    { ...confirmation, ifMatchGuard: "a".repeat(16) }]) assert.equal((await move(first, bad)).isError, true);
  conflict(await move(other, confirmation), "vault_mutation.preview_required");
  const second = await f.open("text", shared);
  const receipt = await call(second, "vault_move", { ...paths, ...confirmation });
  assert.deepEqual(receipt, { message: "OK", oldPath: source, newPath: target, files: 1, subdirectories: 0,
    sizeBytes: 9, linksRewritten: false });
  conflict(await move(first, confirmation), "vault_mutation.preview_required");
  const reversed = { path: target, destination: source };
  const reverse = await call(second, "vault_move", { ...reversed, directory: "preview" });
  await writeFile(path.join(f.vault, target, "note.md"), "different");
  const stale = readToolError(await move(first, { ...reversed, directory: "confirm", confirmationToken: reverse["confirmationToken"] }));
  assert.equal(stale.code, "vault_mutation.target_changed");
  assert.match(stale.message, /preview/i);
  assert.equal(await readFile(path.join(f.vault, target, "note.md"), "utf8"), "different");
});

test("legacy servers isolate directory previews while retaining the file-only default", async t => {
  const f = await fixture(t), options = { versionMode: "legacy" } as const;
  const first = await f.open("text", f.store, options), other = await f.open("text", f.store, options);
  const args = { path: "old", destination: "new" };
  await mkdir(path.join(f.vault, "old"));
  const move = (endpoint: Endpoint, params: Data) => endpoint.client.callTool({ name: "vault_move", arguments: params });
  conflict(await move(first, args), "vault_mutation.unsafe_target");
  const preview = await call(first, "vault_move", { ...args, directory: "preview" });
  const confirm = { ...args, directory: "confirm", confirmationToken: preview["confirmationToken"] };
  conflict(await move(other, confirm), "vault_mutation.preview_required");
  assert.equal((await call(first, "vault_move", confirm))["message"], "OK");
});
