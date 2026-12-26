import assert from "node:assert/strict";
import test from "node:test";
import { movedWikilink } from "../../src/core/reference/moved-wikilink.js";
import { parseReferences } from "../../src/core/reference/parse-references.js";
import { referenceAddress } from "../../src/core/reference/resolve-reference.js";
import type { ParsedReference } from "../../src/core/reference/types.js";
import { MAX_REFERENCE_LENGTH } from "../../src/core/reference/wikilink.js";

function occurrence(raw: string): ParsedReference {
  const links = parseReferences(raw).links;
  assert.equal(links.length, 1);
  return links[0]!;
}

test("moved Wikilinks preserve their addressing style, fragments, aliases, whitespace and embed marker", () => {
  const cases: readonly [string, string, string, boolean, string][] = [
    ["[[old/Note#Title|My Note]]", "refs/ref.md", "archive/New.md", false, "[[archive/New#Title|My Note]]"],
    ["[[old/Note.md#^block|display]]", "refs/ref.md", "archive/New.md", false, "[[archive/New.md#^block|display]]"],
    ["[[./Note]]", "notes/Here.md", "notes/New.md", false, "[[./New]]"],
    ["[[../Target.md#H]]", "one/two/Here.md", "docs/Target.md", false, "[[docs/Target.md#H]]"],
    ["[[../../Target]]", "docs/Here.md", "docs/New.md", false, "[[./New]]"],
    ["[[/old/Note]]", "source.md", "New.md", false, "[[./New]]"],
    ["[[old/Note]]", "refs/source.md", "New.md", true, "[[New]]"],
    ["[[Note#Heading]]", "refs/source.md", "new/New.md", true, "[[New#Heading]]"],
    ["[[Note#Heading]]", "refs/source.md", "new/New.md", false, "[[new/New#Heading]]"],
    ["[[Note#Heading]]", "source.md", "New.md", false, "[[./New#Heading]]"],
    ["![[  old/Note#Heading\\| alias  ]]", "refs/source.md", "新目录/新文.md", false, "![[  新目录/新文#Heading\\| alias  ]]"],
    ["[[  old/Note  | alias ]]", "refs/source.md", "new/Target.md", false, "[[  new/Target  | alias ]]"],
    ["[[old/Note|alias|keep]]", "refs/source.md", "new/Target.md", false, "[[new/Target|alias|keep]]"],
    ["[[old/Note]]", "refs/source.md", "new/Release.1.md", false, "[[new/Release.1.md]]"],
    ["[[old/Note]]", "refs/source.md", "new/New.MD", false, "[[new/New.MD]]"],
    ["![[./picture.png|200x100]]", "room/Here.md", "Assets/新图.webp", false, "![[Assets/新图.webp|200x100]]"],
    ["[[old/Note]]", "refs/source.md", "Folder/100% Complete.md", false, "[[Folder/100% Complete]]"],
    ["[[Note]]", "source.md", " New.md", true, "[[./ New]]"],
    ["[[old/Note]]", "source.md", " new/New.md", false, "[[./ new/New]]"],
    ["[[old/Note]]", "refs/source.md", "new/New .md", false, "[[new/New .md]]"],
    ["[[#Heading|alias]]", "docs/New.md", "docs/New.md", false, "[[#Heading|alias]]"],
    ["[[#^block]]", "refs/Here.md", "notes/Other.md", false, "[[notes/Other#^block]]"],
    ["[[../../../Root]]", "Here.md", "root/Target.md", false, "[[./root/Target]]"],
  ];
  for (const [raw, source, target, unique, expected] of cases) {
    const original = occurrence(raw);
    const saved = { ...original };
    const result = movedWikilink(original, source, target, unique);
    assert.equal(result, expected, raw);
    assert.deepEqual(original, saved);
    const reparsed = occurrence(result!);
    assert.equal(reparsed.unsupported, undefined, raw);
    assert.equal(reparsed.embed, original.embed, raw);
    const address = referenceAddress(reparsed, source);
    assert.ok(address && !("status" in address), raw);
    assert.equal(address.path, address.short ? target.slice(target.lastIndexOf("/") + 1) : target, raw);
    if (address.short) assert.equal(unique, true, raw);
    const fragment = (href: string) => href.includes("#") ? href.slice(href.indexOf("#")) : "";
    assert.equal(fragment(reparsed.href), fragment(original.href), raw);
  }
});

test("rewriting one parsed occurrence preserves the surrounding note and its exact line endings", () => {
  const original = "\uFEFF# 计划\r\n正文😀 ![[旧目录/原图.png#^id\\| 200 ]] 与 [[unrelated|原别名]]。\r\n";
  const [link] = parseReferences(original).links;
  assert.ok(link);
  const replacement = movedWikilink(link, "笔记/入口.md", "新目录/新图.png", false);
  assert.equal(replacement, "![[新目录/新图.png#^id\\| 200 ]]");
  const changed = original.slice(0, link.start) + replacement! + original.slice(link.end);
  assert.equal(changed, "\uFEFF# 计划\r\n正文😀 ![[新目录/新图.png#^id\\| 200 ]] 与 [[unrelated|原别名]]。\r\n");
  const reparsed = parseReferences(changed).links;
  assert.equal(reparsed.length, 2);
  assert.equal(reparsed[1]!.raw, "[[unrelated|原别名]]");
});

test("Markdown, unsupported syntax and inconsistent occurrence metadata are skipped", () => {
  const original = occurrence("[[old/Note|Alias]]");
  const rejected: readonly ParsedReference[] = [
    occurrence("[label](old/Note.md)"),
    occurrence("[[unclosed"),
    occurrence("[[one|[[two]]]]"),
    occurrence("[[https://example.test]]"),
    occurrence("[[//example.test/path]]"),
    occurrence("[[bad\\path]]"),
    { ...original, unsupported: "opaque_link_syntax" },
    { ...original, embed: true },
    { ...original, href: "different" },
    { ...original, raw: "[[old/Note]] ![[another]]" },
    { ...original, raw: "[[bad\npath]]" },
    { ...original, raw: "[[bad\0path]]" },
    { ...original, raw: "[[bad\uD800path]]" },
  ];
  for (const link of rejected) assert.equal(movedWikilink(link, "refs/Here.md", "new/Target.md", true), undefined, link.raw);
});

test("unsafe target names and noncanonical Vault paths are skipped", () => {
  const link = occurrence("[[old/Note]]");
  assert.equal(movedWikilink(link, "refs/Here.md", "New.md", false), undefined);
  for (const target of ["new/A#B.md", "new/A[B].md", "new/A$B.md", "new/A`B.md", "new/A%%B.md",
    "../outside.md", "/absolute.md", "new//Note.md", "new\\Note.md", "new/bad?.md", "bad\uD800.md"]) {
    assert.equal(movedWikilink(link, "refs/Here.md", target, false), undefined, target);
  }
  for (const source of ["", "/absolute.md", "../outside.md", "refs//Here.md", "refs\\Here.md"]) {
    assert.equal(movedWikilink(link, source, "new/Target.md", false), undefined, source);
  }
});

test("input and replacement lengths stay within the shared parser limit", () => {
  const link = occurrence("[[old/Note|keep]]");
  const oversizedInput = { ...link, raw: "[[old/Note|" + "x".repeat(MAX_REFERENCE_LENGTH) + "]]" };
  assert.equal(movedWikilink(oversizedInput, "refs/Here.md", "new/Target.md", false), undefined);
  const oversizedOutput = "new/" + "x".repeat(MAX_REFERENCE_LENGTH - 5) + ".md";
  assert.equal(movedWikilink(link, "refs/Here.md", oversizedOutput, false), undefined);
});
