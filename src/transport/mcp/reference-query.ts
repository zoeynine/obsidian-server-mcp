import type { McpServer, CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { REFERENCE_LIMITS, ReferenceQueryError, type ReferenceQueryInput, type ReferenceQueryResult } from "../../core/reference/types.js";
import type { OutgoingQueryInput, OutgoingQueryResult } from "../../core/reference/outgoing.js";
import type { UnresolvedQueryInput, UnresolvedQueryResult } from "../../core/reference/unresolved.js";
import type { ContentVersion } from "../../core/version/content-version.js";
import { toKnownVaultReadToolErrorPayload } from "./vault-read-errors.js";
export const REFERENCE_QUERY_TOOL_NAME = "reference_query";
export type ReferenceQueryUseCase = (input: ReferenceQueryInput) => Promise<ReferenceQueryResult>;
export type OutgoingQueryUseCase = (input: OutgoingQueryInput) => Promise<OutgoingQueryResult>;
export type UnresolvedQueryUseCase = (input: UnresolvedQueryInput) => Promise<UnresolvedQueryResult>;
const scope = z.object({ directory: z.string(), recursive: z.boolean() }).strict();
const target = z.object({ path: z.string(), heading: z.array(z.string().min(1).max(1024)).min(1).max(32).optional(),
  block: z.string().regex(/^[a-zA-Z0-9-]+$/u).optional() }).strict();
const limits = Object.fromEntries(Object.entries(REFERENCE_LIMITS).map(([key, bound]) => [key, z.number().int().min(1).max(bound.max).optional()]));
const version = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const versionGuard = z.string().length(16).regex(/^[0-9a-f]{16}$/u);
const occurrence = z.object({ source: z.object({ path: z.string(), version, versionGuard }).strict(),
  start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), line: z.number().int().positive(), column: z.number().int().positive(),
  raw: z.string(), href: z.string(), syntax: z.enum(["wikilink", "markdown"]), embed: z.boolean(), unsupported: z.string().optional(),
  status: z.enum(["resolved", "ambiguous", "unresolved", "unsupported", "unknown"]), reason: z.string(),
  destination: target.optional(), candidates: z.array(z.string()).optional() }).strict();
const targetStatus = { fileExists: z.boolean(), status: z.enum(["resolved", "ambiguous", "unresolved", "unsupported", "unknown"]), reason: z.string() };
const output = z.object({ target: z.union([
  target.extend({ ...targetStatus, version, versionGuard }).strict(),
  target.extend(targetStatus).strict(),
]), scope, resolutionScope: scope,
  coverage: z.object({ complete: z.literal(true), incomingOutsideScope: z.literal("unknown"), atomicSnapshot: z.literal(false),
    offsetUnit: z.literal("utf16"), positionBase: z.literal(1), sourcesScanned: z.number().int().nonnegative(),
    entriesVisited: z.number().int().nonnegative(), bytesRead: z.number().int().nonnegative(), excluded: z.array(z.string()) }).strict(),
  matches: z.array(occurrence), uncertain: z.array(occurrence) }).strict();
const compactOccurrence = occurrence.extend({ source: occurrence.shape.source.omit({ version: true, versionGuard: true }) }).strict();
const compactOutput = output.extend({ target: target.extend(targetStatus).strict(),
  matches: z.array(compactOccurrence), uncertain: z.array(compactOccurrence) }).strict();
const managedOutput = z.union([compactOutput, output]);
const input = z.object({ scope, target, resolutionScope: scope.optional(), ...limits }).strict();
const advancedInput = input.extend({ includeVersion: z.boolean().optional() })
  .meta({ properties: z.toJSONSchema(input, { io: "input" }).properties });
const source = z.object({ path: z.string() }).strict();
const outgoingInput = z.object({ direction: z.literal("outgoing"), source,
  maxFileBytes: limits["maxFileBytes"]!, maxResults: limits["maxResults"]!, maxOutputBytes: limits["maxOutputBytes"]! }).strict();
const unresolvedInput = input.omit({ target: true }).extend({ direction: z.literal("unresolved") });
function directionalInput(managed: boolean, outgoing: boolean, unresolved: boolean) {
  const direction = outgoing && unresolved ? z.enum(["outgoing", "unresolved"]) :
    outgoing ? z.literal("outgoing") : z.literal("unresolved");
  const directional = input.partial({ scope: true, target: true })
    .extend({ direction: direction.optional(), ...(outgoing && { source: source.optional() }) });
  const forbidden = (...keys: string[]) => ({ not: { anyOf: keys.map(key => ({ required: [key] })) } });
  const branches = [
    { required: ["scope", "target"], ...forbidden("direction", "source") },
    ...(outgoing ? [{ required: ["direction", "source"], properties: { direction: { const: "outgoing" } },
      ...forbidden("scope", "target", "resolutionScope", "maxEntries", "maxFiles", "maxTotalBytes") }] : []),
    ...(unresolved ? [{ required: ["direction", "scope"], properties: { direction: { const: "unresolved" } },
      ...forbidden("target", "source") }] : []),
  ];
  const schema = managed ? directional.extend({ includeVersion: z.boolean().optional() }) : directional;
  return schema.superRefine((args, context) => {
    const { includeVersion: _includeVersion, ...query } = args as Record<string, unknown>;
    const branch = query["direction"] === "outgoing" ? outgoingInput :
      query["direction"] === "unresolved" ? unresolvedInput : input;
    const parsed = branch.safeParse(query);
    if (!parsed.success) for (const issue of parsed.error.issues) {
      context.addIssue({ code: "custom", message: issue.message, path: issue.path });
    }
  }).meta({ properties: z.toJSONSchema(directional, { io: "input" }).properties, oneOf: branches });
}
const outgoingOutput = z.object({ direction: z.literal("outgoing"), source: source.extend({ version, versionGuard }),
  links: z.array(occurrence.omit({ source: true, status: true, reason: true, destination: true, candidates: true })) }).strict();
const compactOutgoingOutput = outgoingOutput.extend({ source });
const location = occurrence.pick({ line: true, column: true, embed: true }).extend({ path: z.string() });
const missingTarget = z.object({ target: z.string(), kind: z.enum(["path", "basename"]),
  count: z.number().int().positive(), sources: z.array(location.extend({ version, versionGuard })) }).strict();
const count = z.number().int().nonnegative();
const unresolvedOutput = z.object({ direction: z.literal("unresolved"), scope, resolutionScope: scope,
  coverage: output.shape.coverage.omit({ incomingOutsideScope: true, entriesVisited: true }),
  total: count, unresolved: z.array(missingTarget),
  uncertain: z.object({ ambiguous: count, unknown: count, unsupported: count }).strict() }).strict();
const compactUnresolvedOutput = unresolvedOutput.extend({
  unresolved: z.array(missingTarget.extend({ sources: z.array(location) })),
});

export function registerReferenceQuery(server: McpServer, run: ReferenceQueryUseCase, textOnly = false,
  managed?: { rememberBinary(path: string, version: ContentVersion): void }, outgoing?: OutgoingQueryUseCase,
  unresolved?: UnresolvedQueryUseCase): void {
  const directional = outgoing || unresolved;
  const outputSchema = directional ? z.union([output, ...(managed ? [compactOutput] : []),
    ...(outgoing ? managed ? [outgoingOutput, compactOutgoingOutput] : [outgoingOutput] : []),
    ...(unresolved ? managed ? [unresolvedOutput, compactUnresolvedOutput] : [unresolvedOutput] : []),
  ]) : managed ? managedOutput : output;
  server.registerTool(REFERENCE_QUERY_TOOL_NAME, {
    description: "Find references to a file/heading/block within explicit source and resolution scopes. Read-only; returns matches plus uncertainties" +
      (managed ? "" : " and exact source versions") + ". Outside-scope incoming links remain unknown. See help topic references." +
      (outgoing ? ' Supply direction "outgoing" and source.path to list links mentioned in one file. Destinations are not checked.' : "") +
      (unresolved ? ' Use direction "unresolved" with scope alone to find missing Wikilink files by target, count and source line. Resolution defaults to all visible filenames. Anchors are not checked.' : ""),
    inputSchema: directional ? directionalInput(Boolean(managed), Boolean(outgoing), Boolean(unresolved)) : managed ? advancedInput : input,
    ...(textOnly ? {} : { outputSchema }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args: unknown): Promise<CallToolResult> => {
    try {
      const { includeVersion, ...query } = args as Record<string, unknown>;
      if (outgoing && query["direction"] === "outgoing") {
        const result = outgoingOutput.parse(await outgoing(query as unknown as OutgoingQueryInput));
        const presented = managed && !includeVersion ? { ...result, source: { path: result.source.path } } : result;
        return textOnly ? { content: [{ type: "text", text: JSON.stringify(presented) }] }
          : { content: [], structuredContent: presented };
      }
      if (unresolved && query["direction"] === "unresolved") {
        const result = unresolvedOutput.parse(await unresolved(query as unknown as UnresolvedQueryInput));
        const presented = managed && !includeVersion ? {
          ...result, unresolved: result.unresolved.map(group => ({
            ...group, sources: group.sources.map(({ version, versionGuard, ...location }) => location),
          })),
        } : result;
        return textOnly ? { content: [{ type: "text", text: JSON.stringify(presented) }] }
          : { content: [], structuredContent: presented };
      }
      const result = await run(query as unknown as ReferenceQueryInput);
      const presented = managed && !includeVersion ? withoutVersions(output.parse(result)) : textOnly ? output.parse(result) : result;
      if (textOnly) return { content: [{ type: "text", text: JSON.stringify(presented) }] };
      return { content: [], structuredContent: presented as unknown as Record<string, unknown> };
    }
    catch (error) {
      const payload = error instanceof ReferenceQueryError ? { error: { code: `reference_query.${error.code}`, message: error.message } }
        : toKnownVaultReadToolErrorPayload(error) ?? { error: { code: "reference_query.internal_error", message: "reference_query failed unexpectedly" } };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
    }
  });
}

/** Remove protocol versions only. Paths, headings, hrefs and source text remain intact. */
function withoutVersions(result: z.infer<typeof output>): z.infer<typeof compactOutput> {
  const completeTarget: z.infer<typeof compactOutput>["target"] & { version?: string; versionGuard?: string } = result.target;
  const { version, versionGuard, ...target } = completeTarget;
  const compact = (item: z.infer<typeof occurrence>) => {
    const { version, versionGuard, ...source } = item.source;
    return { ...item, source };
  };
  return { ...result, target, matches: result.matches.map(compact), uncertain: result.uncertain.map(compact) };
}
