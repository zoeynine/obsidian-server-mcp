# Moving and renaming files and directories

Both MCP profiles and both version modes use `vault_move`. Omitting
`directory` and `updateLinks` retains the single-file contract. A directory
move requires two requests even for an empty directory. Optional
`updateLinks: true` adds reviewed Wikilink path repairs to either kind of move.
The preview and confirmation sections below describe directory moves.

## Preview

```json
{"path":"Personal/Notes","destination":"Personal/Archive","directory":"preview"}
```

Use a canonical Vault-relative source without a trailing slash. Supply the
**new full path** for a rename. A destination such as `Archive/` keeps the
source name (`Archive/Notes`). An empty destination moves it to the Vault root.
The destination parent must already exist. Preview creates no directories.

Check `message: "PREVIEW"`, `oldPath`, `newPath`, `files`, `subdirectories`
(excluding the root), `sizeBytes` and `samplePaths` (up to 12 descendants
and 8 KiB). The server hashes every file, including binary attachments. It
returns no contents or file versions. Clients need no individual file reads.
The preview grants no right to replace or delete a child file.

Review `linkImpact` before deciding whether to proceed. The server inventories
visible files once and compares supported Markdown links, Wikilinks and
embeds against the current and projected paths. A source inside the tree
can change the meaning of a relative link. An explicit old path can break
even inside the same tree. A unique short name can still reach the same file.

- `counts.preserved` counts related links that still resolve to the same file.
- `broken` counts resolved links whose file disappears from the address.
- `retargeted` counts resolved links that would point at a different file.
- `uncertain` includes ambiguous, newly resolving and unsupported local links.
  Some unsupported links may be unrelated to the move.

Samples use source paths and line numbers **before** the move. They include
at most 40 entries and 24 KiB. Check `samplesTruncated`, `coverage.complete`,
`excluded` and `incompleteReasons`. A partial scan can miss affected links
and does not block confirmation with default link handling. The scan excludes
protected paths and non-Markdown sources, skips opaque syntax such as frontmatter and code, and
does not validate headings or blocks. It checks at most 20,000 entries,
5,000 files including attachments, 1 MiB per Markdown source, 16 MiB of
source data and 50,000 links. A 30-second budget is checked between stages.
This report is advisory. It cannot guarantee that Desktop resolves links
identically or that other notes have stayed unchanged.

## Confirm

```json
{"path":"Personal/Notes","destination":"Personal/Archive","directory":"confirm","confirmationToken":"<from preview>"}
```

Repeat the same paths on the same connection. The server keeps up to eight
single-use previews per connection for ten minutes in memory. A restart,
an expired or consumed token, or a changed tree requires another preview.
HTTP hosts that create a server per request should reuse the
[managed store for that grant](managed-versions.md#connection-lifetime).
Omit `allowOverwrite`, `ifMatch` and `ifMatchGuard` in both calls.

Default confirmation rechecks the source tree and both parent identities,
without rescanning external links. Success returns `message: "OK"`, the two
paths, counts, total size and `linksRewritten: false`. Review the affected notes
separately. Desktop history stays unchanged, and the directory itself is not
backed up. A reverse move needs its own preview and an absent destination.

## Optional Wikilink repair

Set `updateLinks: true` explicitly to plan link repairs. For a file, the first
call returns `PREVIEW`. Confirm on the same connection by repeating its
parameters with `confirmationToken`. Managed mode still requires a complete
source read. For a directory, use `directory: "preview"` and `"confirm"` as
above and include `updateLinks: true` on both calls. This mode refuses
`allowOverwrite: true` and incomplete scans. Confirmation rebuilds the plan
and checks its hash before moving.

Only reliably resolved `[[...]]` and `![[...]]` paths are repaired. Aliases,
heading and block fragments, embed markers and other text are preserved.
When a relative spelling would require parent traversal, the server prefers
a Vault-relative path that the link reader can follow. An isolated view
does not generate new short names. Unrepresentable paths are skipped. A
unique short name that still reaches the intended file is left alone.
Markdown links and unsupported syntax remain unchanged. `linkImpact` remains
the visible forecast assuming no repairs, so its broken-link count can
include paths that the repair plan will update.

`linkUpdates` covers the caller's visible scope.

| Field | Meaning |
| --- | --- |
| `notes` | Notes planned for repair in a preview, or successfully updated on confirmation |
| `links` | Wikilinks planned for repair in a preview, or successfully updated on confirmation |
| `skipped` | Parsed Wikilinks that need rewriting but cannot be changed safely or under the host's policy |
| `failedNotes` | Present on confirmation, counting note writes that failed after the move completed |

Every changed note has an exact-byte version check and an original-byte
backup before writing. Movement and note repairs are not a multi-file
transaction. Some notes can remain unchanged after the move succeeds.
If `linkUpdates.failedNotes` is positive, inspect the current paths and
remaining links before repairing them. **Do not retry the move.**

## Host configuration

Paths protected by the original sandbox, including dot-prefixed entries,
are never repaired.
A host using `withMutation` must explicitly provide `allowLinkUpdate(path)`
for link repair. Omitting that gate refuses the entire `updateLinks: true`
request. A configured gate can deny individual notes, which are skipped.

A host may additionally isolate source directories with
`sandbox.withLinkMaintenanceOnly(paths, onIncomplete)`. Use the returned
restricted sandbox for every tool and the mutation store. The original
protections remain in force. Separate maintenance in these extra directories
repairs only explicit Wikilink paths to visible targets. Their existence,
updates and failures are omitted from the caller's response and counts.
Use `onIncomplete` for host-side handling of incomplete maintenance.
This extra work can affect elapsed time.

## Directory safety and failure behavior

- The destination must be absent, including for an empty directory. There
  is no merge, copy fallback, automatic retry or recursive delete. Case-only
  moves require a case-sensitive filesystem where the new name is absent.
- The root, self and overlapping trees are refused. Both paths must be
  disjoint from protected namespaces, including configured descendants.
  Hidden entries, unsafe or conflicting names, symbolic links, special files
  and extra hard links stop the whole operation.
- The source is limited to 4,096 descendants, 64 levels, 64 MiB per file
  and 256 MiB total. A complete tree check is mandatory. Names, identities,
  metadata, empty directories and file digests participate in confirmation.
- In-process locks cover both trees and their ancestors. Overlapping queued
  mutations fail after a successful move. Previously observed paths under
  both names require fresh reads in this process. External editors and sync
  processes can still modify a tree after the last check. Use a trusted
  filesystem namespace and avoid concurrent external edits.
- On Linux the server uses `koffi` to call `renameat2` with
  `RENAME_NOREPLACE` and verified parent directory descriptors. The Windows
  development path uses `MoveFileExW` with zero flags. Plain Node rename
  can replace an empty directory. A missing native binding or unsupported
  primitive fails closed with `directory_move_unavailable`. A destination
  that wins a race is preserved. Cross-device moves fail with `cross_device`.
