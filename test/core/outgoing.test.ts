import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { queryOutgoingReferences, type OutgoingQueryInput } from "../../src/core/reference/outgoing.js";
import { REFERENCE_LIMITS, ReferenceQueryError } from "../../src/core/reference/types.js";
import { computeContentVersion, getVersionGuard, readVaultDocument, VaultDocumentTooLargeError, VaultPathError } from "../../src/core/index.js";
import { binaryFixture } from "../helpers/binary-fixture.js";

async function fixture(t: TestContext, source: string) {
  const f = await binaryFixture(t);
  await writeFile(path.join(f.vault, "source.md"), source);
  const read = (p: string, options?: { maxBytes?: number }) => readVaultDocument(f.sandbox, p, options);
  const query = (options: Partial<OutgoingQueryInput> = {}) => queryOutgoingReferences(f.sandbox, read,
    { direction: "outgoing", source: { path: "source.md" }, ...options });
  return { ...f, read, query };
}

const code = (wanted: string, reason?: string) => (error: unknown) =>
  error instanceof ReferenceQueryError && error.code === wanted && (reason === undefined || error.reason === reason);

test("outgoing reads one explicit source and retains exact internal mentions without reading destinations", async t => {
  const source = "\uFEFF---\r\nlink: '[[hidden]]'\r\n---\r\n# Source\r\n" +
    "😀 [[missing#Heading|label]] [[missing#Heading|again]] ![[asset.pdf]] [relative](../note%20name.md#H) [[#Local]] [[./absent]]\r\n" +
    "[[bad [nested](inner.md)]]\r\n[[unclosed\r\n" +
    "[web](https://example.invalid) [scheme](obsidian://open?vault=x) [network](//example.invalid/x) " +
    "[mail](mailto:test@example.invalid) [encoded](https%3A%2F%2Fexample.invalid) <https://example.invalid>\r\n" +
    "`[[code]]` %%[[comment]]%% $[[math]]$ <!-- [[html]] -->\r\n";
  const f = await fixture(t, source);
  await writeFile(path.join(f.vault, "neighbor.md"), "---\nunclosed");
  await writeFile(path.join(f.vault, "asset.pdf"), Buffer.from([0xff, 0, 0xfe]));
  const reads: string[] = [];
  const result = await queryOutgoingReferences(f.sandbox, async (p, options) => {
    reads.push(p);
    assert.equal(options?.maxBytes, Buffer.byteLength(source));
    return f.read(p, options);
  }, { direction: "outgoing", source: { path: "source.md" }, maxFileBytes: Buffer.byteLength(source) });
  assert.deepEqual(reads, ["source.md"]);
  assert.deepEqual(result.source, { path: "source.md", version: computeContentVersion(source),
    versionGuard: getVersionGuard(computeContentVersion(source)) });
  assert.deepEqual(Object.keys(result).sort(), ["direction", "links", "source"]);
  assert.equal(result.direction, "outgoing");
  assert.deepEqual(result.links.map(link => link.href), ["missing#Heading", "missing#Heading", "asset.pdf",
    "../note%20name.md#H", "#Local", "./absent", "bad [nested](inner.md)", "unclosed"]);
  assert.equal(result.links[0]!.line, 5);
  assert.equal(result.links[0]!.column, 4);
  assert.equal(result.links[2]!.embed, true);
  assert.equal(result.links[3]!.syntax, "markdown");
  assert.deepEqual(result.links.slice(-2).map(link => link.unsupported), ["nested_wikilink_syntax", "unclosed_wikilink"]);
  for (const link of result.links) assert.equal(source.slice(link.start, link.end), link.raw);
  assert.ok(result.links.every(link => !("status" in link) && !("destination" in link)));
});

test("outgoing budgets include the envelope, fail without truncation and release the parser after failure", async t => {
  const source = "[[one]] [[two]]", f = await fixture(t, source);
  const accepted = await f.query({ maxFileBytes: Buffer.byteLength(source), maxResults: 2 });
  const outputBytes = Buffer.byteLength(JSON.stringify(accepted));
  assert.equal((await f.query({ maxOutputBytes: outputBytes })).links.length, 2);
  await assert.rejects(f.query({ maxFileBytes: Buffer.byteLength(source) - 1 }), VaultDocumentTooLargeError);
  await assert.rejects(f.query({ maxResults: 1 }), code("budget_exceeded", "maxResults"));
  await assert.rejects(f.query({ maxOutputBytes: outputBytes - 1 }), code("budget_exceeded", "maxOutputBytes"));
  for (const name of ["maxFileBytes", "maxResults", "maxOutputBytes"] as const) {
    for (const value of [0, -1, NaN, Infinity, REFERENCE_LIMITS[name].max + 1]) {
      await assert.rejects(f.query({ [name]: value }), code("invalid_input", name));
    }
  }
  await writeFile(path.join(f.vault, "source.md"), "[[" + "x".repeat(20_000) + "]]");
  await assert.rejects(f.query(), code("parse_limit"));
  await writeFile(path.join(f.vault, "source.md"), source);
  assert.equal((await f.query()).links.length, 2);
});

test("outgoing validates the source and preserves protected-path, symlink and reader failure boundaries", async t => {
  const f = await fixture(t, "[[local]]");
  const outside = path.join(f.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.md"), "private");
  await symlink(outside, path.join(f.vault, "linked"), "junction");
  let unsafeReads = 0;
  for (const source of ["../outside/secret.md", ".obsidian/private.md", "linked/secret.md", "D:/absolute.md"]) {
    await assert.rejects(queryOutgoingReferences(f.sandbox, async () => {
      unsafeReads++;
      throw new Error("must not read an unsafe source");
    }, { direction: "outgoing", source: { path: source } }), error => error instanceof VaultPathError);
  }
  assert.equal(unsafeReads, 0);
  for (const input of [undefined, { direction: "incoming" }, { direction: "outgoing", source: {} },
    { direction: "outgoing", source: { path: "asset.pdf" } }]) {
    await assert.rejects(queryOutgoingReferences(f.sandbox, f.read, input as OutgoingQueryInput), code("invalid_input", "source"));
  }
  await assert.rejects(queryOutgoingReferences(f.sandbox, async (p, options) => {
    const document = await f.read(p, options);
    return { ...document, path: f.sandbox.parse("different.md") };
  }, { direction: "outgoing", source: { path: "source.md" } }), code("scan_failed", "source_path_mismatch"));
  const failure = new Error("reader failure");
  await assert.rejects(queryOutgoingReferences(f.sandbox, async () => { throw failure; },
    { direction: "outgoing", source: { path: "source.md" } }), error => error === failure);
});
