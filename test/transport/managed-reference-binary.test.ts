import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { ReferenceQueryInput, ReferenceQueryResult } from "../../src/core/reference/types.js";
import type { OutgoingQueryInput, OutgoingQueryResult } from "../../src/core/reference/outgoing.js";
import type { VaultBinaryReference, VaultBinaryResult } from "../../src/core/binary/read-vault-binary.js";
import { computeContentVersion, getVersionGuard, type ContentVersion } from "../../src/core/version/content-version.js";
import { registerReferenceQuery, type OutgoingQueryUseCase } from "../../src/transport/mcp/reference-query.js";
import { registerVaultBinaryTool, type VaultBinaryLinkProvider, type VaultBinaryReadUseCase } from "../../src/transport/mcp/vault-read-binary.js";
import { readToolError } from "./tool-error.js";

type Managed = NonNullable<Parameters<typeof registerVaultBinaryTool>[4]>;
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const data = Buffer.from([0, 0xff, 0x1b, 0x42]);
const version = computeContentVersion(data), versionGuard = getVersionGuard(version);
const bytes: VaultBinaryResult = { kind: "bytes", path: "attachment.bin", mimeType: "application/octet-stream",
  sizeBytes: data.byteLength, version, versionGuard, data };
const query = { scope: { directory: "", recursive: true }, target: { path: "version.md" } };
const occurrence = { source: { path: "versionGuard.md", version, versionGuard }, start: 0, end: 25,
  line: 1, column: 1, raw: "[[version#versionGuard]] " + version, href: "version#versionGuard",
  syntax: "wikilink" as const, embed: false, status: "resolved" as const, reason: "version is user text",
  destination: { path: "version.md", heading: ["version", "versionGuard"] } };
const references: ReferenceQueryResult = {
  target: { path: "version.md", heading: ["version", "versionGuard"], fileExists: true,
    status: "resolved", reason: "version is user text", version, versionGuard },
  scope: query.scope, resolutionScope: query.scope,
  coverage: { complete: true, incomingOutsideScope: "unknown", atomicSnapshot: false, offsetUnit: "utf16",
    positionBase: 1, sourcesScanned: 1, entriesVisited: 2, bytesRead: 25, excluded: ["version", "versionGuard"] },
  matches: [occurrence], uncertain: [{ ...occurrence, status: "unknown", reason: "versionGuard is user text" }],
};
const outgoingQuery = { direction: "outgoing", source: { path: "versionGuard.md" } } as const;
const outgoingReferences: OutgoingQueryResult = { ...outgoingQuery, source: { ...outgoingQuery.source, version, versionGuard },
  links: [{ start: 0, end: occurrence.raw.length, line: 1, column: 1, raw: occurrence.raw, href: occurrence.href,
    syntax: "wikilink", embed: false, unsupported: "versionGuard is user text" }] };

async function fixture(t: TestContext, textOnly: boolean, managed?: Managed,
  readBinary: VaultBinaryReadUseCase = async () => bytes, createLink?: VaultBinaryLinkProvider, outgoing?: OutgoingQueryUseCase) {
  const server = new McpServer({ name: "managed-reference-binary-test", version: "1" });
  const queries: ReferenceQueryInput[] = [];
  const outgoingQueries: OutgoingQueryInput[] = [];
  registerReferenceQuery(server, async input => { queries.push(input); return references; }, textOnly, managed,
    outgoing ? async input => { outgoingQueries.push(input); return outgoing(input); } : undefined);
  registerVaultBinaryTool(server, readBinary, createLink, textOnly, managed);
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "managed-reference-binary-test", version: "1" });
  t.after(async () => { try { await client.close(); } finally { await server.close(); } });
  await server.connect(right);
  await client.connect(left);
  await client.listTools();
  return { client, queries, outgoingQueries };
}

function metadata<T = Record<string, unknown>>(result: ToolResult, textOnly: boolean): T {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  if (!textOnly) {
    assert.ok(result.structuredContent);
    return result.structuredContent as T;
  }
  assert.equal(Object.hasOwn(result, "structuredContent"), false);
  const first = result.content[0];
  assert.ok(first?.type === "text");
  return JSON.parse(first.text) as T;
}

for (const textOnly of [false, true]) {
  const profile = textOnly ? "text" : "standard";
  for (const managedMode of [false, true]) {
    test((managedMode ? "managed " : "legacy ") + profile + " separates incoming queries from outgoing source mentions", async t => {
      const remembered: [string, ContentVersion][] = [];
      const f = await fixture(t, textOnly,
        managedMode ? { rememberBinary: (path, version) => { remembered.push([path, version]); } } : undefined,
        undefined, undefined, async () => outgoingReferences);
      const tool = (await f.client.listTools()).tools.find(tool => tool.name === "reference_query")!;
      const properties = tool.inputSchema.properties ?? {};
      for (const key of ["direction", "source", "scope", "target"]) assert.equal(Object.hasOwn(properties, key), true, key);
      assert.equal(Object.hasOwn(properties, "includeVersion"), false);
      const branches = tool.inputSchema["oneOf"] as { required: string[] }[];
      assert.deepEqual(branches.map(branch => branch.required), [["scope", "target"], ["direction", "source"]]);
      assert.equal(Object.hasOwn(tool, "outputSchema"), !textOnly);
      assert.deepEqual(metadata(await f.client.callTool({ name: "reference_query",
        arguments: { ...query, ...(managedMode ? { includeVersion: true } : {}) } }), textOnly), references);
      assert.deepEqual(f.queries, [query]);
      const budgets = { maxFileBytes: 4096, maxResults: 2, maxOutputBytes: 1024 };
      const variants: readonly { includeVersion?: boolean }[] = managedMode ? [{}, { includeVersion: false }, { includeVersion: true }] : [{}];
      for (const advanced of variants) {
        const response = await f.client.callTool({ name: "reference_query", arguments: { ...outgoingQuery, ...budgets, ...advanced } });
        const result = metadata(response, textOnly);
        assert.deepEqual(result, { ...outgoingReferences,
          source: managedMode && advanced.includeVersion !== true ? outgoingQuery.source : outgoingReferences.source });
        if (textOnly) assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify(result) }]);
        else assert.deepEqual(response.content, []);
      }
      assert.equal(f.outgoingQueries.length, managedMode ? 3 : 1);
      for (const actual of f.outgoingQueries) assert.deepEqual(actual, { ...outgoingQuery, ...budgets });
      for (const input of [
        {}, { source: outgoingQuery.source }, { direction: "outgoing" }, { ...query, source: outgoingQuery.source },
        { ...query, direction: "incoming" }, { ...outgoingQuery, target: query.target }, { ...outgoingQuery, scope: query.scope },
        { ...outgoingQuery, resolutionScope: query.scope }, { ...outgoingQuery, source: { path: "x", extra: true } },
        { ...outgoingQuery, unknown: true }, { ...outgoingQuery, maxFileBytes: 0 }, { ...outgoingQuery, maxResults: 10001 },
        { ...outgoingQuery, maxOutputBytes: 0 }, ...["maxEntries", "maxFiles", "maxTotalBytes"].map(key => ({ ...outgoingQuery, [key]: 1 })),
        { ...outgoingQuery, includeVersion: managedMode ? "true" : true },
      ]) assert.equal((await f.client.callTool({ name: "reference_query", arguments: input })).isError, true);
      assert.equal(f.outgoingQueries.length, managedMode ? 3 : 1);
      assert.deepEqual(f.queries, [query]);
      assert.deepEqual(remembered, []);
    });
  }

  test("managed " + profile + " references hide only protocol versions and never register a read", async t => {
    const remembered: [string, ContentVersion][] = [];
    const f = await fixture(t, textOnly, { rememberBinary: (path, version) => { remembered.push([path, version]); } });
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === "reference_query")!;
    assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, "includeVersion"), false);
    assert.deepEqual(tool.inputSchema.required, ["scope", "target"]);
    assert.equal(Object.hasOwn(tool, "outputSchema"), !textOnly);
    for (const advanced of [{}, { includeVersion: false }]) {
      const result = metadata<ReferenceQueryResult>(await f.client.callTool({
        name: "reference_query", arguments: { ...query, ...advanced },
      }), textOnly);
      assert.deepEqual(result.target, { path: "version.md", heading: ["version", "versionGuard"],
        fileExists: true, status: "resolved", reason: "version is user text" });
      for (const [actual, original] of [[result.matches[0]!, references.matches[0]!], [result.uncertain[0]!, references.uncertain[0]!]] as const) {
        assert.deepEqual(actual.source, { path: "versionGuard.md" });
        assert.equal(actual.raw, original.raw);
        assert.equal(actual.href, original.href);
        assert.equal(actual.reason, original.reason);
        assert.deepEqual(actual.destination, original.destination);
      }
      assert.deepEqual(result.coverage, references.coverage);
    }
    assert.deepEqual(metadata(await f.client.callTool({ name: "reference_query",
      arguments: { ...query, includeVersion: true } }), textOnly), references);
    assert.deepEqual(f.queries, [query, query, query]);
    for (const args of [{ ...query, includeVersion: "true" }, { ...query, unknown: true }]) {
      assert.equal((await f.client.callTool({ name: "reference_query", arguments: args })).isError, true);
    }
    assert.equal(f.queries.length, 3);
    assert.deepEqual(remembered, []);
  });

  test("managed " + profile + " binary reads record only delivered explicit complete bytes and preserve native resources", async t => {
    const remembered: [string, ContentVersion][] = [], links: VaultBinaryReference[] = [];
    let current: VaultBinaryResult = bytes;
    const f = await fixture(t, textOnly, { rememberBinary: (path, version) => { remembered.push([path, version]); } },
      async () => current, async ref => {
        assert.equal(Object.isFrozen(ref), true);
        links.push(ref);
        return { uri: "https://example.invalid/download?signature=fixture", expiresAt: new Date(Date.now() + 60_000).toISOString() };
      });
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === "vault_read_binary")!;
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ["path", "as"]);
    assert.equal(Object.hasOwn(tool, "outputSchema"), !textOnly);
    const nativeAt = textOnly ? 1 : 0;
    const implicit = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin" } });
    assert.equal(metadata(implicit, textOnly)["version"], undefined);
    assert.deepEqual(remembered, []);
    const result = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "bytes" } });
    const compact = metadata(result, textOnly);
    assert.equal(Object.hasOwn(compact, "version"), false);
    assert.equal(Object.hasOwn(compact, "versionGuard"), false);
    assert.equal(compact["delivery"], "bytes");
    assert.equal(result.content.length, nativeAt + 1);
    const resource = result.content[nativeAt];
    assert.ok(resource?.type === "resource" && "blob" in resource.resource);
    assert.deepEqual(Buffer.from(resource.resource.blob, "base64"), data);
    assert.equal(new URL(resource.resource.uri).searchParams.get("version"), version);
    assert.equal(compact["uri"], resource.resource.uri);
    assert.deepEqual(remembered, [["attachment.bin", version]]);
    const again = await f.client.readResource({ uri: resource.resource.uri });
    assert.deepEqual(again.contents, [{ uri: resource.resource.uri, mimeType: "application/octet-stream", blob: data.toString("base64") }]);
    await assert.rejects(f.client.readResource({ uri: resource.resource.uri + "&extra=1" }), /invalid_resource/u);
    assert.equal(remembered.length, 1);
    const replacement = Buffer.from([1, 2, 3, 4]), nextVersion = computeContentVersion(replacement);
    current = { ...bytes, data: replacement, version: nextVersion, versionGuard: getVersionGuard(nextVersion) };
    await assert.rejects(f.client.readResource({ uri: resource.resource.uri }), /version_conflict/u);
    assert.equal(remembered.length, 1);
    current = bytes;
    const full = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "bytes", includeVersion: true } });
    assert.equal(metadata(full, textOnly)["version"], version);
    assert.equal(metadata(full, textOnly)["versionGuard"], versionGuard);
    assert.deepEqual(full.content[nativeAt], resource);
    assert.equal(remembered.length, 2);
    current = { ...bytes, sizeBytes: data.byteLength + 1 };
    metadata(await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "bytes" } }), textOnly);
    assert.equal(remembered.length, 2);
    current = { ...bytes, kind: "image", mimeType: "image/png", data: Buffer.from("webp-preview"), outputMimeType: "image/webp",
      width: 4, height: 2, firstFrameOnly: false };
    const image = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "auto" } });
    assert.equal(Object.hasOwn(metadata(image, textOnly), "version"), false);
    assert.deepEqual(image.content[nativeAt], { type: "image", data: current.data.toString("base64"), mimeType: "image/webp" });
    assert.equal(remembered.length, 2);
    current = { path: bytes.path, mimeType: "image/png", sizeBytes: data.byteLength,
      kind: "link", reason: "image_preview_unavailable", version, versionGuard };
    for (const includeVersion of [false, true]) {
      const linked = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "link", includeVersion } });
      assert.equal(metadata(linked, textOnly)["version"], includeVersion ? version : undefined);
      assert.equal(linked.content[nativeAt]?.type, "resource_link");
      assert.equal(links.at(-1)?.version, version);
      assert.equal(links.at(-1)?.versionGuard, versionGuard);
      assert.equal(remembered.length, 2);
    }
  });

  test("managed " + profile + " binary failures retain permission and link checks without remembering a read", async t => {
    const remembered: [string, ContentVersion][] = [];
    let deny = true;
    const f = await fixture(t, textOnly, { rememberBinary: (path, version) => { remembered.push([path, version]); } }, async () => {
      if (deny) throw Object.assign(new Error("PRIVATE_VAULT_ROOT"), { code: "EACCES" });
      return { path: "attachment.bin", mimeType: "application/octet-stream", sizeBytes: 4, kind: "link", reason: "requested" };
    }, async () => ({ uri: "http://example.invalid/download", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const denied = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "bytes" } });
    assert.equal(readToolError(denied).code, "vault_read_binary.permission_denied");
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_VAULT_ROOT/u);
    deny = false;
    const invalidLink = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "link" } });
    assert.equal(readToolError(invalidLink).code, "vault_read_binary.invalid_link");
    assert.equal((await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", includeVersion: "true" } })).isError, true);
    assert.deepEqual(remembered, []);
  });

  test("unmanaged " + profile + " reference and binary registrations retain their versioned contract", async t => {
    const f = await fixture(t, textOnly);
    assert.deepEqual(metadata(await f.client.callTool({ name: "reference_query", arguments: query }), textOnly), references);
    const result = await f.client.callTool({ name: "vault_read_binary", arguments: { path: "attachment.bin", as: "bytes" } });
    assert.equal(metadata(result, textOnly)["version"], version);
    assert.equal(metadata(result, textOnly)["versionGuard"], versionGuard);
    for (const [name, args] of [["reference_query", query], ["vault_read_binary", { path: "attachment.bin" }]] as const) {
      assert.equal((await f.client.callTool({ name, arguments: { ...args, includeVersion: true } })).isError, true);
    }
  });
}
