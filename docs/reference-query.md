# Bounded filesystem references

`reference_query` extracts outgoing mentions, finds references to one exact
file, heading or block, and checks scoped Wikilinks for missing files.
Queries read files and build bounded inventories on demand. No persistent
graph or Desktop process is required.
The executable entry/help examples live in README's `references` topic.

## Outgoing mentions and direct reads

The stock server supports the following round trip. Embedding hosts enable
the same behavior with [the host dependencies](../README.md#link-aware-hosts).

1. Call `reference_query` with
   `{"direction":"outgoing","source":{"path":"notes/A.md"}}`.
   It reads one Markdown source and extracts local links in source order.
   It does no filename enumeration and opens no destination.
2. Select a supported Wikilink from `links`. For example, use
   `{"link":"[[notes/B#Decisions#Budget|see budget]]","sourcePath":"notes/A.md"}`
   with `vault_read` or `vault_read_text`. The response carries the target's
   actual Vault-relative path and the usual whole-file or anchor result.
3. Call `reference_query` with
   `{"scope":{"directory":"notes","recursive":true},"target":{"path":"notes/B.md","heading":["Decisions","Budget"]}}`.
   Inspect the original occurrences in `matches`. To revisit one in context,
   read its source by path and line. The source may have changed since the query.

The outgoing result is `{direction:"outgoing",source,links}`. Each mention has
`raw`, `href`, `syntax`, `embed`, offsets, line, column and an optional
`unsupported` reason. Keep repeated occurrences distinct. Their destinations
are unverified, including missing targets and attachments. External URLs and
excluded body regions are skipped. Use only `maxFileBytes`, `maxResults` and
`maxOutputBytes` for outgoing calls. Overflow fails the whole query.

All directions hide source versions by default in managed mode. Use
`includeVersion: true` for the whole source version and guard, or use legacy
mode with its explicit versions. Reference queries do not record a complete read.

Direct reads take a single Markdown-note Wikilink (an embed prefix is allowed).
Use `link` in place of `path`, target and line arguments. An anchor may take
`scope` as in a semantic read. `maxBytes` applies to the complete source.
Only a whole-file result counts as reading the final target in full. The server
selects anchors and computes the version from the same target snapshot.
It rejects absent, duplicate, malformed and unsupported anchors without
falling back to a whole-file read. The source path for `[[#Heading]]` or
`[[./Note]]` is explicit and is never inferred from a previous call.

Use full Vault-relative paths without parent traversal or a leading slash.
For names containing dots, include the final `.md`. Only a short filename
needs a bounded recursive inventory of visible Markdown names (20,000 entries,
2,000 notes). An incomplete or unstable inventory cannot establish uniqueness.
Use a full path to avoid this scan or resolve a collision. Markdown-style URLs,
attachment embeds and parent-relative paths found in a note may still appear
in reference queries. They are outside the direct Wikilink read contract.

## Unresolved Wikilink files

Use `direction: "unresolved"` with an explicit source `scope` to check Markdown
notes in a directory, including its descendants when `recursive` is true.

```json
{
  "direction":"unresolved",
  "scope":{"directory":"projects","recursive":true}
}
```

A whole-Vault check explicitly uses `scope: {directory:"",recursive:true}`.
This direction requires `scope` and rejects `target` and `source`.
Its optional `resolutionScope` defaults to `{directory:"",recursive:true}`.
That inventory includes visible regular files and attachments across the Vault,
so a valid cross-directory link can resolve while only source-scope Markdown
bodies are read. A narrower resolution scope keeps out-of-scope paths unknown.
Covered source inventories are reused, and basename candidates are indexed once.
Destination note bodies and attachment bytes are not read.

`unresolved` groups confirmed missing targets by normalized `target` and `kind`.
`kind: "path"` identifies a Vault-relative address, while `kind: "basename"`
identifies a short filename. Each group has an occurrence `count` and a `sources`
array of `{path,line,column,embed}` entries. `total` is the sum of occurrence
counts. Repeated mentions keep separate source entries, including two mentions
on the same line. Line and UTF-16 column numbers start at 1. Managed mode omits
source versions by default, while `includeVersion: true` or legacy mode adds
the whole source's `version` and `versionGuard` to each entry.

`uncertain` contains occurrence counts for `ambiguous`, `unknown` and
`unsupported` cases. These counts omit destinations, candidate paths and source
text. Multiple visible filename candidates are ambiguous. Partial inventories
cannot prove short-name absence. A zero-candidate short name also stays
unknown if the host protects additional paths or the inventory encountered a
symlink. A case or Unicode spelling collision, or a dotted name that might
omit a final `.md`, can prevent a missing-file claim without resolving the
link. Protected paths and symbolic links stay excluded. Permission and scan
failures stop the query.

This direction checks the file part of `[[...]]` and `![[...]]` only.
Supported heading and block fragments are accepted, with existence checked
only for the containing file. Anchor validation remains available through
incoming queries and direct reads. CommonMark links are outside this direction.
Display labels, including escaped pipes, do not affect the target. Frontmatter
aliases do not expand filename candidates, so `[[Alias]]` is checked as a
filename. Extension inference, relative addresses and excluded body regions
follow the syntax rules below. Unsupported syntax contributes to its uncertainty
count. Code examples, frontmatter, comments, balanced math, HTML and external
URLs are excluded.

`coverage.complete` describes the completed supported scan within the declared
scopes, and `atomicSnapshot` remains false. An empty `unresolved` array does not
validate anchors or remove the reported uncertainties. `maxResults` bounds
occurrences before grouping, and `maxOutputBytes` bounds the complete result,
including grouped sources and coverage. The remaining limits and failure
behavior are shared with incoming queries. Overflow returns an error without
successful partial results. Files are never changed.

Stock stdio enables this direction. Embedding hosts add `unresolvedQuery`
alongside `referenceQuery` using `queryUnresolvedReferences` with their existing
sandbox and safe document reader. It is independent of `outgoingQuery` and
does not add another MCP tool.

## Incoming scope and result contract

`scope: {directory, recursive}` and `target: {path, heading? | block?}` are required.
The directory is a canonical Vault-relative directory (`""` is root), recursion
is an explicit boolean, and the target path names a file including its extension.
`resolutionScope` has the same shape and defaults to `scope`.

Only source-scope Markdown bodies and the explicit target are read. Filename
resolution inventories regular files, including attachments, in the resolution
scope. If that inventory covers the source scope, the inventory is reused;
otherwise both enumerations consume the shared entry/file budget. Protected,
symbolic-link and non-regular entries are never followed. A recursive root
inventory covers the accessible namespace, not hidden/protected Desktop data.

`matches` contains only confirmed links to the requested target. A file query
includes supported links to its existing headings/blocks. A heading/block query
requires that exact anchor, not a link to the containing file or another anchor.
`uncertain` contains all recognized uncertain internal occurrences in the source
scope, including ones that may not refer to the requested target. This prevents
discarding potential incoming references whose identity cannot be established.

Each occurrence has `source: {path, version, versionGuard}`, `raw`, `href`, `syntax`, `embed`,
`start/end`, `line/column`, `status/reason`, and, when known, `destination` or
`candidates`. Offsets are zero-based, half-open JavaScript UTF-16 string indices
into the exact source returned by a read, including BOM/CRLF. Lines and UTF-16
columns are one-based. `source.slice(start, end) === raw`. They are not UTF-8
byte offsets, normalized Markdown offsets or coordinates in rendered text.

| Status | Meaning |
| --- | --- |
| resolved | The supported file/anchor is uniquely established under this contract |
| ambiguous | Multiple known filename/heading/block candidates; no proximity or first-match guess |
| unresolved | An explicit file/anchor is absent, or a complete accessible filename inventory has no match |
| unknown | Resolution would require a wider candidate inventory or an out-of-scope file |
| unsupported | Recognized occurrence uses unsupported syntax, fragment semantics or an unsafe path |

`target.fileExists` reports file existence; `target.status/reason` reports the
requested anchor as well. A missing target is queryable, so dangling references
can be examined. A target outside source/resolution scopes is still explicitly
authorized for inspection. Its existence alone cannot prove a bare name unique.
`coverage.complete` means the call completed its bounded, supported operation;
`incomingOutsideScope` is always `unknown`, and `atomicSnapshot` is always false.

## Syntax and resolution matrix

| Form | Contract |
| --- | --- |
| `[[Note]]`, `[[Note.md]]` | Exact basename among the filename inventory; root/recursive coverage required to call one candidate resolved |
| `[[folder/Note]]` | Explicit Vault-root-relative path; `.md` inferred when no extension is present |
| `[[./Note]]`, `[[../Note]]` | Relative to the referring note; parent segments normalized before sandbox validation, never above root |
| `[label](../Note%20Name.md)` | CommonMark escaping/entities and reference definitions; URL percent-decoding once; relative to referring note |
| `/folder/Note.md` in a link | Vault-root-relative link syntax, never a host absolute filesystem path |
| `[[#Heading]]`, `[[Note#Parent#Child]]` | Same-file or explicit-file anchor; exact plain heading labels and consecutive ancestry suffix; duplicates remain ambiguous |
| `[[Note#^id]]` | Latin letters, digits and hyphens; block attachment follows the existing structural parser; duplicate IDs ambiguous |
| Wikilink display labels | Display only; pipe escaping in table source is accepted; label does not participate in resolution |
| frontmatter `aliases` | No alias-name expansion or inference that `[[Alias]]` names a particular file |
| `![[...]]`, `![label](...)`, reference images | Embed flag plus the same destination rules; dimensions/display suffix do not change file identity |
| attachments | Existence only; no binary decoding, PDF extraction, media page/time anchor validation or network fetch |
| formatted/entity-containing headings, headings or Markdown links overlapping comments/math, percent-encoded fragment separators, page/time fragments, nested/unclosed wikilinks, custom URI schemes | Unsupported rather than a guessed target |

Frontmatter, CommonMark code/HTML, Obsidian `%%` comments, balanced dollar math
and ordinary external URLs are excluded. Raw HTML links, plugin-generated
references, Canvas/other non-Markdown source contents and rendering-specific
extensions are outside coverage. Unbound Markdown reference labels remain
literal CommonMark text. Known unsupported occurrences are returned; this is not
a promise to discover every plugin's syntax. Markdown parsing precedence is
conservative when wikilinks overlap another link or code span.

Native syntax references: [internal links](https://obsidian.md/help/links),
[aliases](https://obsidian.md/help/aliases), [embeds](https://obsidian.md/help/embeds).
These establish syntax families, not a claim to reproduce undocumented Desktop
resolution choices. `vault_get_document_map` duplicate markers are MCP addresses,
not link fragments.

## Resources, failures and concurrency

The public numeric limits are in `REFERENCE_LIMITS` and the help topic. Entry
counts include entries encountered during directory enumeration; file counts
bound inventoried regular files, including attachments. For incoming queries,
target reads (including the final version recheck) and source reads consume
the same total-byte budget. Matches and uncertainties consume one shared
count/output-byte budget.

A call uses one parser worker, with at most four such workers, 128 MiB old heap,
16 MiB young heap, 4 MiB stack, 10 seconds startup and 2 seconds per parse.
Additional limits: 100,000 AST nodes, 10,000 links/targets per document, 16,384
UTF-16 units per link, eight opaque-region parsing passes, 50,000 visited links
per query, and a 30-second query deadline checked between bounded operations.
Filesystem operations are not forcibly interrupted at the deadline.

Errors never return successful partial arrays. Unsafe query paths are rejected;
unsafe link destinations are marked unsupported without escaping the sandbox.
Detected directory changes fail the inventory/query, and an incoming query's
target is rechecked before returning. Sources retain the exact versions observed
during safe reads, including when a later edit changes the file. These checks
do not create a multi-file transaction or prevent a change after verification.

`mdast-util-from-markdown` 2.0.2 is the only new direct dependency. Its positioned
CommonMark tree distinguishes links from code and provides exact source spans;
the existing `markdown-patch` model does not expose links. Reusing that model for
heading hierarchy/block attachment preserves the established structural boundary.
Obsidian wikilink extraction and resolution remain in `src/core/reference`.

Search-result locators and link-repair preview/apply are not part of this tool.
