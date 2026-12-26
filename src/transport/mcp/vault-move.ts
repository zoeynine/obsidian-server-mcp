import * as z from "zod/v4";

export function moveInput(preconditions: { ifMatch: z.ZodOptional<z.ZodString>; ifMatchGuard: z.ZodOptional<z.ZodString> }) {
  return z.object({
    path: z.string(), destination: z.string(), allowOverwrite: z.boolean().optional(), ...preconditions,
    directory: z.enum(["preview", "confirm"]).optional().describe("Omit for files. Preview a directory move before confirming it."),
    confirmationToken: z.uuid().optional().describe("Copy from the directory or updateLinks preview on this connection."),
    updateLinks: z.boolean().optional().describe("Preview safe Wikilink updates. Repeat with true and confirmationToken to apply. No overwrite."),
  }).strict().refine(args =>
    args.directory ? (args.directory === "confirm") === (args.confirmationToken !== undefined) &&
      args.allowOverwrite === undefined && args.ifMatch === undefined && args.ifMatchGuard === undefined
      : args.updateLinks ? !args.allowOverwrite : args.confirmationToken === undefined,
  { message: "Use a token only to confirm a preview. Omit file options for directories. Link updates forbid overwrite." });
}

const count = z.number().int().nonnegative();
const paths = { oldPath: z.string(), newPath: z.string() };
const tree = { ...paths, files: count, subdirectories: count, sizeBytes: count };
const linkImpact = z.object({
  coverage: z.object({
    complete: z.boolean(), atomicSnapshot: z.literal(false), sourcesScanned: count, inventoriedFiles: count,
    entriesVisited: count, bytesRead: count, linksExamined: count, excluded: z.array(z.string()), incompleteReasons: z.array(z.string()),
  }).strict(),
  counts: z.object({ preserved: count, broken: count, retargeted: count, uncertain: count }).strict(),
  samples: z.array(z.object({
    path: z.string(), line: count, effect: z.enum(["broken", "retargeted", "uncertain"]),
    syntax: z.enum(["markdown", "wikilink"]), embed: z.boolean(),
  }).strict()),
  samplesTruncated: z.boolean(), linksRewritten: z.literal(false),
}).strict();

const updates = z.object({ notes: count, links: count, skipped: count }).strict();
const preview = { message: z.literal("PREVIEW"), linksRewritten: z.literal(false), confirmationToken: z.uuid(),
  expiresAt: z.string(), linkImpact };
const linked = { message: z.literal("OK"), linkUpdates: updates.extend({ failedNotes: count }), warning: z.string().optional() };
export const moveOutput = z.union([
  z.object({ message: z.literal("OK"), ...paths }).strict(),
  z.object({ message: z.literal("OK"), ...tree, linksRewritten: z.literal(false) }).strict(),
  z.object({ ...preview, ...tree, samplePaths: z.array(z.string()), linkUpdates: updates.optional() }).strict(),
  z.object({ ...preview, ...paths, linkUpdates: updates }).strict(),
  z.object({ ...linked, ...paths }).strict(),
  z.object({ ...linked, ...tree }).strict(),
]);
