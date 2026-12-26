export interface ManagedHelpTopic {
  readonly topic: string;
  readonly kind: "guide" | "tool";
  readonly title: string;
  readonly text: string;
}

function guide(topic: string, title: string, paragraphs: readonly string[]): ManagedHelpTopic {
  return { topic, kind: "guide", title, text: "### " + title + "\n\n" + paragraphs.join("\n\n") };
}
function tool(topic: string, title: string, paragraphs: readonly string[], examples: readonly object[]): ManagedHelpTopic {
  const heading = topic + " — " + title;
  return { topic, kind: "tool", title: heading, text: "## " + heading + "\n\n" + paragraphs.join("\n\n") +
    examples.map(example => "\n\n```json\n" + JSON.stringify(example) + "\n```").join("") };
}
const versions = "For optional version controls and backup recovery, request help topic `versions`.";
const directoryMove = "For a directory, use `vault_move` with `directory: \"preview\"` first. Review the normalized paths, counts, sample paths and `linkImpact`. Then repeat the paths with `directory: \"confirm\"` and the returned `confirmationToken` on this connection within 10 minutes. No individual file reads are required. The destination parent must exist. No directory overwrite, merge or deletion. Links stay unchanged by default.";
const linkMove = "Optional `updateLinks: true` plans Wikilink path repairs. A file's first request returns `PREVIEW`. Repeat its parameters with `confirmationToken` to confirm, while retaining the complete source-read requirement. A directory uses `directory: \"preview\"` and `\"confirm\"` with `updateLinks: true` on both calls. This mode refuses `allowOverwrite: true` and incomplete scans. Confirmation rebuilds the plan and checks its hash before moving.";
const linkMoveResults = "Only reliable `[[...]]` and `![[...]]` paths are repaired. Aliases, heading and block fragments, and other text are preserved. Unique short names that still reach the intended file, Markdown links and unsupported syntax stay unchanged. `linkUpdates` covers visible sources only. Its `notes` and `links` are planned counts in previews and successful counts on confirmation. `skipped` counts parsed Wikilinks needing repair that cannot be changed safely or under the host's policy. Confirmed `linkUpdates.failedNotes` counts note writes that failed after movement. Each changed note is version-checked and backed up. This is not a multi-file transaction. Do not retry an already completed move.";
const scanFrontmatter = "On `vault_semantic.invalid_frontmatter` or `vault_semantic.unsupported_yaml`, the scan stops without partial results. `error.details.filename` gives only the first failing note's filename with its extension. Names can repeat across folders. Report the filename to the user without reading or repairing the note.";
const completeRead = "Read the complete file with `vault_read` on this connection before changing existing content. A targeted read, document map or search result does not establish that review.";
const sourceLimit = "Usually omit `maxBytes`. It limits the entire source file, even for one line or section. The default is 4 MiB, the maximum is 64 MiB (67,108,864 bytes), and 0 admits only empty files. On `vault_read.too_large`, retry with `error.details.observedSizeBytes` as `maxBytes` if it fits the maximum. Larger sources are unsupported.";
const patchReview = "For ordinary calls, read the current file in full on this connection before patching, including property edits. Only pure heading or block `append` and `prepend` with no `within` can skip this step, using `content` or `markerAndContent`. If existing bytes would change, a complete read is still required.";
const headingLevels = "For headings without `within`, input `#` starts one level below the selected heading in `content` (default). In `markerAndContent`, levels are relative to the selected heading's actual parent. With skipped levels, an inserted heading may change nesting.";

/** Managed mode has its own small manuals. Legacy manuals remain generated from the public docs. */
export const MANAGED_HELP_TOPICS: readonly ManagedHelpTopic[] = [
  guide("read", "Finding and reading notes", [
    "Use `vault_list` to find a path and `vault_get_document_map` to discover exact heading paths, block IDs and property names. Copy map keys unchanged into a targeted `vault_read`. One exact, unique heading label is also accepted for reading. An array always means a full path from the document root.",
    "For the complete source line behind a search excerpt, pass its `line` as `startLine` to `vault_read`. Add an inclusive `endLine` for a range. This returns raw text in `result` without recording a complete read.",
    "Read the whole file for context before replacing existing text as a whole, moving or deleting it. The connection remembers a complete read and checks for later changes. A targeted read does not record a complete review. Heading levels in targeted output are relative, so use the map or whole file to check stored nesting.",
    "Use a target or line range to shorten the response. " + sourceLimit,
    "For attachments request `binary`, and for choosing notes request `search`. " + versions,
  ]),
  guide("binary", "Reading attachments", [
    "Use `vault_read_binary` for images and non-PDF attachments. Default `auto` returns a native raster preview or a short-lived protected HTTPS link. Explicit `bytes` transfers complete original bytes within the 4 MiB cap. Download links require the host's link provider.",
    "Only a successful explicit `bytes` call counts as a complete attachment read for a later move or deletion. Previews, links and reference-query results do not record that review. PDF is unsupported in every mode, including resource reads. Use the client's native attachment feature for PDFs. This tool does not perform OCR or document extraction.",
    "Request tool topic `vault_read_binary` for examples and delivery behavior. " + versions,
  ]),
  guide("search", "Searching notes", [
    "Use `search_query` for content, tags and property conditions, `tag_list` for counts, and `reference_query` for link resolution. JsonLogic evaluates the expression against each Markdown note and returns truthy values, which can be booleans or selected data.",
    'For a phrase, try `{"query":{"in":["needle",{"var":"content"}]}}`. This direct literal search may include body lines in `matches`. Frontmatter-only hits and compound queries have no excerpts. Hosts can suppress excerpts on whole-Vault scans.',
    "Set `scope` to limit the scan. A path or glob condition only filters matches and does not reduce scanned files. Scan and result limits fail explicitly without partial success. Search does not establish a complete read for later replacement, move or deletion.",
    "The default stops on invalid frontmatter. Explicit `invalidDocuments: \"report\"` skips only notes with `invalid_frontmatter` or `unsupported_yaml` and adds a completeness report. Check evaluated and skipped counts before interpreting empty results. Request tool topic `search_query` for fields and examples. Guides `tags` and `references` explain their coverage.",
  ]),
  guide("references", "Finding incoming, outgoing and unresolved links", [
    "To check a directory for missing Wikilink files where enabled, pass `direction: \"unresolved\"` with `scope`. Only source notes in that scope are read. This direction defaults to a recursive root inventory of visible filenames. Review the `unresolved` groups and the separate `uncertain` counts.",
    "Where enabled, use `direction: \"outgoing\"` with `source.path` to extract links from one note. To follow one supported Wikilink, pass its `raw` as `link` to `vault_read` with the source path as `sourcePath`.",
    "For incoming references to a file, heading or block target, omit `direction`. `scope` chooses source Markdown bodies. `resolutionScope` chooses the filename inventory and defaults to `scope`. A recursive root inventory is needed to establish global uniqueness for a bare filename.",
    "Inspect confirmed `matches` separately from `uncertain` occurrences. Uncertain links may concern another target. Incoming references outside the declared source scope remain unknown, and the result is not an atomic Vault snapshot. The query does not repair links or record a complete read.",
    "Request the tool topic for target syntax and examples, then use `vault_read` to inspect a selected source.",
  ]),
  guide("tags", "Listing tags", [
    "Use `tag_list` for tag names and per-file counts. Repeated occurrences in one note count once. A note tagged `a/b` contributes to `a/b` and parent `a`. Note reads and searches expose direct tags.",
    "Tags come from frontmatter and inline hashtags. Inline recognition can differ from Obsidian Desktop. Parsing, scan and tag limits fail explicitly. Use `search_query` when you need the notes themselves or property conditions.",
  ]),
  guide("patch", "Patching headings and properties", [
    "Use `vault_get_document_map` for exact target keys. " + patchReview,
    "Choose `scope` to edit content, a marker, the whole section or its parent relationship. `within` selects a direct body block by index. " + headingLevels,
    "Replacing a section with child headings requires `allowSubtreeReplacement: true`. To retain those children, edit the intended body block. Use typed `value` for frontmatter and `destination` for a heading move. `vault_insert_heading` adds a subtree at an exact parent and placement.",
    "After structural edits, inspect the map or complete file to confirm nesting. Request tool topics for examples. " + versions,
  ]),
  guide("write", "Writing, appending and replacing text", [
    "Use `vault_write` to create or replace a whole text file, `vault_append` for its end, `vault_replace_text` for one exact original fragment, `vault_patch` for a heading, block or property, and `vault_insert_heading` for a new subtree.",
    "Append, unique literal replacement and pure insertions operate on current content. Consecutive small edits need no copied version fields. Include enough original context to identify the intended fragment or heading. Replacements of a whole file or section, positional edits, file moves and deletions require a complete read on this connection.",
    "On a conflict, reread and review the current content before another attempt. A successful saved-note cleanup warning means the write completed, so repeating an append would duplicate it. Receipts report before/after byte sizes, and heading insertion returns its actual `headingPath` and `headingLevel`.",
    "Previous bytes are retained for 30 days when existing content is overwritten or deleted. Pure additions do not need a backup. " + versions,
  ]),
  guide("paths", "Paths and file limits", [
    "Paths are Vault-relative and use `/`. Absolute paths, parent traversal, symbolic-link traversal and Vault escape are rejected. Protected internal paths are omitted from discovery and refused by direct tools. The empty string means root only for inputs that explicitly support it, including directory listings and scan scopes.",
    "Text operations require valid UTF-8 text without NUL or binary extensions. Text outside the requested edit retains its existing BOM and newlines. Only `vault_read` and `vault_get_document_map` accept `maxBytes`. " + sourceLimit,
    "Writes have a separate host-configured text limit (4 MiB by default, up to 64 MiB). Raising a read limit does not raise the write limit. Tools may also limit input, scan or output sizes.",
    "Filesystem permissions remain authoritative. A remembered read does not lock files against external writers. Request the relevant tool topic for limits and recovery.",
  ]),
  guide("files", "Moving and deleting files", [
    "For a single file, read the source in full on this connection before `vault_move` or `vault_delete`. For non-PDF attachments up to 4 MiB, use `vault_read_binary` with `as: \"bytes\"`. Previews and links do not record a complete read. An overwriting move also requires reading the existing destination in full and setting `allowOverwrite`.",
    "Default moves preserve the source bytes and leave links unchanged. Desktop history stays unchanged. A replaced destination is backed up. Deletion uses Vault `.trash` by default, while `permanent: true` bypasses trash. Both deletion modes retain a separate 30-day backup.",
    directoryMove,
    linkMove,
    linkMoveResults,
    "Files with additional hard links are refused. Move has no cross-filesystem copy fallback, and failed trash delivery does not fall back to permanent deletion. Inspect link impact with `reference_query` when needed. " + versions,
  ]),
  guide("versions", "Automatic edit checks and 30-day backups", [
    "Ordinary calls omit version fields. A whole note returned by `vault_read` (by path or Wikilink) records the final path. Explicit `vault_read_binary` calls with `as` set to `bytes` also record complete reads. Targeted reads, maps, searches, references, previews and download links do not. A shared connection has one latest recorded read per path, so coordinate full replacements across its windows.",
    "Append, unique literal replacement and pure insertion use current content and can continue without rereading after each small change. Read the complete current file before the next operation that relies on reviewed content. A successful change clears the prior recorded read, and a restart or missing read also requires a fresh complete read. On conflict, compare the current file with your intended change before trying again.",
    "Advanced clients only. The following inputs are hidden from the advertised tool schema in both standard and Text profiles. Use them only if your client and host pass unlisted arguments through. Otherwise use the ordinary complete-read workflow above.",
    "Use `includeVersion: true` with `vault_read` (including targets and lines), `vault_get_document_map`, `search_query`, `reference_query` or `vault_read_binary` to request available `version` and `versionGuard` fields. These describe whole source files. A partial read still does not record a complete review. A link may have no version.",
    "The same option returns the saved version on `vault_write`, `vault_append`, `vault_replace_text`, `vault_patch` and `vault_insert_heading`. The server also accepts it on `vault_move` and `vault_delete`, whose receipts contain no versions.",
    "A supplied `ifMatch` or `ifMatchGuard` takes priority over the connection's recorded source read. `ifMatch` takes the full returned `version`, and `ifMatchGuard` takes the returned `versionGuard`. Supply one, never both. Copy from the exact observation you intend to protect. Explicit checks also apply to small edits that ordinarily use current content. An overwriting move still requires a recorded complete read of its destination.",
    "A client with an exact source version can guard a move or deletion up to 64 MiB, independently of the 4 MiB attachment delivery limit. A raster preview can carry the original file's version without recording a complete read. PDF delivery remains unsupported.",
    "Before existing bytes are overwritten or deleted, the server saves them in protected `.obsidian-mcp-backups/` for 30 days from that save. Replacing a move destination also saves its old bytes. Appends and pure insertions do not save a copy. Expired copies are cleaned up automatically. `permanent: true` skips `.trash` while retaining this backup.",
    "Backup failure stops an overwrite or deletion. Backup recovery requires filesystem access to the protected directory. Its records contain a metadata line followed by the exact original bytes. Review the chosen path and contents before restoring them.",
  ]),
  tool("obsidian_help", "Discover guides and tool manuals", [
    "Omit `topic` for the guide index and tools registered on this endpoint. Supply an exact guide or tool name for its manual. Manuals remain readable when a tool is unavailable, with an availability notice and any registered counterpart.",
    "Use `versions` for edit checks, advanced inputs and backups. Help reads no Vault files and records no acknowledgements. Unknown topics return `obsidian_help.unknown_topic` with the current index.",
  ], [{}, { topic: "versions" }]),
  tool("vault_list", "List one Vault directory", [
    "List immediate child names without recursion. Omit `path` or use an empty string for root. `/` and `.` are not root aliases. Directory names end in `/` and results are relative to the requested directory.",
    "`maxEntries` defaults to 1,000 and may be 1–10,000. Protected paths, symlinks and special files are omitted. Overflow fails without truncation. For a changed or missing directory, inspect its parent before another call. Use `search_query` to scan note contents.",
  ], [{}, { path: "projects/", maxEntries: 2000 }]),
  tool("vault_read", "Read a file, source lines or a semantic target", [
    "Supply just `path` to read a whole UTF-8 file and record it for later reviewed edits on this connection. A semantic target or line range shortens the response without creating or refreshing that record.",
    "Where enabled, use `link` instead of `path` to follow one Markdown Wikilink such as `[[notes/Plan#Review|decision]]` or `[[notes/Plan#^item-1]]`. Supply `sourcePath` for `[[#Review]]` or `[[./Plan]]`. Omit line and target fields. Only a whole-note result records review at the resolved path. Missing or ambiguous anchors fail. For short-name ambiguity or inventory limits, supply the full Vault-relative path inside the link.",
    sourceLimit,
    "Set `startLine` to read one physical line, or add `endLine` to include all lines through that number. Count from 1 including frontmatter and blank lines. A final newline adds no extra line. Invalid ranges fail without clipping. The raw `result` keeps a leading BOM on line 1 and original internal line breaks, excluding the last selected line ending. Line reads skip Markdown parsing and never record a complete read. Do not combine them with `targetType`, `target` or `scope`.",
    "For a semantic `result` pair `targetType` with `target`. Heading arrays are full map paths, a heading string must be an exact unique label, and block IDs omit `^`. Frontmatter returns the typed property value by default. Heading levels are relative to the target in `content` (default) and to its parent in `markerAndContent`. Copy literal text from a line or whole-file read.",
    versions,
  ], [{ path: "notes/example.md" }, { path: "notes/example.md", targetType: "heading", target: ["Guide", "Setup"] },
    { path: "notes/example.md", startLine: 35, endLine: 40 }]),
  tool("vault_get_document_map", "Discover exact semantic targets", [
    "Return heading paths, block IDs and frontmatter property names. Copy keys unchanged into reads or patches, including duplicate-heading suffixes. A map does not record a complete review before an edit.",
    sourceLimit,
    "`maxHeadings` caps the map. Errors fail without partial output. Use `vault_read` for the current text. " + versions,
  ], [{ path: "notes/example.md" }]),
  tool("search_query", "Select Markdown notes with JsonLogic", [
    "Evaluate `query` against `path`, `content`, `tags`, `frontmatter` and `stat`. Each result has `filename` and the truthy expression `result`. Use `var` to select data and `and` or `or` to combine conditions. Search does not record a complete read for editing.",
    "The first example searches all source text, including frontmatter. Only a direct `in` search for a nonblank single-line literal in `content` adds `matches` for body hits. Each `line` counts from 1 including frontmatter. Each `text` is original text without the line ending. Long lines show up to 120 UTF-16 units around the first hit with `truncated: true`. Each file shows up to three distinct lines and sets `moreLines: true` when more match.",
    "The host can hide automatic excerpts for selected paths on whole-Vault searches (omitted `scope` or recursive root). Set `scope.directory` to a folder and choose `scope.recursive` to search it with excerpts. Explicit `result` values stay unchanged. Path/glob predicates only filter results. Exceeding `maxResults` or the shared 4 MiB output budget for results, escaped excerpts and any report fails the query without partial results.",
    "By default, success returns only `results`. " + scanFrontmatter,
    "Explicit `invalidDocuments: \"report\"` skips whole notes only for `invalid_frontmatter` or `unsupported_yaml` during conversion. Skipped files and bytes still count toward scan budgets. Reading, traversal, evaluation and budget failures still fail the whole query. `tag_list` does not accept this option.",
    "Report mode always returns `results` and `report` on success. `report.complete` is true when `skipped` is zero. `evaluated` includes nonmatches. Empty results apply only to evaluated notes. With `evaluated: 0` and a positive `skipped` count, every note was skipped. An empty scope has both counts at zero.",
    "`details` lists the first 20 skipped notes in scan order, each with only `filename` (basename with extension) and `reason` (one of the two codes above). Repeated names count separately. `detailsTruncated` is true when `skipped` exceeds the number listed. Give these names to the user without reading or repairing the notes.",
    versions,
  ], [{ query: { in: ["needle", { var: "content" }] } },
    { query: { "==": [{ var: "frontmatter.status" }, "draft"] } },
    { scope: { directory: "projects", recursive: true }, invalidDocuments: "report", query: { and: [{ in: ["needle", { var: "content" }] }, { "==": [{ var: "frontmatter.status" }, "draft"] }] } }]),
  tool("tag_list", "List tags and per-file counts", [
    "Return `tags` entries with `name` without `#` and `count`. Each file counts once per tag, and nested parent tags are included. Reads and searches expose direct tags.",
    "Scan limits and `maxTags` fail explicitly without partial success. Inline recognition can differ from Obsidian Desktop. Use `search_query` to find matching notes.",
    scanFrontmatter,
  ], [{}]),
  tool("reference_query", "Find incoming, outgoing and unresolved links", [
    "Where enabled, use `direction: \"unresolved\"` with an explicit `scope` and omit `source` and `target`. Only Markdown sources in that scope are read. Use `{directory:\"\",recursive:true}` for all sources. This direction defaults `resolutionScope` to all visible filenames including attachments.",
    "Each `unresolved` group has a normalized `target`, `kind` (path or basename), `count` and `sources` with path, one-based line and UTF-16 column, and embed flag. `total` counts missing occurrences. `uncertain` counts ambiguous, unknown and unsupported cases separately. Narrow inventories, extra host protections and symlinks can leave missing short names unknown.",
    "Check file existence only for Wikilinks and embeds. Display labels do not change targets. Headings, blocks, CommonMark links, frontmatter, comments and code examples are outside this check. `maxResults` limits missing occurrences before grouping (default 1,000, maximum 10,000). `maxOutputBytes` limits the full result including versions (default 1 MiB, maximum 4 MiB).",
    "For outgoing mentions, where enabled, supply `direction: \"outgoing\"` and `source.path`. The `links` list preserves raw text and positions, including repeats. Only the source is read. Destinations are unverified. Pass one supported Wikilink's `raw` as `link` to `vault_read`, with `source.path` as `sourcePath`.",
    "For incoming links omit `direction` and `source`. Supply source `scope` and a `target` with `path` plus an optional exact heading array or block ID. Do not combine heading and block. `resolutionScope` defaults to `scope` and controls the filename inventory used to resolve links.",
    "Results separate confirmed `matches` from `uncertain` occurrences. Each occurrence includes source path, original `raw` text and UTF-16 offsets, with one-based line and column. Coverage is limited to the declared scopes and supported syntax. Outside-scope incoming links remain unknown. A query does not record complete reads or change links.",
    "Limits fail explicitly without partial success. Inspect a source with `vault_read` before editing. " + versions,
  ], [{ scope: { directory: "projects", recursive: true }, target: { path: "notes/example.md" }, resolutionScope: { directory: "", recursive: true } },
    { direction: "outgoing", source: { path: "projects/Plan.md" } },
    { direction: "unresolved", scope: { directory: "projects", recursive: true } }]),
  tool("vault_write", "Create or replace a text file", [
    "Supply literal UTF-8 `content`. Missing parent directories are created. Creating a new file needs no prior read. " + completeRead,
    "The server checks the remembered read before replacing an existing file and retains its previous bytes for 30 days. On conflict, reread and reconcile. The receipt includes `created`, `beforeSizeBytes` and saved `sizeBytes`. " + versions,
  ], [{ path: "notes/example.md", content: "# Example\n\nReady.\n" }]),
  tool("vault_append", "Append literal text", [
    "Append `content` to the current file without a prior read. A missing file is created with its parents. If an existing file lacks a final LF, an LF is added before the new text.",
    "The receipt reports before/after sizes. An append is not idempotent, so inspect a successful warning or uncertain outcome before repeating it. " + versions,
  ], [{ path: "notes/example.md", content: "\nA new update.\n" }]),
  tool("vault_replace_text", "Replace one unique literal fragment", [
    "Find `oldText` exactly once in the current UTF-8 file and replace it with literal `newText`. Matching is case-sensitive. Include enough unchanged surrounding context to identify the intended passage. Empty `newText` deletes the fragment.",
    "No match returns `vault_mutation.text_not_found`. For one likely missing, extra or mistyped character, `error.details.difference` may show the line, column and short `provided` and `actual` excerpts. Check the current source with `vault_read` and `startLine` before correcting the request. Uncertain cases omit the hint. Hints never trigger a write or retry.",
    "Multiple matches return `vault_mutation.ambiguous_text`. Overlapping matches also count. There is no regex, occurrence index or replace-all mode. Other text remains unchanged and overwritten bytes are backed up. The receipt reports `replacementCount: 1`. " + versions,
  ], [{ path: "notes/example.md", oldText: "Status = draft", newText: "Status = ready" }]),
  tool("vault_insert_heading", "Insert a heading subtree", [
    "Supply exact `parent`, `place`, `title` and `body`. `parent` of null or an empty array inserts a top-level H1. `place` is `first`, `last` or an exact `before`/`after` direct-child path.",
    "The server calculates heading levels. Body `#` is a child and `##` a grandchild of the new heading. It rejects H6 overflow, duplicate siblings and changes to existing structure. Pure insertions use current content. If existing bytes would change, a complete read is required first. The receipt returns actual `headingPath` and `headingLevel`. " + versions,
  ], [{ path: "notes/example.md", parent: null, place: "last", title: "Next", body: "A new section.\n" }]),
  tool("vault_patch", "Edit a heading, block or property", [
    "Supply `targetType`, an exact `target` and `operation` of `replace`, `prepend`, `append` or `delete`. Copy heading paths and block IDs from the document map. Heading-label shorthand applies only to reads. `within` selects a zero-based direct body block.",
    patchReview,
    headingLevels,
    "Use `content` for Markdown and typed `value` for a frontmatter value. Replacing a section with children requires `allowSubtreeReplacement: true`, otherwise `vault_semantic.subtree_confirmation_required` preserves them. For a heading move use `operation: \"replace\"`, `scope: \"parent\"` and `destination` without `content`. Inspect the map after structural edits. " + versions,
  ], [{ path: "notes/example.md", targetType: "heading", target: ["Guide", "Setup"], operation: "append", content: "A new update.\n" },
    { path: "notes/example.md", targetType: "frontmatter", target: "status", operation: "replace", value: "ready" },
    { path: "notes/example.md", targetType: "heading", target: ["Guide"], within: 0, operation: "replace", content: "Updated introduction.\n" }]),
  tool("vault_move", "Move or rename a file or directory", [
    "For a default file move, omit `directory` and read the source in full on this connection before moving it. Read an existing destination in full too and set `allowOverwrite: true` to replace it. Use `vault_read_binary` with explicit `as: \"bytes\"` for non-PDF attachments up to 4 MiB. File moves create missing parents and back up any replaced destination for 30 days.",
    directoryMove,
    linkMove,
    "Directory paths have no trailing slash on the source. Omit all file options. A preview is read-only. Its single-use token binds both paths, parent identities and the complete tree. A changed tree or stale token requires a fresh preview. Hidden entries, protected namespaces, symlinks, special files and extra hard links block the move. Maximum 4,096 descendants, 64 levels, 64 MiB per file and 256 MiB total.",
    "Check `linkImpact.counts` for the visible forecast without repairs. Samples give source paths and line numbers before the move. This bounded scan of visible Markdown checks file paths only. Check `coverage.complete`, exclusions and incomplete reasons. Outside notes can change after preview. With default link handling, confirmation does not rescan or edit them.",
    linkMoveResults,
    "A destination ending in `/` keeps the source name. The original sandbox protection remains in force. A host may refuse link repair or skip notes under its write policy. Desktop history is unchanged. No cross-filesystem copy fallback or automatic retry is performed. " + versions,
  ], [{ path: "notes/example.md", destination: "archive/" },
    { path: "notes", destination: "archive/notes", directory: "preview" },
    { path: "notes", destination: "archive/notes", directory: "confirm", confirmationToken: "<from preview>" }]),
  tool("vault_delete", "Delete a file", [
    "Read the file in full on this connection before deleting it. For non-PDF attachments up to 4 MiB use `vault_read_binary` with `as: \"bytes\"`. Default deletion moves the file into recoverable Vault `.trash`. `permanent: true` skips trash. Both modes save an independent 30-day backup before deletion.",
    "The normal receipt includes a protected `trashPath` for filesystem recovery. A trash failure does not trigger permanent deletion. Directories are unsupported. " + versions,
  ], [{ path: "notes/example.md" }]),
  tool("vault_read_binary", "Read an image or non-PDF attachment", [
    "Default `auto` returns a bounded native raster preview or an expiring protected HTTPS link for another attachment. Generic downloads and preview fallbacks need the host's link provider. Use explicit `bytes` for complete original data up to 4 MiB, or `link` to request a download.",
    "Only a successful explicit `bytes` call records a complete read for a later move or deletion. The embedded resource URI remains bound to those exact bytes. Previews, links and resource rereads do not record that review. PDF is unsupported in every mode. Use the client's native PDF upload feature.",
    "Metadata reports `delivery` and file details, while native MCP content carries the image, resource or link once. `link_unavailable` means the host has no download provider. Permissions and path checks apply to downloads and resource reads too. " + versions,
  ], [{ path: "attachments/image.png" }, { path: "attachments/data.bin", as: "bytes" }, { path: "attachments/archive.zip", as: "link" }]),
];
