import { AsyncLocalStorage } from "node:async_hooks";
import { changed } from "./mutation-errors.js";

interface Request {
  readonly paths: readonly string[];
  readonly inputs: readonly string[];
  readonly ancestors: ReadonlySet<Request>;
  readonly grant: () => void;
  readonly invalidations: string[];
  invalidatedPath?: string;
}
interface Queue {
  readonly active: Set<Request>;
  readonly waiting: Request[];
}

// Shared by all stores in this process. The physical Vault root and spelling
// aliases share a queue even on a case-sensitive filesystem.
const queues = new Map<string, Queue>();
const scopes = new AsyncLocalStorage<readonly Request[]>();
const key = (name: string): string => name.normalize("NFC").toLowerCase();
const overlaps = (left: string, right: string): boolean => left === "" || right === "" ||
  left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
const conflicts = (left: Request, right: Request): boolean =>
  left.paths.some(a => right.paths.some(b => overlaps(a, b)));

function drain(queue: Queue): void {
  for (let index = 0; index < queue.waiting.length; index++) {
    const request = queue.waiting[index]!;
    // A nested operation may reuse its outer reservation. Concurrent sibling
    // operations still conflict with each other and retain their own locks.
    if ([...queue.active].some(active => !request.ancestors.has(active) && conflicts(active, request))) continue;
    // Earlier conflicting waiters have priority. A waiter blocked by this
    // operation's outer lock must let its nested work finish first, including
    // backup publication, so the outer lock can be released.
    if (queue.waiting.slice(0, index).some(earlier => conflicts(earlier, request) &&
        ![...request.ancestors].some(ancestor => queue.active.has(ancestor) && conflicts(earlier, ancestor)))) continue;
    queue.waiting.splice(index--, 1);
    queue.active.add(request);
    request.grant();
  }
}

/** Reject queued work that observed paths before a completed directory move.
 * Call synchronously after publication while still holding both tree locks.
 * New overlapping waiters are also invalidated until those locks are released.
 */
export function invalidateQueuedPaths(root: string, paths: readonly string[]): void {
  const queue = queues.get(key(root));
  if (!queue) return;
  const names = paths.map(key);
  for (const request of queue.waiting) {
    const input = request.inputs.find(candidate => names.some(name => overlaps(key(candidate), name)));
    if (input !== undefined) request.invalidatedPath ??= input;
  }
  for (const ancestor of scopes.getStore() ?? []) {
    if (queue.active.has(ancestor)) ancestor.invalidations.push(...names);
  }
}

/** Reserve all paths together, including their descendants and ancestors.
 * Unrelated requests can run concurrently; conflicting requests keep arrival
 * order. Acquire a known set in one call to avoid nested lock inversions.
 * Coordination is local to this process and does not lock external writers.
 */
export async function withPathLocks<T>(root: string, paths: readonly string[], operation: () => Promise<T>): Promise<T> {
  const names = [...new Set(paths.map(key))].sort();
  if (names.length === 0) return operation();
  const rootKey = key(root);
  let queue = queues.get(rootKey);
  if (!queue) { queue = { active: new Set(), waiting: [] }; queues.set(rootKey, queue); }
  const ancestors = scopes.getStore() ?? [];
  let grant!: () => void;
  const ready = new Promise<void>(resolve => { grant = resolve; });
  const request: Request = { paths: names, inputs: [...paths], ancestors: new Set(ancestors), grant, invalidations: [] };
  const invalidations = [...queue.active].flatMap(active => active.invalidations);
  const input = request.inputs.find(candidate => invalidations.some(name => overlaps(key(candidate), name)));
  if (input !== undefined) request.invalidatedPath = input;
  queue.waiting.push(request);
  drain(queue);
  await ready;
  try {
    if (request.invalidatedPath !== undefined) throw changed(request.invalidatedPath);
    return await scopes.run([...ancestors, request], operation);
  }
  finally {
    queue.active.delete(request);
    drain(queue);
    if (queue.active.size === 0 && queue.waiting.length === 0) queues.delete(rootKey);
  }
}

export async function withPathLock<T>(root: string, relative: string, operation: () => Promise<T>): Promise<T> {
  return withPathLocks(root, [relative], operation);
}
