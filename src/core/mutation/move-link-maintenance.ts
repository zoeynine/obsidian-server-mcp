import { lstat } from "node:fs/promises";
import { linkMaintenanceScope, type VaultPathSandbox, type VaultRelativePath } from "../path/vault-path.js";
import { scanMoveLinks } from "../reference/directory-move-impact.js";
import { newPlan, type LinkEdit, type LinkPlan } from "../reference/link-updates.js";
import { VaultMutationError } from "./mutation-errors.js";

export interface LinkMaintenance {
  readonly maxBytes: number;
  readonly writer: (sandbox: VaultPathSandbox) => (edit: LinkEdit) => Promise<void>;
  readonly invalidate: (paths: readonly string[]) => void;
}
type Allowed = (path: string) => boolean;

export function linkUpdateUnavailable(): never {
  throw new VaultMutationError("link_update_unavailable",
    "Cannot safely prepare link updates. Nothing moved. Check scan limits and write policy before previewing again.");
}

export async function prepareLinks(sandbox: VaultPathSandbox, source: VaultRelativePath, target: VaultRelativePath,
  allowed: Allowed, maxBytes: number) {
  const plan = newPlan();
  try {
    const { impact, inventory } = await scanMoveLinks(sandbox, source, target, { plan, allowed });
    if (!impact.coverage.complete) linkUpdateUnavailable();
    for (const edit of plan.edits) {
      const path = await sandbox.resolve(edit.path, { mustExist: true, rejectNameAliases: true });
      const stats = await lstat(path.absolutePath);
      if (!stats.isFile() || stats.nlink !== 1 || edit.beforeBytes > maxBytes || Buffer.byteLength(edit.content) > maxBytes) {
        linkUpdateUnavailable();
      }
    }
    const linkUpdates = { notes: plan.edits.length, links: plan.edits.reduce((sum, edit) => sum + edit.links, 0),
      skipped: plan.skipped };
    return { plan, impact, inventory, linkUpdates };
  } catch { return linkUpdateUnavailable(); }
}

// Publication has already happened. A failed note must not cause a retry of
// the move or a blind rollback over somebody else's changes.
async function applyPlan(sandbox: VaultPathSandbox, plan: LinkPlan, allowed: Allowed, policy: LinkMaintenance) {
  const published: string[] = [];
  let links = 0;
  const write = policy.writer(sandbox);
  for (const edit of plan.edits) {
    try {
      if (!allowed(edit.path) || !allowed(edit.destination)) continue;
      await write(edit);
      published.push(edit.destination);
      links += edit.links;
    } catch { /* Count conflicts and backup failures without exposing notes. */ }
  }
  if (published.length) policy.invalidate(published);
  return { notes: published.length, links, skipped: plan.skipped, failedNotes: plan.edits.length - published.length };
}

export async function publishLinks(sandbox: VaultPathSandbox, source: VaultRelativePath, target: VaultRelativePath,
  prepared: Awaited<ReturnType<typeof prepareLinks>>, allowed: Allowed, policy: LinkMaintenance) {
  const visible = await applyPlan(sandbox, prepared.plan, allowed, policy);
  const scope = linkMaintenanceScope(sandbox);
  if (scope) {
    // Never use an elevated view for ordinary discovery or a confirmation
    // precondition. Even a failed maintenance pass has the same public receipt.
    try {
      for (const directory of scope.directories) {
        await scope.sandbox.resolve(directory, { mustExist: true, rejectNameAliases: true });
      }
      const plan = newPlan();
      const { impact } = await scanMoveLinks(scope.sandbox, source, target, { plan, allowed,
        maintenance: { directories: scope.directories, visible: prepared.inventory } });
      if (!impact.coverage.complete) linkUpdateUnavailable();
      const result = await applyPlan(scope.sandbox, plan, allowed, policy);
      if (result.failedNotes || result.skipped) linkUpdateUnavailable();
    } catch {
      try { await scope.onIncomplete(); } catch { /* Host diagnostics stay local. */ }
    }
  }
  return { linkUpdates: visible, ...(visible.failedNotes && {
    warning: "Move completed. Some visible notes could not be updated. Review links without repeating the move.",
  }) };
}
