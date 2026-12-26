# Local REST 5.3.1 compatibility

The compatibility reference is
**Local REST 5.3.1**, annotated tag object
`7779963db3dfdf1e95f5a23d8475b86393973615`, peeled commit
`17a9cfd9ff5dd0156b694bf9b13ab36c786b29da`. No moving branch is the reference.

Primary sources at that immutable commit:

- [MCP registrations and text guards](https://github.com/coddingtonbear/obsidian-local-rest-api/blob/17a9cfd9ff5dd0156b694bf9b13ab36c786b29da/src/mcpHandler.ts)
- [Vault operations and NoteJson/JsonLogic semantics](https://github.com/coddingtonbear/obsidian-local-rest-api/blob/17a9cfd9ff5dd0156b694bf9b13ab36c786b29da/src/vaultOperations.ts)
- [Version metadata](https://github.com/coddingtonbear/obsidian-local-rest-api/blob/17a9cfd9ff5dd0156b694bf9b13ab36c786b29da/package.json)
- [Dependency lock](https://github.com/coddingtonbear/obsidian-local-rest-api/blob/17a9cfd9ff5dd0156b694bf9b13ab36c786b29da/package-lock.json)

## Public tool table

This table covers twelve text/discovery/mutation tools: five read tools and seven
mutations through the shared store, including the `vault_replace_text` and
`vault_insert_heading` extensions.
An embedded read-only composition
can omit the store. No metadata policy module or external staging setup is required.
The additional `obsidian_help` tool serves static README topics only; it is a
server documentation extension with no Vault access, outside this parity table.
The `vault_read_binary` extension is documented in the README and
[deployment integration guide](binary-read-integration.md); `reference_query`
has its own [bounded reference contract](reference-query.md). Stock stdio exposes
15 tools including these extensions and `obsidian_help`.

| Tool | Pinned Local REST contract | Filesystem implementation / deliberate boundary |
| --- | --- | --- |
| `vault_list` | Optional directory `path`; `{files: string[]}` with `/` on directory names | Same names and shape; accepts a directory suffix. Sorted, bounded, complete-or-error. Includes real empty directories; omits symlinks, special and protected entries. A nonexistent directory is an error. |
| `vault_read` | Full NoteJson, or `targetType` + `target`, optional `scope` | Full filesystem-supported NoteJson plus exact-byte version and versionGuard. Targeted result uses `{path,version,versionGuard,result}`. The `startLine` and inclusive `endLine` extension uses the same envelope for raw source lines. |
| `vault_get_document_map` | Nested `headings`, ordered `blocks`, `frontmatterFields`, `version` | Uses the pinned parser/projection, including duplicate addresses and setext headings. Adds path and versionGuard; replaces the six-hex parser hash with exact-byte SHA-256. The obsolete ATX-only parser is removed. |
| `vault_write` | `path`, text `content`; creates parents and unconditionally overwrites | Implemented through the shared commit layer. Existing files require `ifMatch` or `ifMatchGuard`; no force bypass. Missing files reject a supplied token. |
| `vault_append` | `path`, text `content`; creates missing file; existing content receives LF first unless it ends in LF | Implemented through the shared commit layer, including the existing-empty-file LF case. Existing files require `ifMatch` or `ifMatchGuard`; no transparent retries. |
| `vault_patch` | One generic instruction with operation, scope, target and one payload carrier | Generic preparation plus shared atomic commit, required `ifMatch` or `ifMatchGuard`, no retries. Frontmatter operation table below is covered by fixtures. Never a specialized metadata tool. |
| `vault_replace_text` | No pinned counterpart; independent server extension | `path`, `oldText`, `newText` and exactly one of `ifMatch` or `ifMatchGuard`. Whole-file literal, case-sensitive replacement of a unique nonempty old string in an existing text file; shared atomic commit and text limits, no parser or automatic retry. |
| `vault_insert_heading` | No pinned counterpart; independent server extension | Exact parent/placement plus title and relative-heading body; server re-levels a subtree, checks that existing structure is unchanged, and uses the shared versioned atomic commit. See the tool manual for rejected boundary cases. |
| `search_query` | JsonLogic evaluated against each Markdown NoteJson; retains the truthy result | Core entries keep `filename`, `result`, `version` and `versionGuard`. Optional `matches` and `moreLines` extend direct literal searches. MCP defaults to `{results:[...]}`. Explicit `invalidDocuments: "report"` adds the bounded completeness report described below. |
| `tag_list` | `{tags:[{name,count}]}`; names omit `#`, nested parents included | Same shape; shares parsed properties with NoteJson. Existing conservative inline lexer, deterministic case folding and per-file counts remain filesystem approximations of the Desktop cache. |
| `vault_move` | `path`, `destination`, optional `allowOverwrite` (false); `{message:"OK",oldPath,newPath}`; Desktop link/history updates | Default file calls retain names, normalization, parent creation, overwrite flag and receipt, with optional source guards. Directory moves add preview and confirmation. Explicit `updateLinks` adds confirmed Wikilink path repair. Desktop history is unavailable. Same-filesystem only. Details follow below. |
| `vault_delete` | `path`, optional `permanent` (false); `{message:"OK"}`; Desktop trash preference | Same names/default and permanent option. Default uses Vault-local `.trash`, without Desktop preference lookup. Adds path/permanent and recoverable trashPath receipt. Optional `ifMatch` or `ifMatchGuard`. Regular files only; directory gap described below. |

Binary reads and reference queries extend the surface without changing these
text/mutation contracts. `search_simple` and Desktop/UI/event tools are not
exposed by this server.

## Exact text replacement extension

`vault_replace_text` requires all four fields and rejects extra fields. It
counts overlapping occurrences as separate matches. A missing match returns
`vault_mutation.text_not_found` with `matchCount: 0` and an optional bounded
`difference` showing one likely character error. Multiple matches return
`vault_mutation.ambiguous_text` with `matchCountAtLeast: 2` and no excerpts.
Expand the old string with surrounding
original text until it identifies one location. An empty new string deletes
the match; equal strings return `vault_mutation.no_change` without writing.
Replacement text is literal, including `$&` and `$1`.

The UTF-8 byte lengths of `oldText` and `newText` together must not exceed
4 MiB. Old and resulting documents independently obey the store's configured
text budget, default 4 MiB and hard maximum 64 MiB. Matching and replacement
apply no BOM, newline or Unicode normalization; unmatched bytes are preserved.
There is no target scope, occurrence index, replace-all, regular expression,
fuzzy matching or batch input.

The recommended source is an unchanged slice from `vault_read`, using whole-file
`content` or a line range's `result` with that response's `version`. Targeted heading
reads normalize levels and are not guaranteed to return an exact source slice.
Replacement does not run the Markdown parser, but whole-file `vault_read`
still parses frontmatter and may reject malformed or unsupported YAML. This
extension does not establish a malformed-YAML recovery workflow.

## Targeted read table

`targetType` and `target` are paired; `scope` requires a target. Heading targets
are arrays of texts along the containment path. Like upstream, a JSON-encoded
string-array is accepted for clients that stringify the argument. As a server
extension, other heading strings name an exact raw label unique across the
document; ambiguity returns candidate full paths instead of picking a match.
Array paths, including one-element paths and root `[]`, remain exact. Patch
targets do not inherit the shorthand. Block and property targets are strings.
Default scope is `content`. Duplicate map keys must be copied without reconstruction.

| Target | `content` | `marker` | `markerAndContent` |
| --- | --- | --- | --- |
| heading | Body, with heading levels relative to the target | Raw heading label | Whole subtree with levels relative to its parent |
| block | Block text | Bare block ID | Text plus ID span |
| frontmatter | Parsed JSON value | Property name | One-property JSON object |

A targeted response contains no full note body. Both full and targeted reads
use one bounded strict read and its exact-byte version. BOM is retained in full
text; parser wrappers omit it only while locating structure. Source bytes are
never normalized by the reader.

## NoteJson and query table

| Field / behavior | Filesystem implementation |
| --- | --- |
| `path`, `content` | Canonical relative path and complete strict UTF-8 text |
| `frontmatter` | YAML mapping converted to finite JSON, including nested arrays/objects |
| `tags` | String entries from the `tags` property plus direct inline tags, deduplicated with source spelling, without nested-parent expansion |
| `stat.ctime` | Filesystem birth time in milliseconds; zero when unavailable from the filesystem |
| `stat.mtime`, `stat.size` | File-handle modification time and exact byte length |
| `links`, `backlinks`, `unresolvedLinks` | Unavailable at the NoteJson root; absent from notes and explicitly rejected in queries, including computed access. Same-named properties in frontmatter/collection scope remain ordinary data. No fabricated empty link graph. |
| `var`, comparisons, coercion, missing/defaults, `if`, logical/collection/arithmetic/string operators | Pinned `json-logic-js` behavior; result values are not coerced to booleans |
| `glob` | Pinned `glob-to-regexp` with upstream default options: `*` crosses `/`, `?` is literal, case sensitive |
| `regexp` | JavaScript regexp, in a bounded worker |
| Result inclusion | Upstream filter: null/undefined, false, zero, empty string, empty array and empty object are omitted |
| Prototype traversal and `log` | Rejected / own-property lookup only; queries cannot access JS prototypes or write protocol stdout |

Queries are validated before traversal. Bounds are 16 KiB serialized input,
64 operator nodes, eight operator levels, 1,024 UTF-16 units per evaluated
literal string, and finite JSON values. Each invocation owns a worker with a
10-second startup bound, 2-second per-note evaluation bound, 128 MiB old-space
and 16 MiB young-space limits. At most four query workers are active. Every
worker is released on success or failure. Results have a fixed 4 MiB bound for
each evaluated value and aggregate accounting, including serialized excerpts,
conservative per-result overhead and any invalid-document report. The outer
MCP envelope and additional escaping of a Text block are separate. Overflow
returns `search_query.budget_exceeded` with
`budget: "maxOutputBytes"`; this is not a configurable input parameter. Crossing
a bound fails the invocation without partial output.

Both search profiles and version modes accept optional
`invalidDocuments: "report"`. Omission retains the existing successful shape
and stops at the first conversion failure. Report mode skips a whole note only
for `invalid_frontmatter` or `unsupported_yaml`, charging its file and source
bytes to the scan budgets. It returns `results` plus
`report: {complete, evaluated, skipped, details, detailsTruncated}` even when
no notes were skipped. `complete` means no skipped notes, `evaluated` includes
valid nonmatches, and `skipped` is the total skipped note count. `details`
contains the first 20 skipped notes in scan order, each with a basename
including extension and one of the two reason codes. Duplicate basenames are
counted and listed separately. `detailsTruncated` means some skipped notes
are omitted from the details. These filenames identify notes for the user
without disclosing directories, properties or source text.

Empty results concern only evaluated notes. With no evaluated notes and a
positive skipped count, every scanned note was skipped and query outcomes
are unknown. The report and results share the fixed output budget. Source,
traversal, evaluation and budget failures still fail the entire invocation
without partial output. `tag_list` retains complete-or-error behavior.

JsonLogic recognizes a single-key object as an operator expression. Multi-key
objects remain literal data; `{"a":1,"b":2}` returns that truthy object for every
evaluated note. Use `and` or `or` to combine conditions.

Only a top-level `in` with a nonblank, single-line string literal and direct
`content` variable adds matching lines. The worker checks for exact occurrences
after the BOM and frontmatter in the same source. It keeps the first three
distinct matching lines and marks additional lines with `moreLines: true`.
Line numbers start at one and count CRLF, LF and CR. Each `text` omits the
line ending and is clipped around the first hit to at most 120 UTF-16 units
without splitting surrogate pairs. Clipped entries set `truncated: true`.
The original result still includes notes matching only in frontmatter.

Embedding hosts can pass `wholeVaultPreviewExclusions` to `searchVaultQuery`
as an array of canonical Vault-relative file or directory paths. This
host-only setting defaults to an empty list. Paths match themselves and
descendants at segment boundaries after NFC normalization and lowercasing.
When `scope` is omitted or is a recursive root scan, the worker skips excerpt
generation and its output charge for these paths. All files still count
toward scan and result limits. This only controls automatic previews.
Explicit expression results, including requests for content, are unchanged.

`searchVaultQuery` and `SearchQueryUseCase` retain their array return contract.
Embedding hosts should forward search options unchanged to `searchVaultQuery`,
optionally adding `wholeVaultPreviewExclusions`. For an explicit report
request, MCP supplies `onInvalidDocumentsReport(report)` through those options.
Core invokes it only after the scan and output-budget checks succeed. A host
that does not support or forward this callback cannot return a successful
report request.

Scan defaults / maxima remain 20,000 / 200,000 entries, 5,000 / 50,000 Markdown
files, 4 / 64 MiB per file and 64 MiB / 1 GiB total source bytes. Query results
default to 500, maximum 10,000. Tag results default to 5,000, maximum 50,000.
Each source has an independent exact-byte version; scans are not whole-Vault
transactions and do not create an index.

The filesystem evaluator always supplies the actual content from its safe read,
including for computed `var` access. It does not reproduce upstream's optimization
that empties `content` unless the serialized query contains the literal word.

The parser rejects malformed/non-mapping YAML, aliases, anchors, explicit
tags, complex keys, duplicate keys and non-JSON values. Search applies the
default failure or explicit report policy described above. This bounds
expansion and avoids disagreement between metadata parsing and the upstream
structural parser. `...` can terminate full-read metadata. Structured targeting
requires the upstream `---` delimiter. Inline Markdown tags remain a
conservative subset of Obsidian's private parser behavior.

## Generic frontmatter patch table

All these cases use `targetType: "frontmatter"`, a string `target`, and required
`ifMatch` or `ifMatchGuard`. `scope` defaults to `content`. Validation and operation semantics
come from the pinned generic patch schema/engine. Preparation never writes a
file or retries a stale version. Payload JSON is bounded to 4 MiB.

| Scope | Operation | Carrier / effect |
| --- | --- | --- |
| content | replace | `value`: replace the property value |
| content | prepend / append | `value`: list concatenation, object merge or string concatenation in the requested order |
| content | delete | No carrier: retain key with null value |
| marker | replace | `content`: rename key; collisions fail |
| markerAndContent | replace | `value`: replace the anchor property's value |
| markerAndContent | prepend / append | `value` object: insert new properties before/after the anchor; collisions fail |
| markerAndContent | delete | No carrier: remove the property |
| other cells / multiple carriers / unknown fields | any | Rejected |

`createTargetIfMissing` follows upstream's cell rules; a missing property is
not implicitly created. `rejectIfContentPreexists` has upstream's text-only
meaning, not an invented frontmatter deduplication rule. There are no automatic
retries. Property edits preserve untouched property text, comments, body, BOM
and CRLF. The upstream semantic result is checked against the source-preserving
edit before returning it. Top-level flow mappings and prototype-named property
edits are refused instead of risking unrelated changes. Non-addressed comments
and an empty YAML block may remain after removal of the last property.

## Shared path and text policy

`VaultPathSandbox.parse/resolve` is the access policy entry point. Absolute
paths, parent traversal, noncanonical separators, Windows reserved names,
malformed Unicode, symlinks, physical escape and replacement of the original
Vault root are rejected. Dot-prefixed path components (including `.obsidian`,
`.git`, `.trash` and Sync state) are protected. Embedders can add protected
internal-state subtrees with `VaultPathSandbox.create(root, {protectedPaths: [...]})`; comparisons
use NFC and case folding. Discovery consults the same policy and omits protected
entries before reading/traversing them; they still consume traversal budgets.

Text reads and prepared edits reject NUL, malformed UTF-8/Unicode, and known
binary extensions. MIME families match the reference with an explicit
uncompressed `.svg` exception. Office/database/executable containers are also
blocked; unknown extensions must still pass strict decoding and NUL checks.

The resolver remains a policy/preflight primitive. `VaultMutationStore` composes
it with the commit sequence below. Mutation resolution also refuses existing
case/NFC aliases and hard-linked targets. Temporary files live on the target filesystem.
Use the exact case and Unicode spelling returned by `vault_list` when mutating
an existing path. Alternate spellings are refused even on a filesystem that
resolves them to the same file; this conservative rule also prevents collisions
on filesystems where those spellings identify distinct files.

## Shared lightweight mutation flow

1. Lock by physical Vault root and NFC/case-folded relative path across stores
   in the same process. Different paths can progress independently.
2. Safely read exact existing bytes and check full SHA-256 `ifMatch` or fixed
   16-hex `ifMatchGuard`. Existing write/append and every patch/exact replacement
   require exactly one. Pin the full observed hash after admission. Missing-file creation rejects a
   supplied token. Validate the new text and byte limit before filesystem edits.
3. Create missing parent directories one checked component at a time. Write a
   complete, exclusively created `.obsidian-mcp-<random>.tmp` beside the target.
   File/directory creation uses normal OS defaults and inheritance. There are no
   ownership/mode/ACL preparation hooks or chown/chmod/setfacl calls.
4. Fsync the temporary file, close it, and revalidate parent identities, complete
   path policy, temporary identity, target metadata and exact-byte version.
   Detected changes abort; mutations are never transparently retried.
5. Existing targets use one native rename/replace. New targets use atomic
   same-filesystem hard-link publication plus temp-name cleanup: Node has no
   rename NOREPLACE flag, and a concurrent create must not be overwritten.
   There is no copy fallback, destination unlink or publication retry.
6. Clean exact failed temp artifacts only after parent/file identity checks.
   A moved/replaced parent is never followed for cleanup. If cleanup cannot be
   completed, report it rather than deleting an unknown file. Empty new parent
   directories may remain. There is no recursive rollback or startup sweeper.

The hidden temporary names are protected by the common path policy, including
direct reads/mutations and list/query/tag discovery. A write failure before
publication retains the original note. Success retains Local REST's
`message: "OK"`, adding path, SHA-256 version, versionGuard, `beforeSizeBytes`, `sizeBytes`
and `created`, plus any warnings. `beforeSizeBytes` measures the original file;
`sizeBytes` measures the saved file. Both are UTF-8 byte counts. Missing and
empty files both have `beforeSizeBytes: 0`; `created` distinguishes them.
Exact replacement also returns `replacementCount: 1`. Heading insertion adds
`headingPath` and `headingLevel` from the verified resulting document model,
identifying the new section's canonical address and actual depth in the returned
version. Callers can check that placement against their intent. Other mutation
receipts do not report structural placement; no receipt includes a full map,
diff or note body. If a new note was published but its
extra hidden hard-link name could not be removed, return success with
`temporary_cleanup_failed`; do not misreport an unsaved append and invite retry.

There is no parent-directory fsync, durability-mode receipt, metadata-policy
loader or separate staging-root requirement. One pre-publication file fsync is
kept because it is a simple failure point before replacement; v1 does not claim
crash-consistent directory durability. The default stdio entry needs only the
Vault root and wires all six mutations through this store.

## Move and delete filesystem deltas

File move captures the normalized source/destination and reserves both paths
together in this process. It creates checked destination parents, revalidates
both paths and snapshots, then renames when `allowOverwrite: true`. It never
unlinks an existing destination first. With the default false flag, Node's lack
of rename-NOREPLACE requires hard-link publication followed by source unlink.
The destination cannot be clobbered by that publication; both names briefly
exist. Source unlink failure rolls back only the newly created destination link,
after verifying source and destination identities. Unsafe/failed cleanup returns
`source_cleanup_failed` with both relative paths; callers must inspect them
before retrying. Default file moves keep links unchanged. There is no copy
fallback, automatic retry or Desktop history integration. An identical path
is the upstream no-op even if missing. A supplied `ifMatch` or `ifMatchGuard`
still requires an existing matching file.

Recoverable delete reserves a unique `.trash/<timestamp-UUID>/` directory, then
revalidates and renames the file into it. This is Vault-local trash, independent
of Desktop settings. The compact receipt gives the recovery path; normal tools
cannot access protected trash. A failed operation removes its own empty trash
reservation where safe; an empty protected reservation may remain if cleanup
is denied. `permanent: true` uses checked unlink. Trash failure or cross-device
rename never falls back to permanent deletion or copying.

File move and delete accept attachments without text decoding. Without
`updateLinks`, optional `ifMatch` or `ifMatchGuard` hashes exact bytes with a
64 MiB cap. Omission retains upstream current-path behavior without a content
read or size cap. Every operation rejects symlinks,
protected paths and additional hard links.
Upstream move requires a TFile; upstream recoverable delete's implementation can
also accept a TFolder despite its file-oriented public description. This server
adds a separate [directory preview and confirmation](directory-moves.md)
within `vault_move`. It never merges trees or deletes directories recursively.

Optional `updateLinks: true` extends file and directory moves with a complete
visible scan, preview and same-connection confirmation. Files return `PREVIEW`
on the first request and accept the same parameters plus `confirmationToken`
on the second. Directory requests also retain `directory: "preview"` and
`"confirm"`, with `updateLinks: true` on both. `allowOverwrite: true` and
incomplete scans are refused. Confirmation rebuilds and hashes the plan.
Managed file moves still require a complete source read.

Only reliable Wikilink and embed paths are repaired. Aliases, heading and block
fragments, and other text stay unchanged. Unique short names that still reach
the intended file, Markdown links, unsupported syntax and originally protected
paths stay unchanged. Each note is version-checked and its original bytes
are backed up. Visible `linkUpdates.notes` and `links` are planned counts in
preview and successful counts on confirmation. `skipped` counts parsed links
needing repair that cannot be changed safely or under the host's policy.
Confirmed `linkUpdates.failedNotes` counts note writes that failed after movement.
Movement and repairs are
not a multi-file transaction, so an already completed move must not be retried.
See the [move contract](directory-moves.md) for coverage and optional host
maintenance of extra isolated directories.

### Short version guard extension

Every successful output carrying `version` also carries `versionGuard`, derived
from that same SHA-256 observation. No-version links and move/delete receipts
remain unversioned. The fixed 16 lowercase hex guard can be copied directly
as `ifMatchGuard`; it is never accepted in the original full `ifMatch` field.
Dual inputs are refused even if both match. Both tool profiles share the
contract, and no parser hash, session cache or lease is involved.

This 64-bit prefix has weaker collision resistance than SHA-256 (random pair
about 2^-64; birthday scale about 2^32 versions), so full `ifMatch` remains the
stronger option. After the initial precondition check, full hashes are used
for every in-flight recheck. Neither token detects identical-content ABA
history or eliminates the existing cross-process check/publication window.

## Deployment permissions and Linux qualification

Deployment filesystem permissions are authoritative for what the MCP process
may read, write and delete. Authorization belongs to the environment's process
identity, groups, ACLs, mounts or container configuration. Generic containment,
symlink and protected-internal checks are separate correctness/security boundaries.

Same-directory temporary creation naturally uses the destination directory's
owner/group/default-ACL settings. MCP neither preserves old per-file ACLs nor
actively reassigns them. Linux validation must check allowed/denied operations
and inheritance for the actual process identity and filesystem. Rename, move
and delete are controlled by directory permissions as well as platform-specific
rules; a file's read-only mode alone does not imply it cannot be renamed or deleted.
Existing files moved or trashed retain their inode metadata. No permissions or
ACLs are changed by the implementation. Permission tests use disposable fixtures.

Native Linux symlink/race, same-filesystem publication and permission-inheritance
behavior needs validation for each deployment's identity and filesystem.
Process-local serialization and a
final version check are not cross-process CAS with arbitrary Sync writes after
that checkpoint. Path revalidation remains mandatory; Node path-based syscalls
do not lock out an adversary renaming writable ancestor directories between
syscalls. The deployment filesystem permissions must provide a trusted directory
namespace. These limits are documented, not replaced with per-write ACL machinery.

## Dependency rationale and verification

Added exact versions match the upstream lock: `markdown-patch` 2.0.0 for one
address/operation grammar, `yaml` 2.9.1 for properties and positioned edits,
`json-logic-js` 2.0.5 for value semantics, `glob-to-regexp` 0.4.1 for its custom
operator, and `mime-types` 2.1.35 for text/binary classification. The updated
lockfile also matches upstream's `marked` 17.0.6 and `mime-db` 1.52.0. No Desktop
runtime, search DB, native mutation dependency or deployment package was added.

Evidence lives in `test/core/local-rest-parity.test.ts`,
`test/core/vault-mutations.test.ts`, `test/core/vault-file-operations.test.ts`, the existing bounded reader/list/scanner
tests, and `test/transport/vault-mcp.test.ts`. Retired
predicate-only and duplicate-text assertions were replaced by parity and
compact-output assertions, not retained as compatibility requirements.
All tests use disposable fixtures. The supported deployment target is Linux;
CI checks Node 22 and 24 on Linux. Windows is an optional local development
environment. Deployment-specific permissions and authentication need separate
validation. For code, dependency, build or test changes, run `npm run check`
once locally; additional platform validation depends on the affected behavior
or release needs. Documentation-only changes need a focused readback.
