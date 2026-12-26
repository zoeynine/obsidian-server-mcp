import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import {
  VaultPathSandbox, VaultSemanticError, computeContentVersion, getVersionGuard,
  readVaultDocument, readVaultNote, searchVaultQuery,
  type ReadVaultNoteOptions, type VaultDocumentReader,
} from "../../src/core/index.js";

async function fixture(t: TestContext, source = "") {
  const vault = await mkdtemp(path.join(tmpdir(), "obsidian-line-read-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const file = path.join(vault, "note.md");
  await writeFile(file, source, "utf8");
  const sandbox = await VaultPathSandbox.create(vault);
  const reader: VaultDocumentReader = (input, options) => readVaultDocument(sandbox, input, options);
  return { file, sandbox, reader };
}

const invalidRange = (error: unknown) => error instanceof VaultSemanticError && error.code === "invalid_line_range";

test("line reads preserve BOM and mixed source newlines without parsing YAML, within the whole-file byte limit", async t => {
  const source = "\uFEFF---\r\nstatus: [broken\r\n---\n\r中文🙂  \r\n最后\t\\n\n";
  const { reader } = await fixture(t, source);
  await assert.rejects(readVaultNote(reader, "note.md"),
    (error: unknown) => error instanceof VaultSemanticError && error.code === "invalid_frontmatter");
  const cases = [
    { options: { startLine: 1 }, expected: "\uFEFF---" },
    { options: { startLine: 2, endLine: 5 }, expected: "status: [broken\r\n---\n\r中文🙂  " },
    { options: { startLine: 4 }, expected: "" },
    { options: { startLine: 6 }, expected: "最后\t\\n" },
    { options: { startLine: 1, endLine: 6 }, expected: source.slice(0, -1) },
  ];
  const version = computeContentVersion(source);
  for (const { options, expected } of cases) {
    assert.deepEqual(await readVaultNote(reader, "note.md", { ...options, maxBytes: Buffer.byteLength(source) }),
      { path: "note.md", version, versionGuard: getVersionGuard(version), result: expected });
  }
  await assert.rejects(readVaultNote(reader, "note.md", { startLine: 6, maxBytes: Buffer.byteLength(source) - 1 }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "too_large");
});

test("line boundaries include real empty lines, exclude phantom terminal lines and never clip invalid ranges", async t => {
  const { file, reader } = await fixture(t);
  const cases = [
    { source: "", lines: [] },
    { source: "\n", lines: [""] },
    { source: "\r\n", lines: [""] },
    { source: "\r", lines: [""] },
    { source: "\n\n", lines: ["", ""] },
    { source: "A\r\n\rB\n", lines: ["A", "", "B"] },
    { source: "\uFEFF", lines: ["\uFEFF"] },
    { source: "tail", lines: ["tail"] },
  ];
  for (const { source, lines } of cases) {
    await writeFile(file, source, "utf8");
    for (let index = 0; index < lines.length; index++) {
      const result = await readVaultNote(reader, "note.md", { startLine: index + 1 });
      assert.ok("result" in result);
      assert.equal(result.result, lines[index], JSON.stringify({ source, line: index + 1 }));
    }
    await assert.rejects(readVaultNote(reader, "note.md", { startLine: lines.length + 1 }), (error: unknown) =>
      invalidRange(error) && error instanceof VaultSemanticError && error.details?.["lineCount"] === lines.length);
    await assert.rejects(readVaultNote(reader, "note.md", { startLine: 1, endLine: lines.length + 1 }), invalidRange);
  }
});

test("invalid line arguments and semantic-target combinations fail before reading a source", async () => {
  let reads = 0;
  const reader: VaultDocumentReader = async () => { reads++; throw new Error("Unexpected read"); };
  const invalid: unknown[] = [
    { endLine: 1 }, { startLine: 2, endLine: 1 },
    { startLine: 1, targetType: "heading", target: ["Root"] },
    { startLine: 1, target: "Root" }, { startLine: 1, scope: "content" },
  ];
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
    invalid.push({ startLine: value }, { startLine: 1, endLine: value });
  }
  for (const options of invalid) {
    await assert.rejects(readVaultNote(reader, "note.md", options as ReadVaultNoteOptions), invalidRange);
  }
  assert.equal(reads, 0);
});

test("search match line numbers retrieve the complete original source line, including clipped long lines", async t => {
  const longLine = "before ".repeat(30) + "needle 中文🌱" + " after".repeat(30);
  const source = "\uFEFF---\r\nkey: needle\r\n---\n\n# Root\r" + longLine + "\r\n\nneedle last\n";
  const { sandbox, reader } = await fixture(t, source);
  const [row] = await searchVaultQuery(sandbox, reader, { in: ["needle", { var: "content" }] });
  assert.ok(row);
  assert.deepEqual(row.matches?.map(match => match.line), [6, 8]);
  assert.equal(row.matches?.[0]?.truncated, true);
  const expected = new Map([[6, longLine], [8, "needle last"]]);
  for (const match of row.matches ?? []) {
    const result = await readVaultNote(reader, "note.md", { startLine: match.line });
    assert.ok("result" in result && typeof result.result === "string");
    assert.equal(result.result, expected.get(match.line));
    assert.ok(result.result.includes(match.text));
    assert.equal(result.version, row.version);
  }
});
