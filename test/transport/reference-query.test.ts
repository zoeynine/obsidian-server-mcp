import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { binaryClient, binaryFixture } from "../helpers/binary-fixture.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { REFERENCE_QUERY_TOOL_NAME, registerReferenceQuery } from "../../src/transport/mcp/reference-query.js";
import { computeContentVersion, getVersionGuard, queryUnresolvedReferences, readVaultDocument,
  type UnresolvedQueryResult } from "../../src/core/index.js";
import type { ReferenceQueryResult } from "../../src/core/reference/types.js";
import type { OutgoingQueryResult } from "../../src/core/reference/outgoing.js";
import { readToolError } from "./tool-error.js";

const tool = REFERENCE_QUERY_TOOL_NAME;
const args = { scope: { directory: "", recursive: true }, target: { path: "Note.md" } };
test("stock stdio executes the new reference tool against a disposable Vault", async t => {
  const f = await binaryFixture(t);
  await writeFile(path.join(f.vault, "Note.md"), "# Title\n[[#Title]]\n");
  await writeFile(path.join(f.vault, "refs.md"), "[[missing/Plan]]\n");
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.resolve(".test-dist/src/stdio-main.js")], env: { OBSIDIAN_VERSION_MODE: "legacy", OBSIDIAN_VAULT_ROOT: f.vault }, stderr: "pipe" });
  const client = new Client({ name: "reference-stdio-test", version: "1.0.0" });
  t.after(async () => { await client.close(); });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 15);
  const schema = tools.find(entry => entry.name === tool)!.inputSchema;
  assert.match(JSON.stringify(schema.properties?.["direction"]), /unresolved/u);
  // A connector can filter the request to the properties in its chosen branch.
  const branches = schema["oneOf"] as { properties: Record<string, { const?: string }>;
    required: string[]; additionalProperties: boolean }[];
  const perNote = { maxFileBytes: 4096, maxResults: 10, maxOutputBytes: 4096 };
  const scan = { ...perNote, maxEntries: 100, maxFiles: 50, maxTotalBytes: 8192, resolutionScope: args.scope };
  for (const request of [
    { ...args, ...scan },
    { direction: "outgoing", source: { path: "Note.md" }, ...perNote },
    { direction: "unresolved", scope: args.scope, ...scan },
  ]) {
    const branch = branches.find(b => b.properties["direction"]?.const === ("direction" in request ? request.direction : undefined))!;
    assert.deepEqual(Object.keys(branch.properties).sort(), Object.keys(request).sort());
    assert.equal(branch.additionalProperties, false);
    for (const key of branch.required) assert.ok(Object.hasOwn(branch.properties, key), key);
  }
  const response = await client.callTool({ name: tool, arguments: args });
  assert.notEqual(response.isError, true);
  assert.equal((response.structuredContent as unknown as ReferenceQueryResult).matches[0]!.raw, "[[#Title]]");
  const outgoing = await client.callTool({ name: tool, arguments: { direction: "outgoing", source: { path: "Note.md" } } });
  assert.notEqual(outgoing.isError, true);
  const mentions = outgoing.structuredContent as unknown as OutgoingQueryResult;
  assert.equal(mentions.source.path, "Note.md");
  assert.deepEqual(mentions.links.map(link => link.raw), ["[[#Title]]"]);
  assert.equal(Object.hasOwn(mentions, "matches"), false);
  const follow = await client.callTool({ name: "vault_read", arguments: {
    link: mentions.links[0]!.raw, sourcePath: mentions.source.path, scope: "marker",
  } });
  assert.notEqual(follow.isError, true);
  assert.deepEqual(follow.structuredContent, { ...mentions.source, result: "Title" });
  const unresolved = await client.callTool({ name: tool, arguments: { direction: "unresolved", scope: args.scope } });
  assert.notEqual(unresolved.isError, true);
  const missing = unresolved.structuredContent as unknown as UnresolvedQueryResult;
  assert.equal(missing.total, 1);
  assert.deepEqual(missing.unresolved, [{ target: "missing/Plan.md", kind: "path", count: 1, sources: [{
    path: "refs.md", line: 1, column: 1, embed: false,
    version: computeContentVersion("[[missing/Plan]]\n"), versionGuard: getVersionGuard(computeContentVersion("[[missing/Plan]]\n")),
  }] }]);
});
test("reference query adds a strictly typed read-only tool alongside the fourteen-tool baseline", async t => {
  const old = await binaryClient(t);
  const current = await binaryClient(t, { referenceQuery: true });
  const before = (await old.client.listTools()).tools;
  const after = (await current.client.listTools()).tools;
  assert.equal(before.length, 14);
  assert.equal(after.length, 15);
  for (const entry of before) assert.deepEqual(after.find(item => item.name === entry.name), entry);
  const entry = after.find(item => item.name === tool)!;
  assert.deepEqual(entry.inputSchema.required, ["scope", "target"]);
  assert.ok(entry.outputSchema);
  assert.deepEqual(entry.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  await writeFile(path.join(current.vault, "Note.md"), "# Title\n");
  await writeFile(path.join(current.vault, "ref.md"), "[[Note#Title|label]]");
  const response = await current.client.callTool({ name: tool, arguments: args });
  assert.notEqual(response.isError, true);
  assert.deepEqual(response.content, []);
  const result = response.structuredContent as unknown as ReferenceQueryResult;
  assert.equal(result.matches[0]!.raw, "[[Note#Title|label]]");
  assert.equal(result.matches[0]!.source.path, "ref.md");
  assert.equal(result.coverage.offsetUnit, "utf16");
});

test("reference wire rejects missing, malformed, oversized and unknown inputs before running core", async t => {
  let calls = 0;
  const { client } = await binaryClient(t, { referenceQuery: async () => { calls++; throw new Error("should not run"); } });
  for (const input of [{}, { target: args.target }, { ...args, scope: { directory: "" } },
    { ...args, scope: { directory: "", recursive: "true" } }, { ...args, target: { path: "x", extra: true } },
    { ...args, extra: true }, { ...args, maxFiles: 10001 }, { ...args, maxOutputBytes: 0 }, { ...args, target: { path: "x", heading: [] } },
    { direction: "outgoing", source: { path: "Note.md" } }, { ...args, direction: "incoming" }]) {
    assert.equal((await client.callTool({ name: tool, arguments: input })).isError, true);
  }
  assert.equal(calls, 0);
});

test("reference query errors are compact, stable and do not disclose unexpected roots or stacks", async t => {
  const real = await binaryClient(t, { referenceQuery: true });
  await writeFile(path.join(real.vault, "Note.md"), "# Title\n");
  await writeFile(path.join(real.vault, "ref.md"), "[[Note]] [[Note]]");
  for (const [input, code] of [[{ ...args, maxResults: 1 }, "reference_query.budget_exceeded"],
    [{ ...args, target: { path: "../outside.md" } }, "vault_path.parent_traversal"],
    [{ ...args, target: { path: "Note.md", heading: ["Title"], block: "id" } }, "reference_query.invalid_input"]] as const) {
    const response = await real.client.callTool({ name: tool, arguments: input });
    assert.equal(response.isError, true);
    assert.equal(readToolError(response).code, code);
    assert.ok(!JSON.stringify(response).includes(real.vault));
  }
  const broken = await binaryClient(t, { referenceQuery: async () => { throw new Error("SECRET_HOST_ROOT stack"); } });
  const response = await broken.client.callTool({ name: tool, arguments: args });
  assert.equal(response.isError, true);
  assert.equal(readToolError(response).code, "reference_query.internal_error");
  assert.doesNotMatch(JSON.stringify(response), /SECRET_HOST_ROOT|stack/u);
});

test("managed Text unresolved queries work independently of outgoing and validate their own contract", async t => {
  const f = await binaryFixture(t);
  const text = "[[missing/Plan|label]]\n![[missing/Plan#Title]]\n";
  await writeFile(path.join(f.vault, "refs.md"), text);
  const server = new McpServer({ name: "unresolved-text-test", version: "1" });
  const queries: unknown[] = [];
  let incomingCalls = 0, remembered = 0;
  registerReferenceQuery(server, async () => { incomingCalls++; throw new Error("Unexpected incoming query"); }, true,
    { rememberBinary: () => { remembered++; } }, undefined, async input => {
      queries.push(input);
      return queryUnresolvedReferences(f.sandbox, (p, o) => readVaultDocument(f.sandbox, p, o), input);
    });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unresolved-text-test", version: "1" });
  t.after(async () => { try { await client.close(); } finally { await server.close(); } });
  await server.connect(right);
  await client.connect(left);
  const metadata = (await client.listTools()).tools.find(entry => entry.name === tool)!;
  assert.equal(Object.hasOwn(metadata, "outputSchema"), false);
  assert.equal(Object.hasOwn(metadata.inputSchema.properties ?? {}, "includeVersion"), false);
  const query = { direction: "unresolved", scope: args.scope };
  const sources = [{ path: "refs.md", line: 1, column: 1, embed: false },
    { path: "refs.md", line: 2, column: 1, embed: true }];
  for (const includeVersion of [undefined, true]) {
    const response = await client.callTool({ name: tool, arguments: {
      ...query, ...(includeVersion !== undefined && { includeVersion }),
    } });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    assert.equal(Object.hasOwn(response, "structuredContent"), false);
    assert.equal(response.content.length, 1);
    const block = response.content[0];
    assert.ok(block?.type === "text");
    const result = JSON.parse(block.text) as UnresolvedQueryResult;
    assert.equal(result.direction, "unresolved");
    assert.deepEqual(result.scope, query.scope);
    assert.deepEqual(result.resolutionScope, args.scope);
    assert.equal(result.total, 2);
    assert.deepEqual(result.unresolved, [{ target: "missing/Plan.md", kind: "path", count: 2,
      sources: sources.map(source => includeVersion ? { ...source,
        version: computeContentVersion(text), versionGuard: getVersionGuard(computeContentVersion(text)),
      } : source) }]);
    assert.deepEqual(result.uncertain, { ambiguous: 0, unknown: 0, unsupported: 0 });
    assert.equal(result.coverage.complete, true);
  }
  assert.deepEqual(queries, [query, query]);
  for (const input of [
    { direction: "unresolved" }, { ...query, scope: { directory: "" } },
    { ...query, target: args.target }, { ...query, source: { path: "refs.md" } },
    { ...query, scope: { directory: "", recursive: "true" } }, { ...query, resolutionScope: { directory: "" } },
    { ...query, maxFiles: 10001 }, { ...query, maxResults: 0 }, { ...query, includeVersion: "true" },
    { ...query, unexpected: true }, { direction: "outgoing", source: { path: "refs.md" } },
  ]) assert.equal((await client.callTool({ name: tool, arguments: input })).isError, true, JSON.stringify(input));
  assert.equal(queries.length, 2);
  assert.equal(incomingCalls, 0);
  assert.equal(remembered, 0);
});
