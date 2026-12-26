import type { CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { VaultMutationError } from "../../core/mutation/mutation-errors.js";
import { VersionConflictError } from "../../core/version/content-version.js";

/** Keep validation of advanced arguments, advertise only everyday inputs. */
export function everydayInput(input: z.ZodObject) {
  const published = z.toJSONSchema(input, { io: "input" });
  const { ifMatch, ifMatchGuard, ...properties } = published.properties ?? {};
  // Extending a Zod object drops its metadata, including the path/link alternatives.
  return input.safeExtend({ includeVersion: z.boolean().optional() }).meta({ ...input.meta(), properties });
}

function stripFields({ version, versionGuard, ...visible }: Record<string, unknown>) {
  return visible;
}

/** Strip protocol metadata only. Query values, properties and note content
 * can legitimately have fields called version and versionGuard. */
export function withoutVersions(raw: unknown): unknown {
  const value = raw as Record<string, unknown>;
  return Array.isArray(value["results"])
    ? { ...value, results: value["results"].map(stripFields) }
    : stripFields(value);
}

export function managedMutationError(error: unknown, input: Record<string, unknown>, textProfile: boolean): CallToolResult | undefined {
  if (input["directory"] !== undefined || (input["updateLinks"] && error instanceof VaultMutationError &&
      error.code === "target_changed")) return undefined;
  if (input["ifMatch"] !== undefined || input["ifMatchGuard"] !== undefined) return undefined;
  const code = error instanceof VersionConflictError ? "version_conflict" :
    error instanceof VaultMutationError ? error.code : undefined;
  if (code !== "if_match_required" && code !== "version_conflict" && code !== "target_changed") return undefined;
  const read = textProfile ? "vault_read_text" : "vault_read";
  const scope = input["allowOverwrite"] ? "the source and existing destination" : "the file";
  const message = (code === "if_match_required" ? "A complete read is required. " : "The file or its location changed. ") +
    `Read ${scope} in full on this connection with ${read} (vault_read_binary as bytes for attachments) and review the change before saving.`;
  const payload = { error: { code: "vault_mutation." + code, message, details: { path: input["path"] } } };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}
