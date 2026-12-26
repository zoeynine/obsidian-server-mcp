import * as assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";

import {
  InvalidVaultDocumentEncodingError,
  InvalidVaultSearchQueryError,
  InvalidVaultSearchQueryOptionError,
  MAX_SEARCH_QUERY_REPORT_DETAILS,
  VaultDocumentTooLargeError,
  VaultSemanticError,
  VaultSearchQueryBudgetExceededError,
  VaultSearchQuerySourceUnavailableError,
  VaultSearchQueryTraversalChangedError,
  VaultPathError,
  VaultPathSandbox,
  computeContentVersion,
  readVaultDocument,
  searchVaultQuery,
  type SearchVaultQueryOptions,
  type SearchVaultQueryReport,
} from "../../src/core/index.js";
import type { VaultMarkdownDocumentReader } from "../../src/core/traversal/scan-vault-markdown.js";
import { getVersionGuard } from "../../src/core/version/content-version.js";
import { MAX_SEARCH_QUERY_OUTPUT_BYTES } from "../../src/core/search/query-limits.js";
import { QueryEvaluator } from "../../src/core/search/json-logic-query.js";

test("search_query scopes the files read and retains exact versions and whole-Vault defaults", async (t) => {
  const fixture = await createFixture(t);
  await mkdir(path.join(fixture.vault, "projects", "nested"), { recursive: true });
  await mkdir(path.join(fixture.vault, "other"));
  const files = new Map([
    ["root.md", Buffer.from("root\n")],
    ["projects/direct.md", Buffer.from("\ufeffdirect\r\n")],
    ["projects/nested/deep.md", Buffer.from("deep\n")],
    ["other/note.md", Buffer.from("other\n")],
  ]);
  for (const [name, bytes] of files) {
    await writeFile(path.join(fixture.vault, name), bytes);
  }
  const allPaths = [...files.keys()].sort();
  const cases: { options: SearchVaultQueryOptions; paths: string[] }[] = [
    { options: {}, paths: allPaths },
    { options: { scope: { directory: "", recursive: true } }, paths: allPaths },
    { options: { scope: { directory: "", recursive: false } }, paths: ["root.md"] },
    { options: { scope: { directory: "projects", recursive: true } },
      paths: ["projects/direct.md", "projects/nested/deep.md"] },
    { options: { scope: { directory: "projects", recursive: false } },
      paths: ["projects/direct.md"] },
  ];

  for (const { options, paths } of cases) {
    const reads: string[] = [];
    const reader: VaultMarkdownDocumentReader = (inputPath, readOptions) => {
      reads.push(inputPath);
      return readVaultDocument(fixture.sandbox, inputPath, readOptions);
    };
    const results = await searchVaultQuery(fixture.sandbox, reader, { var: "path" }, options);
    assert.deepEqual(reads, paths, JSON.stringify(options));
    assert.deepEqual(results, paths.map(filename => ({
      filename, result: filename, version: computeContentVersion(files.get(filename)!),
      versionGuard: getVersionGuard(computeContentVersion(files.get(filename)!)),
    })));
  }
});

test("literal content search clips around the first hit per line without splitting Unicode or rereading", async (t) => {
  const fixture = await createFixture(t);
  const left = "甲".repeat(58), right = "乙".repeat(58);
  const lines = [
    "命中" + "开".repeat(150),
    "前".repeat(100) + "🌱" + left + "命中" + right + "🌱" + "后".repeat(100),
    "末".repeat(150) + "命中",
  ];
  const source = "\uFEFF" + lines[0] + "\r\n\n" + lines[1] + "\r" + lines[2];
  await writeFile(path.join(fixture.vault, "one.md"), source);
  let reads = 0;
  const results = await searchVaultQuery(fixture.sandbox, (file, options) => {
    reads++;
    return readVaultDocument(fixture.sandbox, file, options);
  }, { in: ["命中", { var: ["content", ""] }] }, { maxResults: 1 });
  assert.equal(reads, 1);
  const version = computeContentVersion(source);
  assert.deepEqual(results, [{
    filename: "one.md", result: true, version, versionGuard: getVersionGuard(version),
    matches: [
      { line: 1, text: "命中" + "开".repeat(118), truncated: true },
      { line: 3, text: left + "命中" + right, truncated: true },
      { line: 4, text: "末".repeat(118) + "命中", truncated: true },
    ],
  }]);
  const longNeedle = "末".repeat(130);
  const [row] = await runQuery(fixture, { in: [longNeedle, { var: "content" }] });
  assert.deepEqual(row?.matches, [{ line: 4, text: "末".repeat(120), truncated: true }]);
});

test("search_query never infers body lines from a truthy value or an ambiguous expression", async (t) => {
  const fixture = await createFixture(t);
  const source = "---\nkey: same\n...\nsame here\nagain";
  await writeFile(path.join(fixture.vault, "same.md"), source);
  const content = { var: "content" }, direct = { in: ["same", content] };
  const literal = { ...direct, extra: true };
  const version = computeContentVersion(source);
  for (const [query, result] of [
    [{ in: ["same", { var: "path" }] }, true],
    [{ in: ["same", { var: "frontmatter.key" }] }, true],
    [{ in: ["here\nagain", content] }, true],
    [{ in: [" ", content] }, true],
    [{ in: ["", content] }, true],
    [{ in: [{ cat: ["sa", "me"] }, content] }, true],
    [{ in: ["same", { cat: [content] }] }, true],
    [{ regexp: ["same", content] }, true],
    [{ "!": { in: ["absent", content] } }, true],
    [{ or: [true, direct] }, true],
    [{ and: [direct, { var: "path" }] }, "same.md"],
    [literal, literal],
  ] as const) {
    assert.deepEqual(await runQuery(fixture, query), [
      { filename: "same.md", result, version, versionGuard: getVersionGuard(version) },
    ], JSON.stringify(query));
  }
  assert.deepEqual(await runQuery(fixture, { in: ["SAME", content] }), []);
});

test("the worker charges UTF-8 JSON bytes for excerpts, escapes and both clipping flags", async (t) => {
  const evaluator = new QueryEvaluator({ in: ["x", { var: "content" }] });
  t.after(() => evaluator.close());
  const line = 'x中文🌱\t"\\n\\u4e2d' + "\u0001".repeat(120);
  const content = [line, "x", "xx", "x"].join("\r\n");
  const { bytes, preview } = await evaluator.evaluate({
    content, path: "test.md", frontmatter: {}, tags: [],
    stat: { size: Buffer.byteLength(content), ctime: 0, mtime: 0 },
  });
  const expected = { matches: [
    { line: 1, text: line.slice(0, 120), truncated: true },
    { line: 2, text: "x" }, { line: 3, text: "xx" },
  ], moreLines: true };
  assert.deepEqual(preview, expected);
  assert.equal(bytes, Buffer.byteLength(JSON.stringify({ result: true, ...expected })) - Buffer.byteLength('{"result":}'));
});

test("only automatic excerpts for configured paths disappear on recursive root scans", async (t) => {
  const fixture = await createFixture(t);
  const hidden = ["Room/Memory/archive/a.md", "Room/日记/b.md", "Room/snapshot.md", "journal.md"];
  const visible = ["Room/MemoryWork/c.md", "Room/snapshot.md.old.md", "Other/Memory/d.md"];
  const body = "needle private\nneedle\nneedle\nneedle";
  for (const file of [...hidden, ...visible]) {
    const target = path.join(fixture.vault, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const config = { wholeVaultPreviewExclusions: ["Room/memory", "Room/日记", "room/SNAPSHOT.md", "journal.md"] };
  const query = { in: ["needle", { var: "content" }] };
  const version = computeContentVersion(body);
  const rows = await runQuery(fixture, query, config);
  assert.deepEqual(rows.map(row => row.filename), [...hidden, ...visible].sort());
  for (const row of rows) {
    if (hidden.includes(row.filename)) {
      assert.deepEqual(row, { filename: row.filename, result: true, version, versionGuard: getVersionGuard(version) });
    } else {
      assert.equal(row.matches?.[0]?.text, "needle private");
      assert.equal(row.moreLines, true);
    }
  }
  // An explicit nonrecursive root scan only sees the single file at root.
  for (const directory of ["", "Room/日记"]) {
    const selected = await runQuery(fixture, query, { ...config, scope: { directory, recursive: false } });
    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.matches?.[0]?.text, "needle private");
  }
  const values = await runQuery(fixture, { var: "content" }, config);
  assert.ok(values.length === rows.length && values.every(row => row.result === body));
  await assertBudget(runQuery(fixture, query, { ...config, maxResults: 1 }), "maxResults", 1, 2n);
});

test("withheld lines never enter the worker response or its output budget", async t => {
  const evaluator = new QueryEvaluator({ in: ["needle", { var: "content" }] });
  t.after(() => evaluator.close());
  const content = "needle secret\n".repeat(4);
  const note = { content, path: "Room/diary/a.md", frontmatter: {}, tags: [],
    stat: { size: Buffer.byteLength(content), ctime: 0, mtime: 0 } };
  const hidden = await evaluator.evaluate(note, false);
  assert.equal(hidden.result, true);
  assert.equal(hidden.bytes, Buffer.byteLength("true"));
  assert.equal(hidden.preview, undefined);
  assert.equal((await evaluator.evaluate(note)).preview?.moreLines, true);
});

test("search_query includes each version guard and the optional search report in its aggregate output budget", async (t) => {
  const fixture = await createFixture(t);
  const names = ["A.md", "B.md", "C.md", "D.md"];
  const guardBytes = Buffer.byteLength(',"versionGuard":"0123456789abcdef"', "utf8");
  const entryOverhead = 2 + Buffer.byteLength(names[0]!, "utf8") + 128 + guardBytes;
  const content = "x".repeat(MAX_SEARCH_QUERY_OUTPUT_BYTES / names.length - entryOverhead);
  for (const name of names) await writeFile(path.join(fixture.vault, name), content);
  assert.equal((await runQuery(fixture, { var: "content" })).length, names.length);
  await writeFile(path.join(fixture.vault, names.at(-1)!), content + "x");
  await assert.rejects(runQuery(fixture, { var: "content" }), (error: unknown) =>
    error instanceof VaultSearchQueryBudgetExceededError &&
    error.budget === "maxOutputBytes" && error.observedAtLeast === BigInt(MAX_SEARCH_QUERY_OUTPUT_BYTES + 1));

  // The invalid note comes after all matches. Charge its UTF-8 report field once.
  const filename = "格式问题 🌱.MD";
  await writeFile(path.join(fixture.vault, filename), "---\n");
  const expected = { complete: false, evaluated: names.length, skipped: 1,
    details: [{ filename, reason: "invalid_frontmatter" }], detailsTruncated: false };
  const reportBytes = Buffer.byteLength(',"report":' + JSON.stringify(expected));
  const reports: SearchVaultQueryReport[] = [];
  const options = { onInvalidDocumentsReport: (report: SearchVaultQueryReport) => reports.push(report) };
  const last = path.join(fixture.vault, names.at(-1)!);
  await writeFile(last, content.slice(reportBytes));
  assert.equal((await runQuery(fixture, { var: "content" }, options)).length, names.length);
  assert.deepEqual(reports, [expected]);
  await writeFile(last, content.slice(reportBytes - 1));
  await assertBudget(runQuery(fixture, { var: "content" }, options), "maxOutputBytes",
    MAX_SEARCH_QUERY_OUTPUT_BYTES, BigInt(MAX_SEARCH_QUERY_OUTPUT_BYTES + 1));
  assert.equal(reports.length, 1);
});

test("report mode caps diagnostics, keeps scanning and respects whole-Vault preview exclusions", async t => {
  const fixture = await createFixture(t);
  const directory = path.join(fixture.vault, "Journal");
  await mkdir(directory);
  const details = Array.from({ length: MAX_SEARCH_QUERY_REPORT_DETAILS }, (_, index) => ({
    filename: String(index).padStart(2, "0") + ".md", reason: "invalid_frontmatter",
  }));
  for (const { filename } of details) await writeFile(path.join(directory, filename), "---\nneedle");
  await writeFile(path.join(directory, "valid.md"), "needle secret\nneedle\nneedle\nneedle");
  const reports: SearchVaultQueryReport[] = [];
  const options: SearchVaultQueryOptions = {
    maxResults: 1, wholeVaultPreviewExclusions: ["Journal"],
    onInvalidDocumentsReport: report => reports.push(report),
  };
  const query = { in: ["needle", { var: "content" }] };
  for (const extra of [0, 1]) {
    if (extra) await writeFile(path.join(directory, "extra.md"), "---\na: &x 1\n---\nneedle");
    const rows = await runQuery(fixture, query, options);
    assert.deepEqual(rows.map(row => row.filename), ["Journal/valid.md"]);
    assert.equal(rows[0]?.result, true);
    assert.equal(rows[0]?.matches, undefined);
    assert.equal(rows[0]?.moreLines, undefined);
    assert.deepEqual(reports[extra], { complete: false, evaluated: 1, skipped: details.length + extra,
      details, detailsTruncated: extra === 1 });
  }
});

test("report mode charges skipped notes to scan limits and withholds the report on any failure", async t => {
  const fixture = await createFixture(t);
  const bad = "---\n";
  await writeFile(path.join(fixture.vault, "A.md"), bad);
  await writeFile(path.join(fixture.vault, "B.md"), "b");
  await writeFile(path.join(fixture.vault, "C.md"), "c");
  const reports: SearchVaultQueryReport[] = [];
  const options: SearchVaultQueryOptions = { onInvalidDocumentsReport: report => reports.push(report) };
  const query = { var: "path" };
  const scan = (limits: SearchVaultQueryOptions) => runQuery(fixture, query, { ...options, ...limits });
  await assertBudget(scan({ maxFiles: 2 }), "maxFiles", 2, 3n);
  await assertBudget(scan({ maxEntries: 2 }), "maxEntries", 2, 3n);
  await assertBudget(scan({ maxTotalBytes: bad.length + 1 }), "maxTotalBytes", bad.length + 1, BigInt(bad.length + 2));
  await assertBudget(scan({ maxResults: 1 }), "maxResults", 1, 2n);
  await assert.rejects(scan({ maxFileBytes: 3 }), VaultDocumentTooLargeError);
  await assert.rejects(scan({ scope: { directory: "missing", recursive: true } }), VaultSearchQueryTraversalChangedError);
  await assert.rejects(runQuery(fixture, { regexp: ["[", { var: "content" }] }, options),
    error => error instanceof InvalidVaultSearchQueryError && error.reason === "evaluation_failed");
  await writeFile(path.join(fixture.vault, "C.md"), Buffer.from([0xff]));
  await assert.rejects(scan({}), InvalidVaultDocumentEncodingError);
  await writeFile(path.join(fixture.vault, "C.md"), "---\nvalue: .inf\n---\n");
  await assert.rejects(scan({}), error => error instanceof VaultSemanticError && error.code === "invalid_json");
  assert.deepEqual(reports, []);
});

test("search_query scope prunes traversal and read budgets while path predicates do not", async (t) => {
  const fixture = await createFixture(t);
  await mkdir(path.join(fixture.vault, "projects", "nested"), { recursive: true });
  await writeFile(path.join(fixture.vault, "projects", "direct.md"), "a");
  await writeFile(path.join(fixture.vault, "projects", "nested", "deep.md"), "b");
  await writeFile(path.join(fixture.vault, "invalid.md"), Buffer.from([0xc3, 0x28]));
  const query = { glob: ["projects/*", { var: "path" }] };
  const scope = { directory: "projects", recursive: true };

  assert.equal((await runQuery(fixture, query, {
    scope, maxEntries: 3, maxFiles: 2, maxTotalBytes: 2,
  })).length, 2);
  assert.equal((await runQuery(fixture, query, {
    scope: { ...scope, recursive: false }, maxEntries: 2, maxFiles: 1, maxTotalBytes: 1,
  })).length, 1);
  await assertBudget(runQuery(fixture, query, { scope, maxEntries: 2 }), "maxEntries", 2, 3n);
  await assertBudget(runQuery(fixture, query, { scope, maxFiles: 1 }), "maxFiles", 1, 2n);
  await assertBudget(runQuery(fixture, query, { scope, maxTotalBytes: 1 }), "maxTotalBytes", 1, 2n);
  await assert.rejects(runQuery(fixture, query), (error: unknown) =>
    error instanceof InvalidVaultDocumentEncodingError && error.inputPath === "invalid.md");
});

test("search_query scope preserves unsafe and unavailable directory failures", async (t) => {
  const fixture = await createFixture(t);
  const outside = path.join(fixture.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(fixture.vault, "note.md"), "note");
  await symlink(outside, path.join(fixture.vault, "linked"),
    process.platform === "win32" ? "junction" : "dir");
  const query = { var: "path" };
  for (const [directory, code] of [
    ["../outside", "parent_traversal"],
    ["/absolute", "absolute_path"],
    ["C:/absolute", "absolute_path"],
    [".obsidian", "protected_path"],
    ["linked", "symlink_traversal"],
  ] as const) {
    await assert.rejects(runQuery(fixture, query, { scope: { directory, recursive: true } }),
      (error: unknown) => error instanceof VaultPathError && error.code === code);
  }
  for (const directory of ["missing", "note.md"]) {
    await assert.rejects(runQuery(fixture, query, { scope: { directory, recursive: false } }),
      (error: unknown) => error instanceof VaultSearchQueryTraversalChangedError &&
        error.path === directory);
  }
});

test("search_query shares scanner bounds and fails complete-or-error at N+1", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(path.join(fixture.vault, "A.md"), "a");
  await writeFile(path.join(fixture.vault, "B.md"), "b");
  const query = { "!=": [{ var: "path" }, "never"] };

  assert.equal((await runQuery(fixture, query, { maxResults: 2 })).length, 2);
  await assertBudget(runQuery(fixture, query, { maxResults: 1 }), "maxResults", 1, 2n);
  await assertBudget(runQuery(fixture, query, { maxFiles: 1 }), "maxFiles", 1, 2n);
  await assertBudget(runQuery(fixture, query, { maxEntries: 1 }), "maxEntries", 1, 2n);
  await assertBudget(
    runQuery(fixture, query, { maxTotalBytes: 1 }),
    "maxTotalBytes",
    1,
    2n,
  );
  await assert.rejects(
    runQuery(fixture, query, { maxFileBytes: 0 }),
    (error: unknown) =>
      error instanceof VaultDocumentTooLargeError &&
      error.inputPath === "A.md" &&
      error.maxBytes === 0,
  );
});

test("search_query skips non-Markdown files and symlinks but fails unsafe Markdown reads", async (t) => {
  const fixture = await createFixture(t);
  const outside = path.join(fixture.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.md"), "secret");
  await writeFile(path.join(fixture.vault, "A.md"), "a");
  await writeFile(path.join(fixture.vault, "ignored.bin"), Buffer.from([0xc3, 0x28]));
  await symlink(
    outside,
    path.join(fixture.vault, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.deepEqual(
    (await runQuery(fixture, { "!=": [{ var: "path" }, "never"] })).map(
      (entry) => entry.filename,
    ),
    ["A.md"],
  );

  await writeFile(path.join(fixture.vault, "invalid.md"), Buffer.from([0xc3, 0x28]));
  await assert.rejects(
    runQuery(fixture, { "!=": [{ var: "path" }, "never"] }),
    (error: unknown) =>
      error instanceof InvalidVaultDocumentEncodingError &&
      error.inputPath === "invalid.md",
  );
});

test("search_query maps an unexpected reader failure to a typed source error", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(path.join(fixture.vault, "note.md"), "note");
  const reader: VaultMarkdownDocumentReader = async () => {
    const error = new Error("sensitive absolute path");
    Object.assign(error, { code: "EACCES" });
    throw error;
  };

  await assert.rejects(
    searchVaultQuery(fixture.sandbox, reader, { "==": [{ var: "path" }, "note.md"] }),
    (error: unknown) =>
      error instanceof VaultSearchQuerySourceUnavailableError &&
      error.path === "note.md" &&
      error.osCode === "EACCES",
  );
});

async function assertBudget(
  promise: Promise<unknown>,
  budget: "maxEntries" | "maxFiles" | "maxResults" | "maxTotalBytes" | "maxOutputBytes",
  limit: number,
  observedAtLeast: bigint,
): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) =>
      error instanceof VaultSearchQueryBudgetExceededError &&
      error.budget === budget &&
      error.limit === limit &&
      error.observedAtLeast === observedAtLeast,
  );
}

async function runQuery(
  fixture: QueryFixture,
  query: unknown,
  options?: SearchVaultQueryOptions,
) {
  return searchVaultQuery(
    fixture.sandbox,
    (inputPath, readOptions) =>
      readVaultDocument(fixture.sandbox, inputPath, readOptions),
    query,
    options,
  );
}

interface QueryFixture {
  readonly root: string;
  readonly sandbox: VaultPathSandbox;
  readonly vault: string;
}

async function createFixture(t: TestContext): Promise<QueryFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "obsidian-server-mcp-query-"));
  const vault = path.join(root, "vault");
  await mkdir(vault);

  t.after(async () => {
    await rm(root, { force: true, recursive: true });
  });

  return {
    root,
    sandbox: await VaultPathSandbox.create(vault),
    vault,
  };
}
