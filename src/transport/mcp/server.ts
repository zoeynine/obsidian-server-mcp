import { VAULT_READ_BINARY_TOOL_NAME, registerVaultBinaryTool, type VaultBinaryReadUseCase, type VaultBinaryLinkProvider } from "./vault-read-binary.js";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { EngineError, TargetNotFoundError } from "markdown-patch";
import { VaultTextError } from "../../core/file/text-policy.js";
import { VaultSemanticError } from "../../core/document/note-json.js";
import { MAX_VAULT_DOCUMENT_BYTES, VaultDocumentNotFoundError } from "../../core/file/read-vault-document.js";
import type { ReadVaultNoteOptions, VaultNoteReadResult } from "../../core/document/read-vault-note.js";
import type { ReadVaultLinkOptions } from "../../core/reference/read-linked-vault-note.js";
import { MAX_REFERENCE_LENGTH } from "../../core/reference/wikilink.js";
import type { GetVaultDocumentMapOptions, VaultDocumentMapResult } from "../../core/document/get-vault-document-map.js";
import { MAX_VAULT_LIST_ENTRIES, type ListVaultEntriesOptions } from "../../core/list/list-vault-entries.js";
import { MAX_DOCUMENT_MAP_HEADINGS } from "../../core/document/document-map-limits.js";
import { MAX_MATCH_LINES, MAX_MATCH_TEXT_LENGTH } from "../../core/search/content-matches.js";
import {
  DEFAULT_SEARCH_QUERY_MAX_FILES, MAX_SEARCH_QUERY_ENTRIES, MAX_SEARCH_QUERY_FILES, MAX_SEARCH_QUERY_FILE_BYTES,
  MAX_SEARCH_QUERY_REPORT_DETAILS, MAX_SEARCH_QUERY_RESULTS, MAX_SEARCH_QUERY_TOTAL_BYTES,
  type SearchVaultQueryOptions, type SearchVaultQueryReport, type SearchVaultQueryResultEntry,
} from "../../core/search/search-vault-query.js";
import { MAX_TAG_LIST_TAGS, type ListVaultTagsOptions, type ListVaultTagsResult } from "../../core/tag/list-vault-tags.js";
import { mapSearchQueryToolError } from "./search-query-errors.js";
import { mapTagListToolError } from "./tag-list-errors.js";
import { mapVaultDocumentMapToolError } from "./vault-document-map-errors.js";
import { mapVaultListToolError } from "./vault-list-errors.js";
import { mapVaultReadToolError } from "./vault-read-errors.js";
import { mapVaultMutationToolError } from "./vault-mutation-errors.js";
import { moveInput, moveOutput } from "./vault-move.js";
import { everydayInput, managedMutationError, withoutVersions } from "./managed-versions.js";
import type { VaultMutationResult, VaultMutationStore } from "../../core/mutation/vault-mutations.js";
import { parseContentVersion } from "../../core/version/content-version.js";
import { MAX_TEXT_REPLACEMENT_INPUT_BYTES } from "../../core/mutation/prepare-text-replacement.js";
import { mapObsidianHelpError, readObsidianHelp } from "./obsidian-help.js";
import { REFERENCE_QUERY_TOOL_NAME, registerReferenceQuery, type ReferenceQueryUseCase,
  type OutgoingQueryUseCase, type UnresolvedQueryUseCase } from "./reference-query.js";

export const MCP_SERVER_NAME = "obsidian-server-mcp";
export const MCP_SERVER_VERSION = "0.2.0";
export const OBSIDIAN_HELP_TOOL_NAME = "obsidian_help";
export const SEARCH_QUERY_TOOL_NAME = "search_query";
export const SEARCH_QUERY_TEXT_TOOL_NAME = "search_query_text";
export const TAG_LIST_TOOL_NAME = "tag_list";
export const VAULT_GET_DOCUMENT_MAP_TOOL_NAME = "vault_get_document_map";
export const VAULT_GET_DOCUMENT_MAP_TEXT_TOOL_NAME = "vault_get_document_map_text";
export const VAULT_LIST_TOOL_NAME = "vault_list";
export const VAULT_LIST_TEXT_TOOL_NAME = "vault_list_text";
export const VAULT_READ_TOOL_NAME = "vault_read";
export const VAULT_READ_TEXT_TOOL_NAME = "vault_read_text";
export const VAULT_WRITE_TOOL_NAME = "vault_write";
export const VAULT_APPEND_TOOL_NAME = "vault_append";
export const VAULT_PATCH_TOOL_NAME = "vault_patch";
export const VAULT_INSERT_HEADING_TOOL_NAME = "vault_insert_heading";
export const VAULT_REPLACE_TEXT_TOOL_NAME = "vault_replace_text";
export const VAULT_MOVE_TOOL_NAME = "vault_move";
export const VAULT_DELETE_TOOL_NAME = "vault_delete";

const version = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const versionGuard = z.string().length(16).regex(/^[0-9a-f]{16}$/u);
const mutationPreconditions = { ifMatch: version.optional(), ifMatchGuard: versionGuard.optional() };
const hasMutationPrecondition = (input: { ifMatch?: string | undefined; ifMatchGuard?: string | undefined }) =>
  input.ifMatch !== undefined || input.ifMatchGuard !== undefined;
const maxBytes = z.number().int().min(0).max(MAX_VAULT_DOCUMENT_BYTES).optional()
  .describe("Byte limit for the entire source file, even for a small target. Omit for 4 MiB. Maximum 64 MiB. Zero permits only empty files.");
const scanShape = {
  maxEntries: z.number().int().min(1).max(MAX_SEARCH_QUERY_ENTRIES).optional()
    .describe("Optional scanned-entry cap; omit for defaults."),
  maxFiles: z.number().int().min(1).max(MAX_SEARCH_QUERY_FILES).optional()
    .describe("Optional scanned-file cap; omit for defaults."),
  maxFileBytes: z.number().int().min(0).max(MAX_SEARCH_QUERY_FILE_BYTES).optional()
    .describe("Optional per-file byte cap; omit for defaults."),
  maxTotalBytes: z.number().int().min(0).max(MAX_SEARCH_QUERY_TOTAL_BYTES).optional()
    .describe("Optional scanned-byte cap, not response size; omit for defaults."),
};
const headingTree: z.ZodType<Record<string, unknown>> = z.lazy(() => z.record(z.string(), headingTree));
const fullReadOutput = z.union([
  z.object({ path: z.string(), version, versionGuard, content: z.string(), tags: z.array(z.string()), frontmatter: z.record(z.string(), z.json()),
    stat: z.object({ ctime: z.number().finite(), mtime: z.number().finite(), size: z.number().int().nonnegative() }).strict() }).strict(),
  z.object({ path: z.string(), version, versionGuard, result: z.json() }).strict(),
]);
const readInput = z.object({ path: z.string(), maxBytes,
  startLine: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
    .describe("Optional first source line, starting at 1. Cannot be combined with a semantic target."),
  endLine: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
    .describe("Inclusive last source line; defaults to startLine. Requires startLine; out-of-range lines fail."),
  targetType: z.enum(["heading", "block", "frontmatter"]).optional(),
  target: z.union([z.array(z.string()), z.string()]).optional()
    .describe('Pair with targetType. Heading: exact full map path array, or a unique heading label as string; block: ID without ^; property: key.'),
  scope: z.enum(["content", "marker", "markerAndContent"]).optional()
    .describe("Requires a target; defaults to content.") }).strict();

const linkInput = readInput.extend({
  path: readInput.shape.path.optional(),
  link: z.string().min(1).max(MAX_REFERENCE_LENGTH).optional().describe("One [[note]], [[folder/note#heading|label]] or [[note#^block]]. Use instead of path."),
  sourcePath: z.string().optional().describe("Referring note path for [[#heading]] or [[./note]]."),
}).refine(args => args.link === undefined
  ? args.path !== undefined && args.sourcePath === undefined
  : args.path === undefined && args.target === undefined && args.targetType === undefined &&
    args.startLine === undefined && args.endLine === undefined,
  { message: "Supply path or link. Omit path, line ranges and target fields for a link. Use sourcePath only with link." })
  .meta({ oneOf: [
    { required: ["path"], not: { anyOf: [{ required: ["link"] }, { required: ["sourcePath"] }] } },
    { required: ["link"], not: { anyOf: ["path", "target", "targetType", "startLine", "endLine"].map(key => ({ required: [key] })) } },
  ] });

export type VaultReadUseCase = (path: string, options?: ReadVaultNoteOptions) => Promise<VaultNoteReadResult>;
export type VaultLinkReadUseCase = (link: string, options?: ReadVaultLinkOptions) => Promise<VaultNoteReadResult>;
export type VaultListUseCase = (path?: string, options?: ListVaultEntriesOptions) => Promise<{ readonly files: readonly string[] }>;
export type VaultDocumentMapUseCase = (path: string, options?: GetVaultDocumentMapOptions) => Promise<VaultDocumentMapResult>;
export type SearchQueryUseCase = (query: unknown, options?: SearchVaultQueryOptions) => Promise<readonly SearchVaultQueryResultEntry[]>;
export type TagListUseCase = (options?: ListVaultTagsOptions) => Promise<ListVaultTagsResult>;
export interface VaultMcpServerDependencies {
  readonly getDocumentMap: VaultDocumentMapUseCase;
  readonly listEntries: VaultListUseCase;
  readonly readDocument: VaultReadUseCase;
  readonly readLink?: VaultLinkReadUseCase;
  readonly searchQuery: SearchQueryUseCase;
  readonly tagList: TagListUseCase;
  readonly referenceQuery?: ReferenceQueryUseCase;
  readonly outgoingQuery?: OutgoingQueryUseCase;
  readonly unresolvedQuery?: UnresolvedQueryUseCase;
  /** Mutations use the shared core store and deployment filesystem permissions. */
  readonly mutations?: VaultMutationStore;
  readonly readBinary?: VaultBinaryReadUseCase;
  readonly createBinaryLink?: VaultBinaryLinkProvider;
}
/** Tool registration supplied only to trusted embedding code. */
export type RegisterVaultTool = <I extends z.ZodRawShape>(
  name: string, description: string, input: z.ZodObject<I>, output: z.ZodType,
  run: (args: z.infer<z.ZodObject<I>>) => Promise<unknown>, mapError: (error: unknown) => CallToolResult,
  mutation?: { readonly destructive: boolean; readonly idempotent: boolean },
  textOnly?: boolean, present?: (result: unknown) => CallToolResult,
) => void;

export interface VaultHostExtensions {
  /** A short trusted reminder shown before writes and at the top of help. */
  readonly scopeNotice?: string;
  readonly registerTools?: (register: RegisterVaultTool, presentText?: (result: { content: string }) => CallToolResult) => void;
  readonly guideTitles?: Readonly<Record<string, string>>;
  readonly help?: (topic: string, defaultText: () => string) => string;
  /** Trusted path policy or write lease. Reject or invoke apply once. No source text is supplied. */
  readonly withMutation?: <T>(toolName: string, target: { readonly path: string; readonly destination?: string; readonly directory?: true },
    apply: () => Promise<T>) => Promise<T>;
  /** Required alongside withMutation to authorize indirect note edits under the same lease. */
  readonly allowLinkUpdate?: (path: string) => boolean;
  /** Called only after publication. Failure cannot turn a saved file into a failed write. */
  readonly writeNotice?: (path: VaultMutationResult["path"]) => string | undefined;
}

export interface VaultMcpServerOptions {
  readonly extensions?: VaultHostExtensions;
  /** Legacy exposes the original tokens and requires explicit text write guards. */
  readonly versionMode?: "managed" | "legacy";
  /** Opt-in text-only reading; shares the existing reader and authorization boundary. */
  readonly enableTextRead?: boolean;
  /** Present tool results as text, with raw read bodies and native attachment blocks. */
  readonly toolProfile?: "standard" | "text";
}

function semanticError(error: unknown, toolName: string, targetType?: unknown, textProfile = false): CallToolResult | undefined {
  if (!(error instanceof VaultTextError || error instanceof VaultSemanticError || error instanceof EngineError)) return undefined;
  const code = error instanceof EngineError ? error.name : error.code;
  const mapToolName = textProfile ? VAULT_GET_DOCUMENT_MAP_TEXT_TOOL_NAME : VAULT_GET_DOCUMENT_MAP_TOOL_NAME;
  let message = error instanceof EngineError ? "Markdown operation failed: " + error.name : error.message;
  if (error instanceof TargetNotFoundError && toolName === VAULT_INSERT_HEADING_TOOL_NAME) {
    message = `Heading insertion parent or placement anchor not found. Use exact full paths from ${mapToolName}. A before/after anchor must be an existing direct child of parent; deeper descendants and headings under another parent are not valid anchors. Use null or [] for the document root.`;
  } else if (error instanceof TargetNotFoundError && targetType === "heading") {
    const readTool = toolName === VAULT_READ_TOOL_NAME || toolName === VAULT_READ_TEXT_TOOL_NAME;
    message = `Heading target${readTool ? "" : " or body block"} not found. Use the full heading path from the top level, e.g. ["Guide","Setup"], copying exact keys from ${mapToolName}. ${readTool
      ? 'For a raw heading label that is unique in the document, you can instead pass a string target, e.g. "Setup". String labels match exactly and case-sensitively; #anchor and file#anchor syntax is not resolved. Arrays remain exact full paths.'
      : "If within is set, also check its body-block index."}`;
  }
  const payload = { error: { code: "vault_semantic." + code, message,
    ...(error instanceof VaultSemanticError && error.details !== undefined ? { details: error.details } : {}) } };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
}

export function createVaultMcpServer(dependencies: VaultMcpServerDependencies, options: VaultMcpServerOptions = {}): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION });
  const textProfile = options.toolProfile === "text";
  const { extensions } = options;
  const writeNotice = extensions?.writeNotice;
  const managed = options.versionMode !== "legacy";
  // A request-scoped HTTP host may supply a persistent per-grant store. A
  // shared base store never implicitly shares a read across MCP instances.
  const base = dependencies.mutations;
  if (!managed && base?.managed) throw new Error("Legacy mode requires an explicit-guard store");
  const mutations = managed && base && !base.managed ? base.forConnection() : base;
  const tracking = managed ? { rememberBinary: (path: string, version: ReturnType<typeof parseContentVersion>) =>
    mutations?.rememberRead(path, version) } : undefined;
  const outputVersions = managed ? { version: version.optional(), versionGuard: versionGuard.optional() } : { version, versionGuard };
  const readOutput = managed ? z.union([fullReadOutput.options[0].extend(outputVersions),
    fullReadOutput.options[1].extend(outputVersions)]) : fullReadOutput;
  const helpToolNames: string[] = [];
  const guideTitles = extensions?.guideTitles ?? {};
  const helpOptions = { toolNames: helpToolNames, textProfile, legacyTextRead: options.enableTextRead === true, managed, guideTitles };
  if (dependencies.referenceQuery) {
    registerReferenceQuery(server, dependencies.referenceQuery, textProfile, tracking,
      dependencies.outgoingQuery, dependencies.unresolvedQuery);
    helpToolNames.push(REFERENCE_QUERY_TOOL_NAME);
  }
  function register<I extends z.ZodRawShape>(name: string, description: string, input: z.ZodObject<I>, output: z.ZodType,
    run: (args: z.infer<z.ZodObject<I>>) => Promise<unknown>, mapError: (error: unknown, args: z.infer<z.ZodObject<I>>) => CallToolResult,
    mutation?: { readonly destructive: boolean; readonly idempotent: boolean }, textOnly = textProfile,
    present?: (result: unknown, args: z.infer<z.ZodObject<I>>) => CallToolResult): void {
    helpToolNames.push(name);
    const write = managed && Object.hasOwn(input.shape, "ifMatch");
    const versioned = managed && (write || name === VAULT_READ_TOOL_NAME || name === VAULT_READ_TEXT_TOOL_NAME || name === VAULT_GET_DOCUMENT_MAP_TOOL_NAME ||
      name === VAULT_GET_DOCUMENT_MAP_TEXT_TOOL_NAME || name === SEARCH_QUERY_TOOL_NAME || name === SEARCH_QUERY_TEXT_TOOL_NAME);
    const schema = versioned ? everydayInput(input) : input;
    if (extensions?.scopeNotice && (mutation || name === OBSIDIAN_HELP_TOOL_NAME)) {
      description = extensions.scopeNotice + " " + description;
    }
    server.registerTool(name, { description, inputSchema: schema, ...(textOnly ? {} : { outputSchema: output }),
      annotations: { readOnlyHint: mutation === undefined, destructiveHint: mutation?.destructive ?? false,
        idempotentHint: mutation?.idempotent ?? true, openWorldHint: false } },
      async (args: unknown): Promise<CallToolResult> => {
        try {
          const { includeVersion, ...request } = args as Record<string, unknown>;
          const apply = () => run(request as z.infer<z.ZodObject<I>>);
          const raw = mutation && extensions?.withMutation && typeof request["path"] === "string"
            ? await extensions.withMutation(name, {
              path: request["path"],
              ...(name === VAULT_MOVE_TOOL_NAME && request["directory"] !== undefined && { directory: true as const }),
              ...(typeof request["destination"] === "string" && { destination: request["destination"] }),
            }, apply)
            : await apply();
          const result = versioned && includeVersion !== true ? withoutVersions(raw) : raw;
          if (writeNotice && name === VAULT_WRITE_TOOL_NAME) {
            // The file is already saved. Validate before the SDK checks the standard
            // response, and keep the original receipt if presentation fails.
            try {
              const saved = result as Pick<VaultMutationResult, "path">;
              const notice = writeNotice(saved.path);
              if (notice) {
                const checked = output.parse({ ...saved, notice });
                return textOnly ? { content: [{ type: "text", text: JSON.stringify(checked) }] }
                  : { content: [], structuredContent: checked as CallToolResult["structuredContent"] };
              }
            } catch { /* Fall through to the unchanged successful result. */ }
          }
          // Keep output validation even though the compatibility tool advertises no output schema.
          if (textOnly) {
            const validated = output.parse(result);
            return present ? present(validated, args as z.infer<z.ZodObject<I>>)
              : { content: [{ type: "text", text: JSON.stringify(validated) }] };
          }
          return { content: [], structuredContent: result as CallToolResult["structuredContent"] };
        } catch (error) {
          if (write) {
            const values = args as Record<string, unknown>;
            const conflict = managedMutationError(error, values, textProfile);
            if (conflict) return conflict;
          }
          return semanticError(error, name, (args as { targetType?: unknown }).targetType, textProfile) ?? mapError(error, args as z.infer<z.ZodObject<I>>);
        }
      });
  }
  const extraGuides = Object.keys(guideTitles);
  register(OBSIDIAN_HELP_TOOL_NAME, "Get a guide or tool manual. Omit topic for the index." +
    (extraGuides.length ? " Additional guides: " + extraGuides.join(", ") + "." : ""),
    z.object({ topic: z.string().optional().describe("Exact guide topic or tool name.") }).strict(), z.object({ text: z.string() }).strict(),
    async ({topic}) => {
      const manual = () => readObsidianHelp(topic, helpOptions).text;
      const text = topic && extensions?.help ? extensions.help(topic, manual) : manual();
      return { text: extensions?.scopeNotice ? extensions.scopeNotice + "\n\n" + text : text };
    },
    error => mapObsidianHelpError(error, helpOptions));
  const listInput = z.object({ path: z.string().optional(),
    maxEntries: z.number().int().min(1).max(MAX_VAULT_LIST_ENTRIES).optional() }).strict();
  const listOutput = z.object({ files: z.array(z.string()) }).strict();
  const runList = ({path, maxEntries}: z.infer<typeof listInput>) =>
    dependencies.listEntries(path ?? "", maxEntries === undefined ? {} : {maxEntries});
  if (!textProfile) {
    register(VAULT_LIST_TOOL_NAME, 'List a Vault directory; omit path or use "" for root. Directory names end in /. Protected/symlink entries are omitted; overflow errors, never truncation.',
      listInput, listOutput, runList, mapVaultListToolError);
  } else {
    register(VAULT_LIST_TEXT_TOOL_NAME, "List a Vault directory as text-only JSON. Same inputs, path rules and entry limits as vault_list; directory names end in /. Overflow errors, never truncation.",
      listInput, listOutput, runList, mapVaultListToolError, undefined, true);
  }
  const readSchema = dependencies.readLink ? linkInput : readInput;
  const runRead = async ({path, link, sourcePath, ...readOptions}: z.infer<typeof linkInput>) => {
    if (link !== undefined && dependencies.readLink) {
      let result: VaultNoteReadResult;
      try { result = await dependencies.readLink(link, defined({ ...readOptions, sourcePath }) as ReadVaultLinkOptions); }
      catch (error) {
        if (managed && error instanceof VaultDocumentNotFoundError) mutations?.forgetMissing(error.inputPath);
        throw error;
      }
      const note = fullReadOutput.parse(result);
      if (managed && "content" in note) mutations?.rememberRead(note.path, parseContentVersion(note.version));
      return note;
    }
    if (path === undefined) throw new VaultSemanticError("invalid_link", "Specify a path or a supported link.");
    const track = managed && readOptions.targetType === undefined &&
      readOptions.startLine === undefined && readOptions.endLine === undefined ? mutations : undefined;
    let note: VaultNoteReadResult;
    try { note = await dependencies.readDocument(path, defined(readOptions) as ReadVaultNoteOptions); }
    catch (error) {
      if (error instanceof VaultDocumentNotFoundError && error.inputPath === path) track?.forgetMissing(path);
      throw error;
    }
    if (track) {
      const checked = fullReadOutput.parse(note);
      if (!("content" in checked) || checked.path !== path) throw new Error("Unexpected whole-file read result");
      track.rememberRead(path, parseContentVersion(checked.version));
    }
    return note;
  };
  const linkHint = dependencies.readLink ? " Pass one [[note#heading]] as link instead of path to follow it." : "";
  const managedRead = "Read a whole note, a semantic target or an inclusive startLine/endLine range. Only a whole-file read records review on this connection for file replacement, moves and deletion." + linkHint;
  if (!textProfile) {
    register<typeof readInput.shape | typeof linkInput.shape>(VAULT_READ_TOOL_NAME, managed
      ? managedRead
      : "Read a Vault text file, semantic target or inclusive startLine/endLine range with version and versionGuard. Heading arrays are exact vault_get_document_map paths; a string label must be unique in the document. Targeted heading levels are relative." + (linkHint || " No link graph."),
      readSchema, readOutput, runRead, mapVaultReadToolError);
  }
  if (textProfile || options.enableTextRead === true) {
    register<typeof readInput.shape | typeof linkInput.shape>(VAULT_READ_TEXT_TOOL_NAME, managed ? (textProfile
      ? managedRead + " Returns metadata JSON then reader text. Frontmatter targets stay typed JSON."
      : managedRead + " Returns one JSON text block.") : textProfile
      ? "Read a Vault text file, semantic target or inclusive startLine/endLine range. Full-file, line-range and heading/block reads return two text blocks: metadata JSON with textField naming content/result, then unchanged reader text. Frontmatter stays typed JSON. Heading arrays are exact vault_get_document_map_text paths; a string label must be unique. Same limits and versions. Targeted heading levels are relative; copy replacement text from a full-file or line read."
      : "Read a Vault text file, semantic target or inclusive startLine/endLine range as text-only JSON. Same inputs, limits and versions as vault_read. Heading arrays are exact vault_get_document_map paths; a string label must be unique. Targeted heading levels are relative.",
      readSchema, readOutput, runRead, mapVaultReadToolError, undefined, true,
      textProfile ? (result, args) => presentReadText(result as z.infer<typeof readOutput>, args.targetType) : undefined);
  }
  const documentMapInput = z.object({ path: z.string(), maxBytes,
    maxHeadings: z.number().int().min(1).max(MAX_DOCUMENT_MAP_HEADINGS).optional() }).strict();
  const documentMapOutput = z.object({ path: z.string(), ...outputVersions, headings: headingTree,
    blocks: z.array(z.string()), frontmatterFields: z.array(z.string()) }).strict();
  const runDocumentMap = ({path, ...mapOptions}: z.infer<typeof documentMapInput>) =>
    dependencies.getDocumentMap(path, defined(mapOptions) as GetVaultDocumentMapOptions);
  const mapDocumentMapError = (error: unknown, args: z.infer<typeof documentMapInput>) => mapVaultDocumentMapToolError(error, args.path);
  if (!textProfile) {
    register(VAULT_GET_DOCUMENT_MAP_TOOL_NAME, managed ? "Get heading paths, block IDs and property names. Use exact keys for targeted reads and patches." : "Get heading paths, block IDs, property names, version and versionGuard. Copy returned keys unchanged for targeted reads/patches.",
      documentMapInput, documentMapOutput, runDocumentMap, mapDocumentMapError);
  } else {
    register(VAULT_GET_DOCUMENT_MAP_TEXT_TOOL_NAME, managed ? "Get heading paths, block IDs and property names as text-only JSON. Copy exact keys for targeted reads and patches." : "Get heading paths, block IDs, property names, version and versionGuard as text-only JSON. Same inputs and limits as vault_get_document_map. Copy returned keys unchanged for targeted reads/patches.",
      documentMapInput, documentMapOutput, runDocumentMap, mapDocumentMapError, undefined, true);
  }
  const searchInput = z.object({ ...scanShape, query: z.record(z.string(), z.json()),
    invalidDocuments: z.literal("report").optional()
      .describe('Omit to stop on the first error. "report" skips whole notes with invalid frontmatter or unsupported YAML. Check report.complete. Skipped names can repeat. Report them to the user without opening or repairing notes.'),
    scope: z.object({ directory: z.string(), recursive: z.boolean() }).strict().optional()
      .describe('Optional scan scope; omit for a recursive whole-Vault scan. directory "" is root; recursive=false scans only direct child files.'),
    maxResults: z.number().int().min(1).max(MAX_SEARCH_QUERY_RESULTS).optional()
      .describe("Optional match cap, not truncation; omit for defaults.") }).strict();
  const matchLine = z.object({
    line: z.number().int().positive(), text: z.string().min(1).max(MAX_MATCH_TEXT_LENGTH),
    truncated: z.literal(true).optional(),
  }).strict();
  const searchReport = z.object({
    complete: z.boolean(),
    evaluated: z.number().int().nonnegative().describe("Notes evaluated, including nonmatches."),
    skipped: z.number().int().nonnegative().describe("Notes skipped without evaluation. Their query results are unknown."),
    details: z.array(z.object({
      filename: z.string().regex(/^[^/\\:\u0000-\u001f\u007f]+\.[mM][dD]$/u),
      reason: z.enum(["invalid_frontmatter", "unsupported_yaml"]),
    }).strict()).max(MAX_SEARCH_QUERY_REPORT_DETAILS),
    detailsTruncated: z.boolean(),
  }).strict().refine(({ complete, skipped, details, detailsTruncated }) =>
    complete === (skipped === 0) && details.length === Math.min(skipped, MAX_SEARCH_QUERY_REPORT_DETAILS) &&
    detailsTruncated === (skipped > details.length));
  const searchOutput = z.object({ report: searchReport.optional(), results: z.array(z.object({
    filename: z.string(), ...outputVersions, result: z.json(),
    matches: z.array(matchLine).min(1).max(MAX_MATCH_LINES).optional(),
    moreLines: z.literal(true).optional(),
  }).strict()) }).strict();
  const runSearch = async ({ query, invalidDocuments, ...searchOptions }: z.infer<typeof searchInput>) => {
    const options = defined(searchOptions) as SearchVaultQueryOptions;
    if (invalidDocuments === undefined) return { results: await dependencies.searchQuery(query, options) };

    // A host that drops the callback cannot attest to coverage. Never infer it from matches.
    let received: SearchVaultQueryReport | undefined;
    const results = await dependencies.searchQuery(query, {
      ...options, onInvalidDocumentsReport: report => { received = report; },
    });
    const report = searchReport.parse(received);
    if (report.evaluated < results.length || report.evaluated + report.skipped > (options.maxFiles ?? DEFAULT_SEARCH_QUERY_MAX_FILES)) {
      throw new Error("Inconsistent search coverage");
    }
    return { report, results };
  };
  const searchDescription = 'JsonLogic over path, content, tags, frontmatter and stat. Only scope narrows the scan. Path/glob predicates filter results. ' +
    'Truthy results for {"query":{"in":["word",{"var":"content"}]}} may include excerpts with line numbers from up to three body lines per note. Overflow fails the query.';
  if (!textProfile) {
    register(SEARCH_QUERY_TOOL_NAME, "Query Markdown with " + searchDescription,
      searchInput, searchOutput, runSearch, mapSearchQueryToolError);
  } else {
    register(SEARCH_QUERY_TEXT_TOOL_NAME, "Query Markdown as text-only JSON. " + searchDescription,
      searchInput, searchOutput, runSearch, mapSearchQueryToolError, undefined, true);
  }
  register(TAG_LIST_TOOL_NAME, "List tags and parent tags with per-file counts; names omit #. Scan/result limits fail explicitly. Inline recognition may differ from Obsidian Desktop.",
    z.object({ ...scanShape, maxTags: z.number().int().min(1).max(MAX_TAG_LIST_TAGS).optional()
      .describe("Optional unique-tag cap including parents; omit for defaults.") }).strict(),
    z.object({ tags: z.array(z.object({ name: z.string(), count: z.number().int().positive() }).strict()) }).strict(),
    (options) => dependencies.tagList(defined(options) as ListVaultTagsOptions), mapTagListToolError);
  if (mutations) {
    const checkGuard = (input: Parameters<typeof hasMutationPrecondition>[0]) => managed || hasMutationPrecondition(input);
    const mutationOutput = z.object({ message: z.literal("OK"), path: z.string(), ...outputVersions,
      beforeSizeBytes: z.number().int().nonnegative(), sizeBytes: z.number().int().nonnegative(), created: z.boolean(),
      warnings: z.array(z.object({ code: z.enum(["heading-depth-overflow", "temporary_cleanup_failed"]), message: z.string() }).strict()).optional(),
    }).strict();
    const writeOutput = writeNotice ? mutationOutput.extend({ notice: z.string().optional() }) : mutationOutput;
    const textInput = z.object({ path: z.string(), content: z.string().max(MAX_VAULT_DOCUMENT_BYTES), ...mutationPreconditions }).strict();
    register(VAULT_WRITE_TOOL_NAME, managed ? "Create a UTF-8 file or replace one after reading it in full on this connection. Creates parents. Review any conflict before saving."
      : "Create or replace UTF-8 text. Existing files require ifMatch or ifMatchGuard (copy versionGuard). Creates parents. Binary/NUL refused; no automatic retry.",
      textInput, writeOutput,
      ({ path, content, ...preconditions }) => mutations.write(path, content, defined(preconditions)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: true, idempotent: true });
    register(VAULT_APPEND_TOOL_NAME, managed ? "Append to the current UTF-8 text without a prior read. Creates missing files and adds a missing final LF before the new text."
      : "Append UTF-8 text; creates missing files. Existing files require ifMatch or ifMatchGuard (copy versionGuard); missing final LF is added first. Binary/NUL refused; no automatic retry.",
      textInput, mutationOutput,
      ({ path, content, ...preconditions }) => mutations.append(path, content, defined(preconditions)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: false, idempotent: false });
    register(VAULT_REPLACE_TEXT_TOOL_NAME, managed ? "Replace one unique, case-sensitive literal in the current UTF-8 file. Empty newText deletes. On no match, check details.difference if present and reread the line with startLine."
      : `Replace one unique, case-sensitive literal match in an existing UTF-8 file. Copy exact oldText from a whole-file ${textProfile ? VAULT_READ_TEXT_TOOL_NAME : VAULT_READ_TOOL_NAME} or a source line read. Copy version as ifMatch or versionGuard as ifMatchGuard. Empty newText deletes. Difference hints never trigger a retry.`,
      z.object({ path: z.string(), oldText: z.string().max(MAX_TEXT_REPLACEMENT_INPUT_BYTES),
        newText: z.string().max(MAX_TEXT_REPLACEMENT_INPUT_BYTES), ...mutationPreconditions }).strict()
        .refine(checkGuard, { message: "Requires ifMatch or ifMatchGuard" }),
      mutationOutput.extend({ replacementCount: z.literal(1) }).strict(),
      ({ path, oldText, newText, ...preconditions }) => mutations.replaceText(path, oldText, newText, defined(preconditions)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: true, idempotent: false });
    const headingAddress = z.array(z.string()).nullable();
    const siblingAddress = z.array(z.string()).min(1);
    register(VAULT_INSERT_HEADING_TOOL_NAME, "Insert a heading under an exact parent at first/last or before/after a direct child. Returns headingPath and headingLevel." +
      (managed ? "" : " Requires ifMatch or ifMatchGuard."),
      z.object({ path: z.string(), parent: headingAddress.describe("Exact full map path of the parent heading; null or [] inserts a top-level H1 at document root."),
        place: z.union([z.enum(["first", "last"]), z.object({ before: siblingAddress }).strict(), z.object({ after: siblingAddress }).strict()]),
        title: z.string().min(1).max(MAX_VAULT_DOCUMENT_BYTES), body: z.string().max(MAX_VAULT_DOCUMENT_BYTES)
          .describe("Markdown below the new heading. # starts a child of the newly inserted heading and ## starts its grandchild."),
        ...mutationPreconditions }).strict().refine(checkGuard, { message: "Requires ifMatch or ifMatchGuard" }),
      mutationOutput.extend({ headingPath: z.array(z.string()).min(1), headingLevel: z.number().int().min(1).max(6) }),
      ({ path, ...instruction }) => mutations.insertHeading(path, defined(instruction)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: false, idempotent: false });
    register(VAULT_PATCH_TOOL_NAME, managed ? "Patch a heading by full path, a block by ID or a property by key. First read the current file in full on this connection. Only pure heading/block append or prepend with no within can skip that read."
      : "Patch a heading, block or property by exact map key. Supply ifMatch or ifMatchGuard from a read or map. No automatic retry.",
      z.object({ path: z.string(), targetType: z.enum(["heading", "block", "frontmatter"]),
        target: z.union([headingAddress, z.string()])
          .describe("Use an exact heading path array (null or [] for root), a block ID without ^ or a property key. JSON-encoded path arrays work. A unique heading label alone works only for reads."),
        within: z.number().int().optional().describe("Direct body block index under a heading, starting at zero. Negative indexes count from the end."),
        operation: z.enum(["replace", "prepend", "append", "delete"]),
        scope: z.enum(["content", "marker", "markerAndContent", "parent"]).optional()
          .describe("For headings, omit within to use relative levels. In content (default), # is one level below the target. In markerAndContent, # is one level below its actual parent."),
        content: z.string().max(MAX_VAULT_DOCUMENT_BYTES).optional(),
        value: z.json().optional().describe("Typed JSON for a frontmatter value. Use content to rename a key."),
        destination: z.object({ parent: headingAddress, place: z.union([z.enum(["first", "last"]),
          z.object({ before: headingAddress }).strict(), z.object({ after: headingAddress }).strict()]) }).strict().optional()
          .describe("Heading move only: operation=replace, scope=parent; omit content."),
        ...mutationPreconditions, createTargetIfMissing: z.boolean().optional(), rejectIfContentPreexists: z.boolean().optional(),
        allowSubtreeReplacement: z.boolean().optional()
          .describe("Explicitly allow heading content or whole-section replacement to remove child sections."),
      }).strict().refine(checkGuard, { message: "Requires ifMatch or ifMatchGuard" }), mutationOutput,
      ({ path, ...instruction }) => mutations.patch(path, defined(instruction)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: true, idempotent: false });
    const moves = mutations.directoryMovesForConnection();
    register(VAULT_MOVE_TOOL_NAME, (managed ? "Read a file in full before moving it. To replace a destination, read it in full too and set allowOverwrite."
      : "File moves create parents. Overwrite requires allowOverwrite. ifMatch or ifMatchGuard checks source only.") +
      " For a directory use directory=preview, review link impact, then directory=confirm with confirmationToken on this connection. Parent must exist. No directory merge or overwrite. A trailing / keeps the name. Optional updateLinks=true on both calls previews then repairs Wikilinks for files or directories. For files add the token on the second call. No overwrite with link updates.",
      moveInput(mutationPreconditions), moveOutput,
      ({ path, destination, directory, confirmationToken, updateLinks, ...options }) => updateLinks
        ? moves.linkedMove(path, destination, !!directory, confirmationToken, defined(options),
            extensions?.allowLinkUpdate ?? (extensions?.withMutation ? undefined : () => true))
        : directory === "preview" ? moves.preview(path, destination)
          : directory === "confirm" ? moves.confirm(path, destination, confirmationToken!)
            : mutations.move(path, destination, defined(options)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: true, idempotent: false });
    register(VAULT_DELETE_TOOL_NAME, managed ? "Read the file in full before deleting. Defaults to Vault .trash. permanent=true bypasses trash. A separate backup is retained for 30 days in either case."
      : "Delete a file to recoverable Vault .trash; permanent=true is irreversible. ifMatch or ifMatchGuard (copy versionGuard) checks source. No automatic retry or permanent fallback.",
      z.object({ path: z.string(), permanent: z.boolean().optional(), ...mutationPreconditions }).strict(),
      z.discriminatedUnion("permanent", [
        z.object({ message: z.literal("OK"), path: z.string(), permanent: z.literal(false), trashPath: z.string() }).strict(),
        z.object({ message: z.literal("OK"), path: z.string(), permanent: z.literal(true) }).strict(),
      ]),
      ({ path, ...options }) => mutations.delete(path, defined(options)),
      (error, args) => mapVaultMutationToolError(error, args.path), { destructive: true, idempotent: false });
  }
  if (dependencies.readBinary) {
    registerVaultBinaryTool(server, dependencies.readBinary, dependencies.createBinaryLink, textProfile, tracking);
    helpToolNames.push(VAULT_READ_BINARY_TOOL_NAME);
  }
  extensions?.registerTools?.(register, textProfile ? presentContentText : undefined);
  if (managed && mutations && !base?.managed) {
    const stop = mutations.startBackupMaintenance();
    const onclose = server.server.onclose;
    server.server.onclose = () => { stop(); onclose?.(); };
  }
  return server;
}

// The caller has already filtered and validated the visible content.
function presentContentText({ content, ...metadata }: { content: string }): CallToolResult {
  return { content: [
    { type: "text", text: JSON.stringify({ ...metadata, textField: "content" }) },
    { type: "text", text: content },
  ] };
}

function presentReadText(result: { content: string } | { result: unknown }, targetType?: string): CallToolResult {
  if ("content" in result) return presentContentText(result);
  if (targetType !== "frontmatter" && typeof result.result === "string") {
    const { result: body, ...metadata } = result;
    return { content: [
      { type: "text", text: JSON.stringify({ ...metadata, textField: "result" }) },
      { type: "text", text: body },
    ] };
  }
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function defined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
