import {
  VaultPathSandbox,
  getVaultDocumentMap,
  listVaultFiles,
  listVaultTags,
  readVaultDocument,
  readVaultBinary,
  searchVaultQuery,
  queryReferences,
  queryOutgoingReferences,
  queryUnresolvedReferences,
  readLinkedVaultNote,
  type ReadVaultDocumentOptions,
} from "./core/index.js";
import { readVaultNote } from "./core/document/read-vault-note.js";
import { VaultMutationStore } from "./core/mutation/vault-mutations.js";
import { serveVaultMcpStdio } from "./transport/mcp/stdio.js";
import type { VaultHostExtensions, VaultMcpServerDependencies } from "./transport/mcp/server.js";

interface LocalVault {
  readonly sandbox: VaultPathSandbox;
  readonly mutations: VaultMutationStore;
  readonly extensions?: VaultHostExtensions;
}

export async function openLocalVault(root: string): Promise<LocalVault> {
  const sandbox = await VaultPathSandbox.create(root);
  return { sandbox, mutations: await VaultMutationStore.create(sandbox) };
}

/** Reuse the same readers and query behavior across local transports. */
export function vaultDependencies(sandbox: VaultPathSandbox, mutations: VaultMutationStore): VaultMcpServerDependencies {
  const readDocument = (inputPath: string, options?: ReadVaultDocumentOptions) =>
    readVaultDocument(sandbox, inputPath, options);
  return {
    getDocumentMap: (inputPath, options) => getVaultDocumentMap(readDocument, inputPath, options),
    listEntries: (inputPath, options) => listVaultFiles(sandbox, inputPath, options),
    readDocument: (inputPath, options) => readVaultNote(readDocument, inputPath, options),
    readLink: (link, options) => readLinkedVaultNote(sandbox, readDocument, link, options),
    searchQuery: (query, options) => searchVaultQuery(sandbox, readDocument, query, options),
    tagList: (options) => listVaultTags(sandbox, readDocument, options),
    referenceQuery: (input) => queryReferences(sandbox, readDocument, input),
    outgoingQuery: (input) => queryOutgoingReferences(sandbox, readDocument, input),
    unresolvedQuery: (input) => queryUnresolvedReferences(sandbox, readDocument, input),
    mutations,
    readBinary: (inputPath, options) => readVaultBinary(sandbox, inputPath, options),
  };
}

/** Both the command and embedding hosts use the same Vault tools and shutdown path. */
export async function runVaultStdio(open: (root: string) => Promise<LocalVault> = openLocalVault): Promise<void> {
  const vaultRoot = process.env["OBSIDIAN_VAULT_ROOT"];

  if (vaultRoot === undefined || vaultRoot.length === 0) {
    console.error("OBSIDIAN_VAULT_ROOT is required");
    process.exitCode = 1;
  } else {
    try {
      const versionMode = process.env["OBSIDIAN_VERSION_MODE"] ?? "managed";
      if (versionMode !== "managed" && versionMode !== "legacy") {
        throw new Error("OBSIDIAN_VERSION_MODE must be managed or legacy");
      }
      const { sandbox, mutations, extensions } = await open(vaultRoot);
      const handle = serveVaultMcpStdio(
        vaultDependencies(sandbox, mutations),
        {
          onerror: (error) => {
            console.error(`MCP transport error: ${error.message}`);
          },
        },
        { versionMode, ...(extensions && { extensions }) },
      );

      let closing = false;
      const close = (): void => {
        if (closing) return;
        closing = true;
        void handle.close().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "unknown error";
          console.error(`MCP shutdown error: ${message}`);
          process.exitCode = 1;
        });
      };

      process.once("SIGINT", close);
      process.once("SIGTERM", close);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown error";
      console.error(`Failed to start Obsidian Server MCP: ${message}`);
      process.exitCode = 1;
    }
  }
}
