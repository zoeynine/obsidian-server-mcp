import assert from "node:assert/strict";
import test from "node:test";
import { HELP_TOPICS } from "../../src/transport/mcp/help-content.generated.js";
import { MANAGED_HELP_TOPICS } from "../../src/transport/mcp/managed-help.js";
import { mapObsidianHelpError, readObsidianHelp, type ObsidianHelpOptions } from "../../src/transport/mcp/obsidian-help.js";

const aliases = [
  ["vault_list", "vault_list_text"], ["vault_read", "vault_read_text"],
  ["vault_get_document_map", "vault_get_document_map_text"], ["search_query", "search_query_text"],
] as const;
const unavailable = "This tool is documented but is not registered on this endpoint.";

function examples(text: string): Record<string, unknown>[] {
  return [...text.matchAll(/```json\n([^]*?)\n```/gu)].map(match => JSON.parse(match[1]!) as Record<string, unknown>);
}

test("managed help covers every canonical topic and makes advanced controls discoverable in ordinary help", () => {
  assert.deepEqual(MANAGED_HELP_TOPICS.map(entry => entry.topic).sort(), [...HELP_TOPICS.map(entry => entry.topic), "versions"].sort());
  assert.equal(new Set(MANAGED_HELP_TOPICS.map(entry => entry.topic)).size, MANAGED_HELP_TOPICS.length);
  const names = ["obsidian_help", "vault_read", "vault_append", "reference_query"];
  const index = readObsidianHelp(undefined, { managed: true, toolNames: names }).text;
  assert.match(index, /versions: Automatic edit checks and 30-day backups/u);
  assert.deepEqual(index.split("\nTools:\n")[1]!.split("\n"), [...names].sort());
  for (const topic of ["obsidian_help", "read", "write", "vault_read", "vault_write", "vault_patch", "vault_move", "vault_delete"]) {
    assert.match(readObsidianHelp(topic, { managed: true }).text, /`versions`/u, topic);
  }
});

test("managed ordinary manuals use working examples without requesting copied version inputs", () => {
  for (const entry of MANAGED_HELP_TOPICS.filter(entry => entry.topic !== "versions")) {
    const text = readObsidianHelp(entry.topic, { managed: true }).text;
    assert.match(text, /^#{2,3} /u, entry.topic);
    assert.doesNotMatch(text, /ifMatch|ifMatchGuard|versionGuard|<current version>/u, entry.topic);
    if (entry.kind === "tool") {
      const inputs = examples(text);
      assert.ok(inputs.length >= 1 && inputs.length <= 3, entry.topic);
      for (const input of inputs) {
        assert.equal(Object.hasOwn(input, "ifMatch"), false, entry.topic);
        assert.equal(Object.hasOwn(input, "ifMatchGuard"), false, entry.topic);
        assert.equal(Object.hasOwn(input, "includeVersion"), false, entry.topic);
      }
    }
  }
  assert.equal(examples(readObsidianHelp("search_query", { managed: true }).text).length, 3);
  const patch = examples(readObsidianHelp("vault_patch", { managed: true }).text);
  assert.equal(patch[0]!["operation"], "append");
  assert.equal(patch[1]!["targetType"], "frontmatter");
  assert.equal(patch[2]!["within"], 0);
});

test("managed version help describes explicit checks, continuous small edits and backup boundaries", () => {
  const text = readObsidianHelp("versions", { managed: true }).text;
  for (const expected of ["includeVersion: true", "hidden from the advertised tool schema", "`ifMatch` or `ifMatchGuard`",
    "takes priority", "never both", "30 days", ".obsidian-mcp-backups/", "permanent: true",
    "Appends and pure insertions do not save a copy", "Backup failure stops", "one latest recorded read per path"]) {
    assert.ok(text.includes(expected), expected);
  }
  assert.match(text, /can continue without rereading after each small change/u);
  assert.match(text, /A successful change clears the prior recorded read/u);
  assert.match(text, /by path or Wikilink\) records the final path/u);
  assert.match(text, /Targeted reads, maps, searches, references, previews and download links do not/u);
  assert.match(text, /overwriting move still requires a recorded complete read of its destination/u);
  assert.match(text, /client and host pass unlisted arguments through/u);
  assert.match(text, /`vault_move` and `vault_delete`, whose receipts contain no versions/u);
  assert.doesNotMatch(text, /is irreversible|every edit is backed up/u);
});

test("managed text manuals use the endpoint names, retain availability hints and describe typed frontmatter", () => {
  const toolNames = ["obsidian_help", "vault_list_text", "vault_read_text", "vault_get_document_map_text", "search_query_text", "vault_patch"];
  for (const [canonical, alias] of aliases) {
    const options = { managed: true, textProfile: true, toolNames };
    const canonicalText = readObsidianHelp(canonical, options).text;
    const aliasText = readObsidianHelp(alias, options).text;
    assert.equal(canonicalText, unavailable + " Available counterpart: `" + alias + "`.\n\n" + aliasText);
    assert.ok(aliasText.startsWith("## " + alias + " —"));
    assert.doesNotMatch(aliasText, /_text_text|(?:vault_read_text|search_query_text|vault_list_text|vault_get_document_map_text)\.[a-z_]+/u);
  }
  const text = readObsidianHelp("vault_read_text", { managed: true, textProfile: true, toolNames }).text;
  assert.match(text, /two text blocks/u);
  assert.match(text, /textField: "content"/u);
  assert.match(text, /textField: "result"/u);
  assert.match(text, /Frontmatter targets retain single-block \{path,result\} JSON for every value type, including strings/u);
  assert.doesNotMatch(text, /versionGuard|\{path,version/u);
  const patch = readObsidianHelp("vault_patch", { managed: true, textProfile: true, toolNames }).text;
  assert.match(patch, /`vault_get_document_map_text`|document map/u);
  assert.match(patch, /vault_semantic\.subtree_confirmation_required/u);
  assert.match(readObsidianHelp("versions", { managed: true, textProfile: true }).text, /`vault_read_text`/u);
  const noCounterpart = readObsidianHelp("vault_read", { managed: true, textProfile: true, toolNames: ["obsidian_help"] }).text;
  assert.ok(noCounterpart.startsWith(unavailable + "\n\n"));
  assert.equal(noCounterpart.includes("Available counterpart"), false);
});

test("managed legacy text-read option retains one JSON block while the text profile uses two", () => {
  const text = readObsidianHelp("vault_read_text", { managed: true, legacyTextRead: true }).text;
  assert.match(text, /legacy text-read option/u);
  assert.match(text, /compact JSON in one text block, including content\/result/u);
  assert.match(text, /two-block reading presentation/u);
  assert.match(text, /\{path,result\}/u);
  assert.doesNotMatch(text, /ifMatch|versionGuard/u);
  const binary = readObsidianHelp("vault_read_binary", { managed: true, textProfile: true }).text;
  assert.match(binary, /native image, embedded resource or resource link follows unchanged/u);
  assert.match(binary, /Only a successful explicit `bytes` call/u);
  assert.match(binary, /resource rereads do not record that review/u);
});

test("direct and legacy help retain the original manuals, index labels and version prompts", () => {
  assert.equal(readObsidianHelp().text, readObsidianHelp(undefined, { managed: false }).text);
  assert.match(readObsidianHelp().text, /^Help topics \(pass topic\):\nGuides:\n/u);
  assert.equal(readObsidianHelp().text.includes("versions:"), false);
  for (const entry of HELP_TOPICS) {
    const original = readObsidianHelp(entry.topic).text;
    assert.equal(original, readObsidianHelp(entry.topic, { managed: false }).text);
    if (entry.kind === "guide") assert.equal(original, entry.text);
    else assert.ok(original.startsWith(entry.text + "\n\n### Presentation\n\n"), entry.topic);
  }
  assert.match(readObsidianHelp("vault_write").text, /ifMatch/u);
  assert.match(readObsidianHelp("vault_read_text", { textProfile: true }).text, /\{path,version,versionGuard,result\}/u);
  assert.throws(() => readObsidianHelp("versions"));
});

test("managed unknown help topics recover with the selected mode and exact available tools", () => {
  const options: ObsidianHelpOptions = { managed: true, textProfile: true, toolNames: ["obsidian_help", "vault_read_text"] };
  const index = readObsidianHelp(undefined, options).text;
  for (const topic of ["missing", "", "constructor", "__proto__", "../../private.md"]) {
    let failure: unknown;
    try { readObsidianHelp(topic, options); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof Error);
    const result = mapObsidianHelpError(failure, options);
    assert.equal(result.isError, true);
    const block = result.content[0];
    assert.ok(block?.type === "text");
    assert.deepEqual(JSON.parse(block.text), { error: { code: "obsidian_help.unknown_topic", message: "Unknown topic. " + index } });
  }
});
