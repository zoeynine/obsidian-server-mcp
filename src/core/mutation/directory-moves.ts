import { randomUUID } from "node:crypto";
import { type VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";
import { directoryMoveImpact, type DirectoryMoveImpact } from "../reference/directory-move-impact.js";
import { planDigest } from "../reference/link-updates.js";
import { parseVersionPrecondition, type VersionPrecondition, type VersionPreconditionInput } from "../version/content-version.js";
import { alreadyExists, crossDevice, directorySnapshot, type DirectorySummary } from "./directory-snapshot.js";
import { inspectFileMove, moveVaultFile } from "./file-operations.js";
import { hasCode } from "./filesystem-checks.js";
import { linkUpdateUnavailable, prepareLinks, publishLinks, type LinkMaintenance } from "./move-link-maintenance.js";
import { VaultMutationError } from "./mutation-errors.js";
import type { MutationIO } from "./mutation-io.js";
import { invalidateQueuedPaths, withPathLocks } from "./path-lock.js";
import { unavailable } from "./rename-directory.js";

interface Move extends DirectorySummary {
  readonly oldPath: VaultRelativePath;
  readonly newPath: VaultRelativePath;
  readonly linksRewritten: false;
}
export interface DirectoryMovePreview extends Move {
  readonly message: "PREVIEW";
  readonly confirmationToken: string;
  readonly expiresAt: string;
  readonly samplePaths: readonly string[];
  readonly linkImpact: DirectoryMoveImpact;
}
export interface DirectoryMoveResult extends Move { readonly message: "OK" }

interface Review {
  readonly source: string;
  readonly target: string;
  readonly digest: string;
  readonly directory: boolean;
  readonly links: string | undefined;
  readonly expires: number;
}

interface ReviewPolicy extends LinkMaintenance {
  readonly sourceCondition: (path: VaultRelativePath, condition?: VersionPrecondition) => VersionPrecondition | undefined;
}

const ttl = 10 * 60_000;
const maxReviews = 8;
function previewRequired(): never {
  throw new VaultMutationError("preview_required", "Preview these paths again on this connection and use the new confirmationToken.");
}

/** One bounded set per connection. No persistent index or note text. */
export class DirectoryMoves {
  readonly #reviews = new Map<string, Review>();
  readonly #sandbox: VaultPathSandbox;
  readonly #io: MutationIO;
  readonly #policy: ReviewPolicy;
  constructor(sandbox: VaultPathSandbox, io: MutationIO, policy: ReviewPolicy) {
    this.#sandbox = sandbox;
    this.#io = io;
    this.#policy = policy;
  }

  async preview(path: string, destination: string): Promise<DirectoryMovePreview> {
    return this.#run(path, destination, true) as Promise<DirectoryMovePreview>;
  }
  async confirm(path: string, destination: string, token: string): Promise<DirectoryMoveResult> {
    return this.#run(path, destination, true, token) as Promise<DirectoryMoveResult>;
  }

  async linkedMove(path: string, destination: string, directory: boolean, token: string | undefined,
    options: VersionPreconditionInput, allowed: ((path: string) => boolean) | undefined) {
    if (!allowed) linkUpdateUnavailable();
    return this.#run(path, destination, directory, token, allowed, parseVersionPrecondition(options));
  }

  async #run(path: string, destination: string, directory: boolean, token?: string,
    allowed?: (path: string) => boolean, condition?: VersionPrecondition) {
    const review = token === undefined ? undefined : this.#reviews.get(token);
    if (token !== undefined) {
      this.#reviews.delete(token);
      if (!review || review.expires <= Date.now() || review.directory !== directory ||
          (review.links !== undefined) !== !!allowed) previewRequired();
    }
    const sandbox = this.#sandbox;
    const source = sandbox.parse(path);
    const target = sandbox.parseMoveDestination(source, destination);
    sandbox.assertMovableTree(source);
    sandbox.assertMovableTree(target);
    if (review && (review.source !== source || review.target !== target)) previewRequired();
    const left = source.normalize("NFC").toLowerCase(), right = target.normalize("NFC").toLowerCase();
    if (source === target || left.startsWith(right + "/") || right.startsWith(left + "/")) {
      throw new VaultMutationError("unsafe_target", "Choose a distinct destination outside the source tree.");
    }
    if (directory && !this.#io.renameDirectory) throw unavailable();
    const rename = this.#io.renameDirectory;
    const paths = [source, target];
    try {
      // Recomputing short-name resolution and writing other notes needs a
      // stable namespace across the entire confirmation, including backups.
      return await withPathLocks(sandbox.root, review && allowed ? [""] : paths, async () => {
        const tree = directory ? await directorySnapshot(sandbox, source, target) : undefined;
        const version = tree ? undefined : await inspectFileMove(sandbox, source, target,
          this.#policy.sourceCondition(source, condition));
        const digest = tree?.digest ?? version!;
        if (review && digest !== review.digest) {
          throw new VaultMutationError("target_changed", "The source or a parent changed. Preview again.");
        }
        const result = { oldPath: source, newPath: target, ...tree?.summary };
        const prepared = allowed ? await prepareLinks(sandbox, source, target, allowed, this.#policy.maxBytes) : undefined;
        const links = prepared && planDigest(prepared.plan);
        if (!review) {
          const linkImpact = prepared?.impact ?? await directoryMoveImpact(sandbox, source, target);
          await tree?.verify();
          const confirmationToken = randomUUID();
          const expires = Date.now() + ttl;
          if (this.#reviews.size >= maxReviews) this.#reviews.delete(this.#reviews.keys().next().value!);
          this.#reviews.set(confirmationToken, { source, target, digest, directory, links, expires });
          return { message: "PREVIEW" as const, ...result, confirmationToken, expiresAt: new Date(expires).toISOString(),
            ...(tree && { samplePaths: tree.samplePaths }), linkImpact, linksRewritten: false as const,
            ...(prepared && { linkUpdates: prepared.linkUpdates }) };
        }
        if (review.links !== links) {
          throw new VaultMutationError("target_changed", "The link update plan changed. Preview again.");
        }
        await tree?.verify();
        if (review.expires <= Date.now()) previewRequired();
        if (tree) await rename!(tree.root, tree.destination, tree.from, tree.to);
        else await moveVaultFile(sandbox, source, destination, { ifMatch: version! }, this.#io);
        try {
          const receipt = prepared && allowed ? await publishLinks(sandbox, source, target, prepared, allowed, this.#policy)
            : { linksRewritten: false as const };
          return { message: "OK" as const, ...result, ...receipt };
        } finally {
          invalidateQueuedPaths(sandbox.root, paths);
          this.#policy.invalidate(paths);
        }
      });
    } catch (error) {
      if (hasCode(error, "EXDEV")) crossDevice();
      if (hasCode(error, "EEXIST") || hasCode(error, "ENOTEMPTY")) alreadyExists();
      if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) {
        throw new VaultMutationError("not_found", "Source and destination parent must exist. Check paths and preview again.");
      }
      throw error;
    }
  }
}
