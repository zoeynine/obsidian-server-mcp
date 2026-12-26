# Obsidian Server MCP

[English](README.md) · [简体中文](README.zh-CN.md)

A lightweight, general Obsidian Server MCP for filesystem and semantic access
to a Vault without a running Obsidian Desktop application. Common tools follow
the pinned Local REST 5.3.1 contract as closely as the filesystem backend permits.

The current entry is stdio. Synchronization, remote transport/authentication and
deployment configuration are external to this implementation. Vault files are
the source of truth; the server sees changes once they reach its filesystem.

The supported deployment target is a **Linux headless server/VPS**. Windows can
be used for local development, but is not a supported deployment platform.

Deployment filesystem permissions are authoritative for what the MCP process
may read, write or delete. Configure access through the environment's user,
group, ACL, mount or container settings. MCP contains no deployment authorization
policy. Local tests use disposable fixtures; Linux filesystem and permissions
validation remains a separate platform qualification.

## Automatic version checks

Managed versions are **unreleased development changes** in this working tree.
Published tags retain the contracts documented with their own source.
See [Unreleased](CHANGELOG.md#unreleased).

The default `managed` mode remembers complete reads on this connection. Read
an existing note in full before replacing, moving or deleting it. Appends,
unique literal edits and pure insertions can run consecutively. The server
saves changed or removed content before publication and cleans up its own
backups after 30 days. Both standard and Text clients use the same rules.

See [managed versions and backup recovery](docs/managed-versions.md) or call
`obsidian_help({"topic":"versions"})`. Clients that require the original
explicit version fields can set `OBSIDIAN_VERSION_MODE=legacy`.

## Quick start

Install **Node.js 22 or newer** with npm on Linux. CI checks Node 22 and 24.
Download and extract this
repository's source archive, or clone its URL from the repository's **Code** menu.
Open a terminal in the project folder:

```sh
npm ci
npm run build
```

Keep development dependencies installed while building; the TypeScript compiler
is a development dependency. `sharp` installs its native image library for the
current platform, so install dependencies on each host instead of copying
`node_modules` between Windows and Linux.

Start with an empty example Vault. In **Linux bash or sh**:

```sh
mkdir -p ./example-vault
printf '# Hello\n' > ./example-vault/Hello.md
OBSIDIAN_VAULT_ROOT="$PWD/example-vault" node ./dist/stdio-main.js
```

For optional local development in **Windows PowerShell**:

```powershell
New-Item -ItemType Directory -Force ./example-vault | Out-Null
Set-Content -LiteralPath ./example-vault/Hello.md -Value '# Hello' -Encoding utf8
$env:OBSIDIAN_VAULT_ROOT = (Resolve-Path ./example-vault).Path
node ./dist/stdio-main.js
```

A running stdio server waits for MCP messages on standard input; it does not
open a web page or print a ready banner. Stop this manual check with Ctrl+C,
then let your MCP client launch the process itself.

### Connect an MCP client

For clients accepting a `mcpServers` JSON configuration, add this entry and
replace the two absolute paths with your project and Vault paths:

```json
{
  "mcpServers": {
    "obsidian-server": {
      "command": "node",
      "args": ["/absolute/path/obsidian-server-mcp/dist/stdio-main.js"],
      "env": {
        "OBSIDIAN_VAULT_ROOT": "/absolute/path/example-vault"
      }
    }
  }
}
```

For local Windows development, forward-slash paths such as `C:/Projects/obsidian-server-mcp/dist/stdio-main.js`
and `C:/Vaults/example-vault` work in JSON. If your client does not inherit the
terminal's PATH, use the absolute Node executable as `command` (find it with
`(Get-Command node).Source` in PowerShell or `command -v node` on Linux).
Clients with form-based settings use the same command, argument and environment
variable. Launch `node` directly so the MCP protocol has exclusive use of stdout.

Reconnect the client and discover **15 tools**. First call
`obsidian_help({"topic":"read"})`, then `vault_list({"path":""})` and
`vault_read({"path":"Hello.md"})` against the example Vault. A write-capable
client can modify files with this server; choose its Vault and filesystem
permissions accordingly.

If startup fails, check that `npm run build` created `dist/stdio-main.js`, the
Vault directory exists, and the client process receives `OBSIDIAN_VAULT_ROOT`.
No API key or Obsidian Desktop plugin is required for this local stdio entry.
HTTPS hosting, authentication, synchronization and signed attachment downloads
are supplied by a separate deployment adapter. See
[binary integration](docs/binary-read-integration.md) for attachment delivery.

## Architecture and compatibility reference

- `src/core` owns filesystem, path, exact-byte version, parser, query and mutation semantics.
- `src/transport` owns MCP schemas and error/result mapping; it never accesses files directly.
- Tests use disposable fixtures. No build or check connects to a real Vault.

This project references and adapts contracts and implementation patterns from
[Obsidian Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api)
by Adam Coddington. The reference is Local REST **5.3.1**, peeled commit
`17a9cfd9ff5dd0156b694bf9b13ab36c786b29da`, not moving main.
See the [pinned parity tables](docs/local-rest-5.3.1-parity.md) for source links,
operation/scope tables, exact dependency rationale, limits and deliberate differences.
This project is distributed under the [MIT License](LICENSE). The upstream
copyright and complete MIT notice are retained in
[third-party notices](THIRD_PARTY_NOTICES.md).

## Implemented MCP tools

Default tools have strict input/output schemas. Standard-profile text results appear
once in `structuredContent`, with empty content. Attachment payloads appear once
in native MCP `content`, with only metadata in `structuredContent`. Business failures return
`isError: true` and a single JSON text block containing `error.code`, `error.message`
and optional `error.details`. They omit `structuredContent` so the error body is not
validated against the success output schema. Unexpected failures reveal no absolute
filesystem paths or stacks.

| Tool | Behavior |
| --- | --- |
| `obsidian_help` | Topic index when `topic` is omitted; only the requested usage section otherwise |
| `vault_list` | Sorted `{files}` with directory suffixes; omit `path` or use `""` for the Vault root |
| `vault_read` | Read by path or follow a Wikilink to a Markdown note, heading or block. Only a complete read records the exact-byte version |
| `vault_read_binary` | Image preview, signed download link or explicit bytes for non-PDF attachments; PDF is unsupported; see `obsidian_help` topic `binary` |
| `vault_get_document_map` | Nested heading addresses, block IDs and frontmatter keys, including duplicate disambiguators |
| `search_query` | JsonLogic over note text, paths and properties, retaining truthy values in `{results}` with an optional invalid-document report |
| `reference_query` | Extract outgoing links, find incoming references to a file/heading/block, or check scoped Wikilinks for missing files |
| `tag_list` | Direct tags and nested parents with per-file counts |
| `vault_write` | Create a file or replace an existing file after a complete read |
| `vault_append` | Append to the current file, adding a missing LF first |
| `vault_patch` | Patch a heading, block or property. Read first for destructive or positional edits |
| `vault_insert_heading` | Insert a heading subtree under an exact parent at a structured position; calculates depth and rejects changes to existing structure |
| `vault_replace_text` | Atomic literal replacement of one unique exact string in an existing text file |
| `vault_move` | Read a file before moving it. Directories require preview and confirmation. Optional `updateLinks` repairs supported Wikilink paths after confirmation. |
| `vault_delete` | Read first. `permanent: true` skips trash. Both modes retain a managed backup |

The stdio entry exposes fourteen Vault tools plus the static `obsidian_help` manual.
An embedded read-only composition exposes five text/discovery tools plus help,
can add the binary reader and reference query, and can omit the mutation store. There are no mutation stubs. `search_simple` and
its unused implementation are removed.
Properties use generic patching. Binary upload, copy and Desktop UI tools remain outside this surface.

Properties are edited through `vault_patch(targetType=frontmatter)`; edits
preserve unrelated property text/comments, body, BOM and line endings. YAML
aliases, anchors, duplicate/complex keys and non-JSON values are refused.

Obsidian's Desktop link graph is unavailable and never fabricated. The separate
reference query implements the [bounded filesystem reference contract](docs/reference-query.md).
JsonLogic
supports coercion, arithmetic, collections, defaults, glob and bounded regexp;
it is no longer predicate-only. There is no search database or whole-Vault snapshot.
Search preserves each expression's truthy `result`. For a literal word or
phrase, try `{"query":{"in":["needle",{"var":"content"}]}}`. Both profiles
also return up to three matching body lines per note when available.
An embedding host can omit automatic excerpts for selected files and
folders on whole-Vault searches. Searching a named directory still shows
matching lines. This display preference leaves explicit query values intact.

By default, `search_query` and `tag_list` stop at the first note with malformed
or unsupported frontmatter and return no partial results in both profiles.
`vault_semantic.invalid_frontmatter` and `vault_semantic.unsupported_yaml`
give only the filename with its extension in `error.details.filename`.
Different folders can contain the same filename. Report it to the user
without opening or repairing the note.

For either search tool, explicitly set `invalidDocuments: "report"` to skip
whole notes with those two frontmatter errors and return `results` with a
`report`. The report states completeness, evaluated and skipped note counts,
and the first 20 skipped filenames with reasons. Skipped notes still count
toward scan budgets. Reading, traversal, evaluation and budget failures still
fail the whole query. `tag_list` keeps its default failure behavior.

### Link-aware hosts

The stdio entry enables Wikilink reading, single-note outgoing queries and
scoped missing-file checks. Embedding hosts opt in through dependencies,
using their existing sandbox and safe document reader. Import the functions
and types from the package entry.

```ts
const linkDependencies: VaultMcpServerDependencies = {
  ...dependencies,
  readLink: (link, options) =>
    readLinkedVaultNote(sandbox, readDocument, link, options),
  referenceQuery: input => queryReferences(sandbox, readDocument, input),
  outgoingQuery: input => queryOutgoingReferences(sandbox, readDocument, input),
  unresolvedQuery: input => queryUnresolvedReferences(sandbox, readDocument, input),
};
const server = createVaultMcpServer(linkDependencies);
```

The same dependencies work with the standard and Text profiles. Omitting
`readLink` retains path-only reads. `outgoingQuery` and `unresolvedQuery` enable
their respective directions independently alongside `referenceQuery`.
Omitting both retains the original incoming query contract. These capabilities
use the existing tools, so a full composition still has 15 tools.
The [reading](#finding-and-reading-notes) and
[reference](#finding-references-to-a-target) guides show the calls.

Hosts using `withMutation` must explicitly provide `allowLinkUpdate(path)`
for optional move repairs. Without it, `updateLinks: true` is refused.
Additional isolated directories can use
`sandbox.withLinkMaintenanceOnly(paths, onIncomplete)`. Pass its returned
sandbox to every tool and the mutation store. The [move contract](docs/directory-moves.md#host-configuration)
describes the preserved protection, separate maintenance and response scope.

### Optional text-only reading

An embedding host can select a tool profile for each server instance:

| Profile | Reading and navigation tools |
| --- | --- |
| `standard` (default) | `vault_read`, `vault_list`, `vault_get_document_map`, `search_query` |
| `text` | `vault_read_text`, `vault_list_text`, `vault_get_document_map_text`, `search_query_text` |

Each alias shares its original tool's strict input schema, use case, limits,
path policy, error mapping and version semantics. In the text profile, all tools
omit both `outputSchema` and `structuredContent`; successful payloads are still
validated internally. Ordinary data, help and mutation receipts use compact JSON
in one text block. Business errors retain `isError: true` and their existing
payloads. Chinese characters are emitted directly.

`vault_read_text` presents whole-file reads in two text blocks: the first contains
metadata (`path`, `tags`, `frontmatter`, `stat`) plus
`textField: "content"`; the second is the original `content` string. Line and heading/block
reads also use two blocks: `{path,textField:"result"}` and the reader's
unchanged result string. Empty text remains an empty second block. No trimming,
unescaping, newline conversion or code fences are applied. Frontmatter target
reads retain single-block `{path,result}` JSON for every value type,
including strings. Heading/block reads retain their existing semantic behavior,
including relative heading levels. Copy exact source from whole-file or line reads.

A full composition has 15 tools in either profile. The text profile replaces
the four original names rather than adding duplicate choices. The other eleven
names and all operation semantics are shared. The stdio entry uses the standard profile by default.
Every client discovering an endpoint sees that endpoint's selected tool list.

A write-capable host can select fixed presentation options for two endpoints
serving the same authenticated connection.

```ts
const connectionDependencies = {
  ...dependencies,
  mutations: dependencies.mutations.forConnection(),
};
const standardServer = createVaultMcpServer(connectionDependencies);
const textServer = createVaultMcpServer(connectionDependencies, {
  toolProfile: "text",
});
```

Keep a separate managed store for each authenticated connection. This lets
standard and Text requests share that connection's remembered reads.
Passing an ordinary base store to each server creates separate read histories.
See [connection lifetime](docs/managed-versions.md#connection-lifetime) for
request-scoped hosts and backup maintenance.

Use separate MCP server/transport instances for the endpoints. Register options
are local to each instance; the standard instance neither lists nor accepts calls
to the four aliases, and the text instance does not expose their four original
names. The host owns HTTP routing, authentication and resource
discovery; these options do not create routes or separate Vault permissions.
Use the same loaded core module and shared store to retain in-process write
coordination. No client-side hiding is needed. Binary delivery in the text profile
places metadata JSON in the first text block, followed by the unchanged native
image, embedded resource or resource link; attachment bytes are never serialized
into the metadata. Reference queries use compact JSON like other data tools.
Help and recovery instructions refer to the selected profile's available tool
names; stable error codes are unchanged.

For existing hosts, `enableTextRead: true` remains supported: with the default
profile it adds only `vault_read_text`, giving a full composition 16 tools, and
retains the original single-block JSON reading contract.
The text profile already includes that tool and never registers it twice.

### On-demand help

Call `obsidian_help({})` for a compact index with **Guides** and **Tools**.
Guides explain cross-tool workflows; Tools lists the names actually exposed by
this endpoint. Ask for `obsidian_help({"topic":"search_query"})` for one tool's
contract and examples, or `obsidian_help({"topic":"search"})` for its workflow.
All canonical names and the four text-profile names have manuals, including
`obsidian_help` itself. A known manual does not enable an unavailable tool;
its opening notice identifies that situation and any registered counterpart.
Unknown topics return a recoverable error with this endpoint's index. Help
reads no Vault data, makes no network calls and performs no mutations.

Managed help uses [concise entries](src/transport/mcp/managed-help.ts) and shared
guides. The marked guides below and the [tool manual](docs/tool-help.md)
document the **legacy** explicit-guard mode. Text aliases reuse canonical tool content and add
only presentation notes; they do not maintain separate contracts. Edit these
sources, run `npm run generate:help`, and commit the generated module.
`npm run check:help` detects drift; builds also regenerate it. Runtime help uses
bundled strings, so a deployed package needs neither Markdown source file.

## Legacy guide reference

The following marked guides describe `OBSIDIAN_VERSION_MODE=legacy`. For the
default workflow see [managed versions](docs/managed-versions.md).

<!-- obsidian-help:read -->
### Finding and reading notes

Start with `vault_list` to discover paths. For a known note, use
`vault_get_document_map` when you need reliable heading paths, block IDs or
property names, then copy its keys unchanged to a targeted `vault_read`.
For a known heading label, `targetType: "heading", target: "Setup"` reads it
directly when that exact label is unique in the document. Arrays remain exact
full paths: `["Setup"]` names a top-level heading, not a shorthand. Ambiguous
labels fail with candidate full paths; choose one explicitly or consult the map.
Use a whole-file read for full context. For the source behind a search hit,
pass its one-based `line` as `startLine` to `vault_read`. Add `endLine` for
an inclusive range. The `result` string preserves the source, including
internal line breaks, and omits the last selected line ending.
Targeted heading levels are relative; inspect the whole file or map to verify
stored nesting after a structural change.

To follow a Markdown note's Wikilink directly, pass `link` in place of `path`.
For example, `vault_read({"link":"[[notes/B#Decision|the decision]]"})`
reads that section. Use `sourcePath: "notes/A.md"` with `[[./B]]` or
`[[#Decision]]` to identify the referring note. A displayed alias does not
change the destination. Keep explicit `target` fields and line ranges for
path-based reads. A short name needs a complete visible filename inventory.
Ambiguity, incomplete inventory or a failed anchor returns an error. Only
returning the linked note's complete content records its final path and
version for managed writes. These calls also work with `vault_read_text`.

Both map and read return the full exact-byte `version` and a 16-hex
`versionGuard`. Copy either `version` into `ifMatch` or `versionGuard` into
`ifMatchGuard` for later mutations, never both. The short guard has lower
collision strength; see guide `write`. A read is not a lock on the note.
If a write reports a conflict, reread and reconcile before another attempt.
For reads and maps, `maxBytes` limits the entire source file. Omit it for
4 MiB. The maximum is 64 MiB and 0 permits only empty files. Use a target
or line range to shorten the response. Line reads skip frontmatter parsing.

Ask for tool topics `vault_list`, `vault_get_document_map` and `vault_read`
for limits, targeted-read examples and size-error recovery. For attachments use
guide `binary`; for selecting notes use `search`; for edits use `write`.
<!-- /obsidian-help -->

<!-- obsidian-help:binary -->
### Reading attachments

Use `vault_read_binary` for images and non-PDF attachments. Its default
`auto` mode selects a bounded native raster preview or a short-lived protected
HTTPS resource link for another file type. Choose `bytes` only when the client
needs exact bytes within its transfer cap, or `link` when it needs a download.
Generic download delivery requires the embedding host's link provider.

PDF is intentionally unsupported in every mode, including resource reads.
Use the client's native file upload or attachment feature for PDFs. This tool
does not perform OCR or document extraction. Preview metadata identifies a
derived image; it is not evidence that the original bytes were transferred.

Ask for tool topic `vault_read_binary` for exact limits, delivery metadata,
examples and link-unavailable recovery. Guide `paths` applies to attachments
as well as notes.
<!-- /obsidian-help -->

<!-- obsidian-help:search -->
### Searching notes

Choose `search_query` for content/property conditions, `tag_list` for tag
inventory, or `reference_query` for bounded link resolution. A literal content
match can find link-shaped text but does not establish a backlink. Inspect
selected notes with `vault_get_document_map` and targeted or full `vault_read`.

JsonLogic evaluates an expression against each Markdown note. An operator has
one key. For a phrase, use `{"query":{"in":["needle",{"var":"content"}]}}`.
Check `matches` for line numbers and short original passages before opening
a note. A hit confined to frontmatter has no body lines. A whole-Vault scan
can also omit excerpts for folders or files selected by the host. Other queries,
including `and` and `or`, keep their usual truthy `result` without excerpts.
Use `scope` to choose the scan before adding predicates. A path/glob predicate
filters matches without reducing scan work; `maxTotalBytes` counts scanned
bytes, not response size. Scan and result overflow fail without partial success;
the fixed output cap reports `search_query.budget_exceeded`.

The default stops on malformed or unsupported frontmatter. Explicit
`invalidDocuments: "report"` skips only those notes and adds a report, including
when no notes were skipped. Check `report.complete`, `evaluated` and `skipped`
before interpreting an empty `results` list. It describes only evaluated notes,
and `evaluated: 0` with `skipped > 0` means every scanned note was skipped.
The first 20 skipped basenames and reasons appear in `report.details`, with
`detailsTruncated` when more were skipped. The report shares the 4 MiB output
budget with matches.

Ask for tool topic `search_query` for fields, operators, limits and runnable
content/frontmatter/compound examples. Guide `tags` explains aggregation;
`references` explains source and resolution coverage.
<!-- /obsidian-help -->

<!-- obsidian-help:references -->
### Finding references to a target

Suppose `notes/A.md` contains `[[notes/B#Decision|the decision]]`.
Start by listing A's outgoing mentions, follow the selected Wikilink, then
find where other notes refer to the same section.

```text
reference_query({"direction":"outgoing","source":{"path":"notes/A.md"}})
vault_read({"link":"[[notes/B#Decision|the decision]]","sourcePath":"notes/A.md"})
reference_query({"scope":{"directory":"notes","recursive":true},"target":{"path":"notes/B.md","heading":["Decision"]}})
```

Outgoing queries read only the explicit Markdown source. The result's `links`
retain each occurrence's `raw`, `href`, syntax, embed flag and source position.
Two mentions of the same destination remain two occurrences. These are source
mentions with unchecked targets. They include missing or unsupported local
destinations and do not establish that an anchor exists. Follow a supported
Wikilink using its `raw` and the result's `source.path`. Extracting links does
not register a complete read for managed writes. It does not read neighbors.

To check a directory recursively for Wikilinks to missing files, use an
explicit source scope. Use the root scope explicitly for a whole-Vault check.

```text
reference_query({"direction":"unresolved","scope":{"directory":"projects","recursive":true}})
reference_query({"direction":"unresolved","scope":{"directory":"","recursive":true}})
```

This direction defaults `resolutionScope` to a recursive inventory of all
visible filenames, including attachments. It reads only source-scope Markdown
bodies. `unresolved` groups normalized targets with occurrence `count` and
`sources` carrying path, line, column and embed flag. `total` counts occurrences.
Ambiguous names, partial resolution coverage and unsupported links contribute
only to the `uncertain` counts. Restricted views leave unconfirmed short names
unknown. Checks cover file existence, including `![[...]]`, with headings and
blocks left unvalidated. Code examples and other excluded body regions are
skipped. The [reference contract](docs/reference-query.md#unresolved-wikilink-files)
defines syntax, alias handling and limits.

Omit `direction` for the existing incoming query. Use `reference_query` when
spelling alone cannot decide whether a link points to a particular file,
heading or block. Choose a source `scope` for Markdown
bodies and a `resolutionScope` for the filename inventory used to resolve links.
The inventory defaults to the source scope. A recursive root inventory can
establish uniqueness for a bare wikilink; a partial inventory cannot prove it.

Treat confirmed `matches` separately from `uncertain` occurrences. Uncertain
links may be unrelated to the requested target. Completeness describes only the
declared scopes and supported syntax. Incoming links outside the source scope
remain unknown. An occurrence's line and column lead back to its original
context. Incoming coverage reports `atomicSnapshot: false`. All directions
run on demand without a persisted index. The tool performs no repair or mutation.

Ask for tool topic `reference_query` for target syntax, locators, limits and
examples. Use guide `search` for literal candidate discovery and `read` to
inspect a matched source with its exact version.
<!-- /obsidian-help -->

<!-- obsidian-help:tags -->
### Listing tags

Choose `tag_list` to discover tag names and how many Markdown files contain
each tag. It counts repeated occurrences in a file once and aggregates nested
parents: a note with `a/b` contributes to both `a/b` and `a`.
By contrast, `vault_read` and `search_query` expose only direct tags.
Use `search_query` when you need the matching notes or property conditions.

Tags come from frontmatter and inline hashtags. Inline recognition can differ
from Obsidian Desktop. Scan/tag limits and malformed or unsupported frontmatter
fail explicitly, so an error is not evidence of an empty inventory.

Ask for tool topic `tag_list` for its limits and result example, or
`search_query` for filtering by direct tags.
<!-- /obsidian-help -->

<!-- obsidian-help:patch -->
### Patching headings and properties

Use `vault_get_document_map` to discover an exact semantic target and its
version, then `vault_patch` to edit that heading, block or property with
`ifMatch` or `ifMatchGuard`. Choose a scope before writing content: a section body, its marker,
the whole section or a move of its parent relationship have different effects.
`within: 0` selects the first direct body block when child sections should be
retained; choose the appropriate index for another body block.

To add a heading subtree, use `vault_insert_heading` with an exact `parent`, `place`,
`title` and `body`. It calculates the new level and validates placement before
publishing. Body headings are relative: `#` becomes a child of the new heading,
`##` a grandchild. Only true heading markers are re-levelled; ordinary body text,
including code and HTML, stays literal. Single-line setext headings become ATX;
unrepresentable labels fail explicitly. H6 overflow, duplicate siblings and insertions that
would absorb or reparent existing content fail without writing. Its success
receipt returns the canonical `headingPath` and actual `headingLevel` in the
saved version, so callers can check placement and reuse the exact address.
See its tool topic for root placement, before/after anchors and boundary recovery.

Heading content without `within` uses relative levels. In the default `content` scope, input
`#` becomes a child of the selected heading. With `markerAndContent`
prepend/append it is relative to the target's actual parent; skipped levels
can change nesting. Whole-subtree replacement with children fails with
`vault_semantic.subtree_confirmation_required` unless explicitly allowed with
`allowSubtreeReplacement: true` as well as a current `ifMatch` or `ifMatchGuard`.

Choose typed `value` for a frontmatter property and `destination` for a
heading move. For a literal exact source edit use `vault_replace_text`; for
literal Markdown at the file end consider `vault_append`.
After a structural edit, check the map or whole-file `vault_read`: targeted
heading reads normalize displayed levels and cannot by themselves prove nesting.

Ask for tool topic `vault_patch` for scope/payload combinations, subtree
recovery and runnable examples. Guide `write` compares the mutation tools.
<!-- /obsidian-help -->

<!-- obsidian-help:write -->
### Writing, appending and replacing text

Choose the operation that matches the intended change:

- `vault_write`: create a text file or replace its entire content.
- `vault_append`: add literal text at the end, creating a missing file.
- `vault_replace_text`: replace one unique literal slice from a whole-file or line read.
- `vault_patch`: edit a semantic heading, body block or typed property.
- `vault_insert_heading`: add a heading and its subtree at a structured position.

For an existing file, read with `vault_read` or `vault_get_document_map` and
copy the returned `versionGuard` unchanged into `ifMatchGuard`. Alternatively,
pass the full `version` as `ifMatch`; its strict exact-match contract is unchanged.
Supply exactly one: both together fail with `vault_mutation.conflicting_preconditions`,
even when they agree. Exact replacement needs the original slice and token from
the same read. A failed exact match can include a short `difference` hint
for a possible single-character error. Check the current line before editing.
Create with write/append without either token only
when the path is missing. A token for a missing file cannot create it.

`versionGuard` is exactly 16 lowercase hex characters: the first 64 bits of
the same file-byte SHA-256, returned by the server so callers need not slice
or count characters. It has no session, cache, lease, expiry or authorization
meaning. Wrong or stale values conflict; malformed guards are refused. On any
conflict, reread and reconcile rather than copying a token from an error or
automatically retrying. This is content-based, so restoring identical bytes
restores both tokens; neither token tracks intervening edit history.

The short guard is a convenience for non-adversarial edits, not full SHA-256
collision resistance. A random unequal pair collides with probability about
2^-64; birthday collisions become plausible around 2^32 distinct versions.
Use full `ifMatch` when stronger collision resistance is needed. After the
initial check, the server pins the full SHA-256 for in-flight revalidation,
retaining the existing per-path locking and atomic publication limits.

Successful read/map/search/reference results and text-write receipts include
`versionGuard` wherever they include `version`. Binary results include both
only when complete original bytes were read; download-only links need not
have either. Move/delete receipts, directory listings and tag counts gain no
token. Both profiles use the same rules; text reads put the guard in metadata.

Successful receipts report both saved tokens and before/after UTF-8 byte sizes.
Heading insertion also returns its verified canonical `headingPath` and actual
`headingLevel` in that saved version. Check this location against the intended
parent; root insertion is H1. Other receipts do not report structural placement.
Inspect content or a map when further intent or structure checks are needed.
A saved-note cleanup warning means the write succeeded; do not append again.

Ask for each tool's own topic for its contract and examples. Guide `patch`
covers structured editing, `paths` covers shared path/text limits and `files`
covers moving or deleting files.
<!-- /obsidian-help -->

<!-- obsidian-help:paths -->
## Paths and file limits

All tool paths are untrusted Vault-relative paths. The shared sandbox rejects
absolute, traversing and noncanonical paths, symbolic-link traversal, escape,
reserved Windows names and replacement of the original Vault root. Dot-prefixed
components and host-configured internal subtrees are protected; discovery omits
them and direct access refuses them. The empty string means root only for inputs
that explicitly support it, such as listing and scan directories.

Text operations reject binary extensions, NUL and malformed UTF-8/Unicode while
preserving BOM and original newlines. Read and mutation text sizes default to
4 MiB with a 64 MiB hard cap. Each tool also has its own entry, scan or result
limits; a smaller returned target does not waive whole-source admission.

Deployment filesystem permissions remain authoritative. These safeguards are
not a client authorization policy or a cross-process filesystem lock.
Ask for the relevant tool topic for its parameter limits and actionable errors.
<!-- /obsidian-help -->

### Shared publication checks

1. Serialize the relative path across store instances in this process. Check
   the current bytes against the applicable precondition, validate the prepared
   text and save a backup where required in managed mode.
2. Create missing parent directories through the shared sandbox. Write a hidden
   `.obsidian-mcp-<random>.tmp` beside the target using exclusive creation.
   Normal OS creation defaults inherit directory permissions/default ACLs;
   MCP never calls chown/chmod/setfacl or runs a permissions hook.
3. Flush the completed temporary file, close it, and revalidate parents, path,
   temporary identity and the original exact-byte version. No automatic mutation retry.
4. Atomically rename over an existing file. For a missing file, atomic hard-link
   publication refuses a concurrent new destination, then removes the temp name.
   Node rename has no NOREPLACE flag. No unlink-before-replace or copy fallback.

Temporary files are blocked by the same protected-path policy and omitted from
list/search/tag discovery. Failed writes remove their exact temp name after
identity checks. Unsafe/failed cleanup is reported; a successful create with a
leftover temp returns an explicit saved-note warning, not a misleading failure.
Missing parent directories can remain after a failed operation. The live note publication uses file fsync. A power loss can still affect a saved note.

New file inodes inherit deployment permissions from the destination directory.
MCP does not preserve/reassign per-file ownership or ACLs. Linux validation must
verify permission inheritance and allowed/denied operations for the actual
process identity and deployment filesystem, including directory permissions
that govern rename and deletion. It must also qualify native symlink/race and
rename behavior. Windows fixtures and injected faults do not validate POSIX ACLs.

Per-path locks are process-local. Final version checks are optimistic checkpoints,
not cross-process filesystem CAS; Sync keeps its own conflict handling. Parent
identities are revalidated, but native Node path calls do not lock directories
against adversarial renames between syscalls. Directory ownership and access
must keep the namespace trusted; the remaining platform behavior is qualified
on each deployment's operating system and filesystem.

Stdio requires only `OBSIDIAN_VAULT_ROOT`; no staging-root or policy-module
configuration is needed. Protocol output uses stdout; diagnostics use stderr.
Write/append/patch/exact-replacement/heading-insertion success is a compact `message: "OK"`
receipt with path, `beforeSizeBytes`, final `sizeBytes`,
`created` and any warnings. Exact replacement adds `replacementCount: 1`;
heading insertion adds canonical `headingPath` and actual `headingLevel` for the
saved version. The note body is not echoed.

The next guide covers legacy file operations. Default managed mode also
checks overwritten destinations and backs up deleted or replaced bytes.

<!-- obsidian-help:files -->
## Moving and deleting files

Use `vault_move` to relocate a file or directory and `vault_delete` to delete a file.
Links stay unchanged by default. Explicit `updateLinks: true` enables reviewed
Wikilink path repair for a move. Desktop history remains unchanged.

File overwrites require `allowOverwrite`. Delete defaults to recoverable
Vault-local trash; `permanent: true` is irreversible. Both accept an optional
`ifMatch` or `ifMatchGuard` for the source, never both (see guide `write`).
Omitting both acts on the current path;
on a file move it never protects the destination's version. Files with
additional hard links are refused.

For directories use `directory: "preview"`, review the tree summary and link
impact, then repeat the paths with `directory: "confirm"` and the returned
`confirmationToken` on the same connection. Directory destinations must be
absent under an existing parent. The server never merges or overwrites trees.

With `updateLinks: true`, a file's first request also returns `PREVIEW`.
Repeat its parameters with `confirmationToken` to confirm. For a directory,
include `updateLinks: true` in both preview and confirmation. This mode
refuses `allowOverwrite: true` and incomplete scans. Confirmation rebuilds
the plan and checks its hash before moving.

Only reliably resolved `[[...]]` and `![[...]]` paths are repaired. Aliases,
heading and block fragments, and other text are preserved. Markdown links
and unsupported syntax remain unchanged. Unique short names that still reach
the intended file need no edit. `linkImpact` predicts visible effects without
repair, while `linkUpdates` reports visible planned or successful updates and
skipped links. Confirmed results also report `linkUpdates.failedNotes`.
Each repaired note has a version check and original-byte backup. A failure after movement
can leave repairs incomplete, so do not retry the move. See the
[move contract](docs/directory-moves.md) for limits, counts and host isolation.

Neither tool automatically retries. Trash failure does not fall back to
permanent deletion, and move has no cross-filesystem copy fallback. Recovery
from trash requires filesystem access to the receipt's protected trash path.

Ask for tool topics `vault_move` and `vault_delete` for destination syntax,
receipts, recovery and examples. Guide `paths` describes shared containment.
<!-- /obsidian-help -->

## Requirements and checks

Node.js 22 or newer. Install with `npm ci`; `npm run check` verifies generated
help, typechecks, runs disposable-fixture tests and builds. Individual commands are
`npm run typecheck`, `npm test` and `npm run build`.
GitHub Actions runs the same check on Linux with Node 22 and 24. For ordinary
code changes, run the local check once; there is no required manual OS/Node
matrix. Additional Linux checks depend on the affected behavior or release needs.
The portable test runner discovers compiled test files explicitly and runs
them in separate processes, one file at a time. See [contributing](CONTRIBUTING.md)
for the development workflow.

Pinned parser/JSON/YAML/MIME dependencies are documented in the parity table.
`koffi` binds Linux `renameat2(RENAME_NOREPLACE)` for atomic directory
moves. Node's normal rename can replace an existing empty directory.
Unsupported hosts fail closed. See [directory moves](docs/directory-moves.md).
`sharp` is the only additional dependency for bounded raster previews; it does
not render PDFs. See [binary deployment integration](docs/binary-read-integration.md)
for the provider required by generic downloads and deployment acceptance steps.
Tests cover compact transport, targeted reads, frontmatter operations, JsonLogic
values and limits, shared path/text policy, concurrency, exact byte versions,
temp-file/publication ordering, hidden artifacts, races, cleanup and filesystem error propagation.
Binary tests cover PDF rejection across all modes/resources, generic download
links, explicit exact-byte transfer, previews, limits, resource versions,
link-provider boundaries, and a real stdio child process with the MCP SDK client.
