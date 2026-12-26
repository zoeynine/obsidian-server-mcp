# Managed versions and backups

Standard and Text MCP servers default to `managed`. Use
`obsidian_help({"topic":"versions"})` for the client-facing rules.
This is the current development tree's contract, recorded under
[Unreleased](../CHANGELOG.md#unreleased). Published tags retain their own
documented behavior.

Everyday reads, maps, queries and mutation receipts omit `version` and `versionGuard`.
Tool discovery hides the advanced version parameters. Matching lines in
search results and explicit `startLine` reads do not count as a complete
read, even when the range contains every line.

## Which changes need a complete read?

| Action | What the server checks |
| --- | --- |
| Create a note | Publishes only if the path is still absent. |
| Append | Appends to current bytes. A missing final LF is added first. |
| Replace one literal | Matches the exact, case-sensitive old text once in the current file. Zero or multiple matches fail. |
| Insert a heading, prepend or append to a heading or block | Revalidates the target in the current document. Only pure insertions without a positional index qualify. |
| Replace a file, replace or remove a section, edit properties, move a heading, patch with `within` | Requires the last complete read and checks that file's exact bytes. |
| Move or delete a file | Requires the source read. Overwriting a destination additionally requires its own read and `allowOverwrite: true`. |
| [Move a directory](directory-moves.md) | Requires the same connection's tree preview and confirmation token. The destination must be absent. |
| Move with `updateLinks: true` | Files still require the source read. Both file and directory moves require a complete scan, preview and confirmation. Each repaired note is version-checked and backed up. |

A complete read is a successful untargeted `vault_read` or `vault_read_text`
(including a whole-note Wikilink resolved to its final path),
or explicit `vault_read_binary` with `as: "bytes"` delivering all original bytes.
Search, maps, reference queries, partial reads, previews, download links and mutation receipts cannot
advance the recorded read. Each successful write clears the affected path
on that connection. Moving a file clears both paths. A confirmed directory
move invalidates recorded reads under both paths across this process.
Review the new file or confirm the former path is missing with a whole-file
read before making another edit there. A preview never records file reads.

Missing reads return `vault_mutation.if_match_required`. On a conflict, read
again, compare the current contents with the intended edit, then decide how
to proceed. There is no automatic retry or threshold for how much text may
be removed. If a previously read note disappears, an old draft cannot
recreate it silently. A fresh whole-file read confirming absence clears the
stale observation. Creation still refuses a file that appears in the meantime.

For optional link repair, add `updateLinks: true`. A file's first request
returns `PREVIEW`. Repeat its parameters with `confirmationToken` to confirm.
A directory uses `directory: "preview"` and `"confirm"` with `updateLinks: true`
on both calls. `allowOverwrite: true` is refused in this mode. Confirmation
rebuilds the link plan and checks its hash before movement. Previews do not
replace the managed source-read requirement for a file.

Repairs change reliable Wikilink paths and embeds while preserving aliases,
heading and block fragments, and other bytes. Unique short names that still
reach the intended file stay unchanged. Markdown links, unsupported syntax
and originally protected paths stay unchanged. `linkUpdates` covers visible sources
only. Its `notes` and `links` count planned updates in previews and completed
updates in confirmation. `skipped` counts parsed Wikilinks that need repair
but cannot be changed safely or under the host's policy. Confirmed
`linkUpdates.failedNotes` counts note writes that failed after movement.
This is not a multi-file transaction.
Do not retry an already completed move to repair the remaining links. See the
[move contract](directory-moves.md) for host gates and isolated maintenance.

## Advanced clients

Use `includeVersion: true` on version-bearing operations to request the
original metadata. A mutation may supply one of `ifMatch` (full token)
or `ifMatchGuard` (short guard from the same observation). An explicit
condition takes precedence for the source, even on a small edit. A move
over an existing target still needs a complete destination read. A short
guard is a convenience check. The server pins the full digest for the
remainder of the operation. Attachment resource URIs remain version-pinned.

These inputs are intentionally omitted from discovery. A client that locally
rejects unadvertised parameters can use the original explicit-guard interface
with `OBSIDIAN_VERSION_MODE=legacy` for stdio or `versionMode: "legacy"`
for an embedded server. Ordinary legacy operations retain the old inputs,
results and file-operation rules without creating or maintaining managed
backups. Explicit link repair still saves each note's original bytes.
It selects a compatibility mode in the current program. It does not select
an earlier release or change the standard/Text presentation profile.

## Connection lifetime

An ordinary base `VaultMutationStore` passed to `createVaultMcpServer` creates
an isolated read history for that server. Stdio does this automatically.
The history stores at most 1,024 paths with their versions in memory.
Eviction or restart means a fresh read is required for a reviewed edit.
Windows sharing a single connection share the last complete read for each
path. Use an explicit condition when an operation must stay bound to a
particular earlier observation.

For a host creating a server per HTTP request, keep the store returned by
`base.forConnection()` for the lifetime of **one authenticated connection**.
Pass that store as `dependencies.mutations` on each request. Key it by the
host's trusted grant, discard it on revocation and never let a tool argument
select another connection. A shared service process can run maintenance once
per Vault with `const stop = base.forConnection().startBackupMaintenance()`.
Call `stop()` on shutdown. Supplying an already managed store leaves this
lifecycle to the host. Recreating a store per request loses read history and
move confirmation tokens.

Publication uses process-local path locks and rechecks the exact bytes
after staging. External editors and sync processes can still write between
the last check and filesystem publication. A backup preserves the observed
revision. It cannot capture a later external write in that interval.

## Retention and offline recovery

Replacements and deletions save the previous bytes before publication.
An overwriting move saves the destination. With `permanent: true` the
live file skips trash and the backup still applies. New files and pure
additions need no copy. A failed backup stops the mutation. An unsuccessful
publication after a successful backup can leave a valid extra copy.
Link repair also saves each changed note's original bytes before writing it.

Records live under the protected Vault directory `.obsidian-mcp-backups/`.
On Linux newly created backup directories request mode `0700` and files
`0600`. Existing permissions are left alone. Hosts with different OS users
must verify access to this location before rollout. Protect it in sync and
filesystem policies as it contains plaintext history. A copy in the same
Vault does not protect against loss of that filesystem.

Identical bytes at the same path share one record. Saving it again refreshes
its retention. At startup and every 24 hours the server removes verified
records **older than 30 full days** according to their recorded save time.
There is no count or size limit. Trash, unrelated files, invalid records
and busy records are left alone. Background cleanup is best effort. A
crash can leave a lock directory. Verify that no writer is active before
investigating a stale lock. A locked record blocks replacement of that copy.

To recover a revision with filesystem access, work on a separate copy.

1. Find the record whose first UTF-8 line starts with
   `OBSIDIAN-MCP-BACKUP 1 ` followed by JSON containing the relative
   `path`, UTC `savedAt` and original byte `size`.
2. Extract every byte after the first LF to a **new** file. Preserve the
   BOM, line endings and binary data. Verify the byte count and the name
   `v1-<digest>.bak`. The digest is the lowercase SHA-256 of the UTF-8
   relative path, one NUL byte and the original content, in that order.
3. Compare with the live file before applying any restoration. Choose the
   destination yourself. Never use an unverified metadata path for a write.
