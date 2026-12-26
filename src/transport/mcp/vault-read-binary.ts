import { McpServer, ResourceTemplate, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  VaultBinaryError, type ReadVaultBinaryOptions, type VaultBinaryReference, type VaultBinaryResult,
} from "../../core/binary/read-vault-binary.js";
import type { ContentVersion } from "../../core/version/content-version.js";
import { toKnownVaultReadToolErrorPayload } from "./vault-read-errors.js";

export const VAULT_READ_BINARY_TOOL_NAME = "vault_read_binary";
export const MAX_BINARY_LINK_LIFETIME_MS = 15 * 60 * 1000;
export type VaultBinaryReadUseCase = (path: string, options?: ReadVaultBinaryOptions) => Promise<VaultBinaryResult>;

/**
 * Deployment-owned capability: issue a short-lived HTTPS URL for this one file.
 * Used by non-preview auto downloads, explicit links and image preview fallbacks.
 * Required for non-PDF generic attachment delivery, even for small files.
 * The URL must deliver original bytes directly, without an HTML/login wrapper.
 * The download handler must enforce the same caller identity, path sandbox and
 * current filesystem read permissions on every request. When version is present,
 * serve those exact bytes or refuse a changed file. Never publish the Vault root.
 * Reapply core's assertBinaryPath policy at download time, including for old URLs.
 * No URL host, signing key, HTTP server or public-download policy lives in core.
 */
export type VaultBinaryLinkProvider = (file: VaultBinaryReference) => Promise<{
  readonly uri: string;
  readonly expiresAt: string;
}>;

const version = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const versionGuard = z.string().length(16).regex(/^[0-9a-f]{16}$/u);
const base = { path: z.string(), mimeType: z.string(), sizeBytes: z.number().int().nonnegative() };
const linkOutput = { ...base, delivery: z.literal("link"), uri: z.string(), expiresAt: z.string(),
  reason: z.enum(["requested", "download", "too_large", "image_preview_unavailable"]) };
const imageOutput = z.object({ ...base, version, versionGuard, delivery: z.literal("image"), outputMimeType: z.literal("image/webp"),
  outputSizeBytes: z.number().int().nonnegative(), width: z.number().int().positive(), height: z.number().int().positive(),
  preview: z.literal(true), firstFrameOnly: z.boolean() }).strict();
const bytesOutput = z.object({ ...base, version, versionGuard, delivery: z.literal("bytes"), uri: z.string() }).strict();
const output = z.union([
  imageOutput, bytesOutput,
  z.object({ ...linkOutput, version, versionGuard }).strict(),
  z.object(linkOutput).strict(),
]);
const managedOutput = z.union([imageOutput.omit({ version: true, versionGuard: true }),
  bytesOutput.omit({ version: true, versionGuard: true }), ...output.options]);
const input = z.object({ path: z.string(), as: z.enum(["auto", "bytes", "link"]).optional()
  .describe("auto (default) returns a raster preview or download link. bytes returns the complete original up to 4 MiB. link requests a host-provided HTTPS download.") }).strict();
const advancedInput = input.extend({ includeVersion: z.boolean().optional() })
  .meta({ properties: z.toJSONSchema(input, { io: "input" }).properties });

export function registerVaultBinaryTool(
  server: McpServer, readBinary: VaultBinaryReadUseCase, createLink?: VaultBinaryLinkProvider, textOnly = false,
  managed?: { rememberBinary(path: string, version: ContentVersion): void },
): void {
  server.registerTool(VAULT_READ_BINARY_TOOL_NAME, {
    description: "Read images and attachments. PDF is unsupported in every mode. Use the client's native upload for PDFs." +
      (managed ? " Only explicit bytes delivery records a complete read for moves or deletion." : ""),
    inputSchema: managed ? advancedInput : input,
    ...(textOnly ? {} : { outputSchema: managed ? managedOutput : output }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args): Promise<CallToolResult> => {
    try {
      const { path, as, includeVersion } = args as z.infer<typeof advancedInput>;
      const file = await readBinary(path, as === undefined ? {} : { as });
      const result = await binaryToolResult(file, createLink);
      const metadata = textOnly || managed ? output.parse(result.structuredContent) : result.structuredContent;
      const presented = managed && !includeVersion ? withoutVersions(metadata as z.infer<typeof output>) : metadata;
      const response: CallToolResult = textOnly
        ? { content: [{ type: "text", text: JSON.stringify(presented) }, ...result.content] }
        : { ...result, structuredContent: presented as CallToolResult["structuredContent"] };
      if (managed && as === "bytes" && file.kind === "bytes" && file.path === path && file.data.byteLength === file.sizeBytes) {
        managed.rememberBinary(file.path, file.version);
      }
      return response;
    }
    catch (error) { return mapVaultBinaryError(error); }
  });

  // Explicit bytes resources contain the whole payload. Clients that choose to read
  // their URI again use the same guarded byte reader and exact-byte version.
  server.registerResource("vault_attachment",
    new ResourceTemplate("obsidian-vault://attachment/{path}?version={version}", { list: undefined }),
    { description: "Version-pinned non-PDF attachment bytes up to 4 MiB; paths are Vault-relative." },
    async (uri) => {
      try {
        const path = decodeURIComponent(uri.pathname.slice(1));
        const expected = uri.searchParams.get("version");
        if (!expected || !version.safeParse(expected).success || uri.href !== binaryResourceUri(path, expected)) {
          throw new BinaryDeliveryError("invalid_resource", "Invalid attachment resource URI");
        }
        const result = await readBinary(path, { as: "bytes" });
        if (result.kind !== "bytes") throw new Error("Unexpected binary reader response");
        if (result.version !== expected) throw new BinaryDeliveryError("version_conflict", "Attachment changed; call vault_read_binary again");
        return { contents: [{ uri: uri.href, mimeType: result.mimeType, blob: result.data.toString("base64") }] };
      } catch (error) {
        const mapped = toVaultBinaryErrorPayload(error);
        // Resource errors are protocol errors, not tool results. Never forward raw exceptions.
        throw new Error(mapped.error.code + ": " + mapped.error.message);
      }
    });
}

function withoutVersions(metadata: z.infer<typeof output>) {
  const { version, versionGuard, ...visible } = metadata as z.infer<typeof output> & { version?: string; versionGuard?: string };
  return visible;
}

async function binaryToolResult(result: VaultBinaryResult, createLink?: VaultBinaryLinkProvider): Promise<CallToolResult> {
  const info: VaultBinaryReference = { path: result.path, mimeType: result.mimeType, sizeBytes: result.sizeBytes,
    ...(result.version === undefined ? {} : { version: result.version,
      ...(result.versionGuard === undefined ? {} : { versionGuard: result.versionGuard }) }) };
  if (result.kind === "image") {
    return { content: [{ type: "image", data: result.data.toString("base64"), mimeType: result.outputMimeType }],
      structuredContent: { ...info, delivery: "image", outputMimeType: result.outputMimeType,
        outputSizeBytes: result.data.byteLength, width: result.width, height: result.height,
        preview: true, firstFrameOnly: result.firstFrameOnly } };
  }
  if (result.kind === "bytes") {
    const uri = binaryResourceUri(result.path, result.version);
    return { content: [{ type: "resource", resource: { uri, mimeType: result.mimeType, blob: result.data.toString("base64") } }],
      structuredContent: { ...info, delivery: result.kind, uri } };
  }
  if (!createLink) throw new BinaryDeliveryError("link_unavailable",
    "This attachment needs a link (" + result.reason + "); no deployment link provider is configured. See obsidian_help topic binary.");
  let link;
  try { link = await createLink(Object.freeze(info)); }
  catch { throw new BinaryDeliveryError("link_failed", "Attachment link could not be created"); }
  let uri: URL;
  const expiry = Date.parse(link.expiresAt);
  const now = Date.now();
  try { uri = new URL(link.uri); }
  catch { throw new BinaryDeliveryError("invalid_link", "Deployment returned an invalid attachment link"); }
  if (uri.protocol !== "https:" || uri.username || uri.password || uri.hash ||
      !Number.isFinite(expiry) || expiry <= now || expiry - now > MAX_BINARY_LINK_LIFETIME_MS) {
    throw new BinaryDeliveryError("invalid_link", "Attachment links require HTTPS and an expiry within 15 minutes");
  }
  const expiresAt = new Date(expiry).toISOString();
  return { content: [{ type: "resource_link", uri: uri.href, name: result.path.split("/").at(-1) ?? result.path,
    mimeType: result.mimeType, size: result.sizeBytes, description: "Original attachment; expires " + expiresAt }],
    structuredContent: { ...info, delivery: "link", uri: uri.href, expiresAt, reason: result.reason } };
}

function binaryResourceUri(path: string, version: string): string {
  return "obsidian-vault://attachment/" + encodeURIComponent(path) + "?version=" + encodeURIComponent(version);
}

class BinaryDeliveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "BinaryDeliveryError"; }
}

export function mapVaultBinaryError(error: unknown): CallToolResult {
  const payload = toVaultBinaryErrorPayload(error);
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
}

function toVaultBinaryErrorPayload(error: unknown) {
  const known = toKnownVaultReadToolErrorPayload(error);
  let payload: { error: { code: string; message: string; details?: Readonly<Record<string, boolean | number | string>> } };
  if (known) payload = { error: { ...known.error, code: known.error.code.replace(/^vault_read\./u, "vault_read_binary."),
    ...(known.error.code === "vault_read.permission_denied" ? { message: "Filesystem permission denied for this attachment" } : {}) } };
  else if (error instanceof VaultBinaryError || error instanceof BinaryDeliveryError) {
    payload = { error: { code: "vault_read_binary." + error.code, message: error.message } };
  } else payload = { error: { code: "vault_read_binary.internal_error", message: "vault_read_binary failed unexpectedly" } };
  return payload;
}
