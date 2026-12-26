import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { VaultPathSandbox } from "../../src/core/path/vault-path.js";
import { DIRECTORY_MOVE_LINK_LIMITS, directoryMoveImpact } from "../../src/core/reference/directory-move-impact.js";
import { binaryFixture } from "../helpers/binary-fixture.js";

async function fixture(t: TestContext, files: Record<string, string | Buffer>, protectedPaths: string[] = []) {
  const f = await binaryFixture(t);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(f.vault, name)), { recursive: true });
    await writeFile(path.join(f.vault, name), content);
  }
  const sandbox = await VaultPathSandbox.create(f.vault, { protectedPaths });
  return { ...f, sandbox,
    impact: (source = "tree", target = "moved") => directoryMoveImpact(sandbox, sandbox.parse(source), sandbox.parse(target)),
  };
}

test("directory rename reports incoming and internal explicit paths, while relative links and unique short names retain their files", async t => {
  const note = "# Top\n[[room/记忆/Two#H|named]]\n[two](Two.md#H)\n[[./Two#H]]\n[[#Top]]\n![](asset.png)\n";
  const outside = "[[room/记忆/One|display]]\n![[room/记忆/asset.png]]\n[text](room/%E8%AE%B0%E5%BF%86/Two.md#H)\n[[One#Top]]\n";
  const f = await fixture(t, {
    "room/记忆/One.md": note,
    "room/记忆/Two.md": "# H\n",
    "room/记忆/asset.png": Buffer.from([0xff, 0x00]),
    "outside.md": outside,
  });
  const report = await f.impact("room/记忆", "room/memory");
  assert.equal(report.coverage.complete, true);
  assert.equal(report.coverage.atomicSnapshot, false);
  assert.equal(report.coverage.sourcesScanned, 3);
  assert.equal(report.coverage.inventoriedFiles, 4);
  assert.equal(report.coverage.bytesRead, Buffer.byteLength(note + "# H\n" + outside));
  assert.deepEqual(report.counts, { preserved: 5, broken: 4, retargeted: 0, uncertain: 0 });
  assert.deepEqual(report.samples.map(sample => [sample.path, sample.line, sample.effect]), [
    ["outside.md", 1, "broken"], ["outside.md", 2, "broken"], ["outside.md", 3, "broken"],
    ["room/记忆/One.md", 2, "broken"],
  ]);
  assert.equal(report.samples[1]!.embed, true);
  assert.equal(report.samples[2]!.syntax, "markdown");
  assert.equal(report.linksRewritten, false);
  assert.equal(await readFile(path.join(f.vault, "room/记忆/One.md"), "utf8"), note);
  assert.equal(await readFile(path.join(f.vault, "outside.md"), "utf8"), outside);
});

test("moving across parent depths detects outbound links that break or point at another file and treats newly resolving links as uncertain", async t => {
  const f = await fixture(t, {
    "a/old/Source.md": "# H\n[public](/Public.md)\n[break](../Keep.md)\n[other](../../Dup.md)\n[new](../Incoming.md)\n[inside](Other.md)\n[[Source#H]]\n",
    "a/old/Other.md": "inside",
    "a/Keep.md": "old relative target",
    "Dup.md": "old relative target",
    "Public.md": "public",
    "elsewhere/Dup.md": "new relative target",
    "elsewhere/new/Incoming.md": "newly reachable",
  });
  const report = await f.impact("a/old", "elsewhere/new/memory");
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(report.counts, { preserved: 3, broken: 1, retargeted: 1, uncertain: 1 });
  assert.deepEqual(report.samples.map(sample => [sample.line, sample.effect]), [
    [3, "broken"], [4, "retargeted"], [5, "uncertain"],
  ]);
});

test("ambiguous and unresolved references stay uncertain, and protected, hidden and symbolic-link sources stay outside the inventory", async t => {
  const f = await fixture(t, {
    "tree/Dup.md": "one",
    "tree/Doc.md": "doc",
    "else/Dup.md": "two",
    "other/Other.md": "three",
    "another/Other.md": "four",
    "refs.md": "[[Dup]]\n[[tree/Missing]]\n[[moved/Doc]]\n[[bad\\path]]\n[[Other]]\n[bad](%ZZ.md)\n",
    "secret/refs.md": "private source [[tree/Doc]]",
    ".hidden/refs.md": "hidden source [[tree/Doc]]",
  }, ["secret"]);
  await symlink(path.join(f.vault, "secret"), path.join(f.vault, "linked"), "junction");
  const report = await f.impact();
  assert.equal(report.coverage.complete, true);
  assert.equal(report.coverage.sourcesScanned, 6);
  assert.equal(report.coverage.inventoriedFiles, 6);
  assert.deepEqual(report.counts, { preserved: 0, broken: 0, retargeted: 0, uncertain: 5 });
  assert.deepEqual(report.samples.map(sample => sample.line), [1, 2, 3, 4, 6]);
  const encoded = JSON.stringify(report);
  assert.ok(!encoded.includes("private source"));
  assert.ok(!encoded.includes("secret/refs"));
  assert.ok(!encoded.includes(".hidden/refs"));
  assert.ok(!encoded.includes("linked/refs"));
});

test("opaque syntax and external URLs are excluded, while visible relative wikilinks to attachments participate", async t => {
  const f = await fixture(t, {
    "tree/Doc.md": "---\nreference: '[[tree/Other]]'\n---\n`[[tree/Other]]`\n%% [[tree/Other]] %%\n$[[tree/Other]]$\n<!-- [[tree/Other]] -->\n[web](https://example.test)\n[[https://example.test]]\n![[./asset.png]]\n",
    "tree/Other.md": "other",
    "tree/asset.png": Buffer.from([0xff]),
  });
  const report = await f.impact();
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(report.counts, { preserved: 1, broken: 0, retargeted: 0, uncertain: 0 });
  assert.ok(report.coverage.excluded.includes("heading_and_block_validation"));
});

test("oversized and invalid UTF-8 sources produce incomplete coverage while later visible sources are still checked", async t => {
  const f = await fixture(t, {
    "a-large.md": "x".repeat(DIRECTORY_MOVE_LINK_LIMITS.maxFileBytes + 1),
    "b-invalid.md": Buffer.from([0xff]),
    "tree/Doc.md": "doc",
    "z.md": "[[tree/Doc]]",
  });
  const report = await f.impact();
  assert.equal(report.coverage.complete, false);
  assert.deepEqual(report.coverage.incompleteReasons, ["source_invalid_utf8", "source_too_large"]);
  assert.equal(report.coverage.sourcesScanned, 2);
  assert.equal(report.coverage.inventoriedFiles, 4);
  assert.equal(report.coverage.bytesRead, Buffer.byteLength("doc[[tree/Doc]]"));
  assert.deepEqual(report.counts, { preserved: 0, broken: 1, retargeted: 0, uncertain: 0 });
});

test("examples have bounded count and bytes and expose only source coordinates and classification", async t => {
  const lines = Array.from({ length: 45 }, () => "[[tree/Doc|private display label]]").join("\n");
  const f = await fixture(t, { "tree/Doc.md": "content", "refs.md": lines });
  const report = await f.impact();
  assert.equal(report.coverage.complete, true);
  assert.equal(report.counts.broken, 45);
  assert.equal(report.samples.length, DIRECTORY_MOVE_LINK_LIMITS.maxSamples);
  assert.equal(report.samplesTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(report.samples), "utf8") <= DIRECTORY_MOVE_LINK_LIMITS.maxSampleBytes);
  assert.deepEqual(Object.keys(report.samples[0]!).sort(), ["effect", "embed", "line", "path", "syntax"]);
  assert.ok(!JSON.stringify(report).includes("private display label"));
  assert.ok(!JSON.stringify(report).includes("tree/Doc"));
});
