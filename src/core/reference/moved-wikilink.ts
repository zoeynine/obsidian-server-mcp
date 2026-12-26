import { posix } from "node:path";
import { parseVaultRelativePath } from "../path/vault-path.js";
import { referenceAddress } from "./resolve-reference.js";
import type { ParsedReference } from "./types.js";
import { MAX_REFERENCE_LENGTH, wikilinkHref } from "./wikilink.js";

/** Rewrite only a confirmed Wikilink's path. The caller establishes its old
 * unique destination, checks the new inventory, and reparses the complete note
 * before publication. An undefined result leaves this occurrence untouched. */
export function movedWikilink(link: ParsedReference, newSource: string, expectedTarget: string,
  uniqueBasename: boolean): string | undefined {
  if (link.syntax !== "wikilink" || link.unsupported !== undefined ||
      link.raw.length > MAX_REFERENCE_LENGTH || !link.raw.isWellFormed() || /[\r\n\0]/u.test(link.raw) ||
      newSource.length > MAX_REFERENCE_LENGTH || expectedTarget.length > MAX_REFERENCE_LENGTH) return undefined;
  try { parseVaultRelativePath(newSource); parseVaultRelativePath(expectedTarget); }
  catch { return undefined; }
  // These names can change the parser's destination, delimiters or opaque
  // regions. There is no portable Wikilink escape for a literal path '#'.
  if (/[\[\]#$`]/u.test(expectedTarget) || expectedTarget.includes("%%")) return undefined;

  const opening = link.embed ? "![[" : "[[";
  if (!link.raw.startsWith(opening) || !link.raw.endsWith("]]")) return undefined;
  const inner = link.raw.slice(opening.length, -2);
  if (inner.includes("[[") || inner.includes("]]")) return undefined;
  const pipe = inner.indexOf("|");
  // Keep the table escape together with the alias separator and its suffix.
  const separator = pipe < 0 ? inner.length : pipe > 0 && inner[pipe - 1] === "\\" ? pipe - 1 : pipe;
  const originalDestination = inner.slice(0, separator);
  const suffix = inner.slice(separator);
  if (wikilinkHref(inner) !== link.href) return undefined;
  const trimmed = originalDestination.trim();
  if (!trimmed) return undefined;
  const leading = originalDestination.slice(0, originalDestination.length - originalDestination.trimStart().length);
  const trailing = originalDestination.slice(originalDestination.trimEnd().length);
  const hash = trimmed.indexOf("#");
  const oldPath = hash < 0 ? trimmed : trimmed.slice(0, hash);
  const fragment = hash < 0 ? "" : trimmed.slice(hash);
  if (/[\[\]\\:]/u.test(oldPath) || oldPath.startsWith("//") || oldPath !== oldPath.trim()) return undefined;

  // Omission is safe only when referenceAddress would append exactly '.md'.
  // For example, New.Name.md must retain its extension, and .MD is distinct.
  const omittedMarkdown = !/\.[^/]+$/u.test(oldPath);
  const withoutMarkdown = expectedTarget.endsWith(".md") ? expectedTarget.slice(0, -3) : "";
  const spelledTarget = omittedMarkdown && withoutMarkdown && withoutMarkdown === withoutMarkdown.trimEnd() &&
    !/\.[^/]+$/u.test(withoutMarkdown)
    ? withoutMarkdown : expectedTarget;
  const basename = posix.basename(spelledTarget);
  // The follow-link API rejects absolute paths and parent traversal. Prefer
  // a canonical Vault path when a relative spelling would introduce either.
  // A root-level target may need ./ to distinguish it from a short name.
  const explicit = spelledTarget === spelledTarget.trimStart() && (spelledTarget.includes("/") || uniqueBasename)
    ? spelledTarget : !newSource.includes("/") ? "./" + spelledTarget : undefined;
  let replacementPath: string | undefined;
  if (oldPath === "" && expectedTarget === newSource) replacementPath = "";
  else if (oldPath.startsWith("./") || oldPath.startsWith("../")) {
    const relative = posix.relative(posix.dirname(newSource), spelledTarget);
    replacementPath = relative.startsWith("../") || relative === ".." || !relative ? explicit : "./" + relative;
  } else if (oldPath !== "" && !oldPath.includes("/") && uniqueBasename && basename === basename.trim()) replacementPath = basename;
  else replacementPath = explicit;
  if (replacementPath === undefined) return undefined;

  const replacementInner = leading + replacementPath + fragment + trailing + suffix;
  const replacement = opening + replacementInner + "]]";
  if (replacement.length > MAX_REFERENCE_LENGTH) return undefined;
  const address = referenceAddress({ syntax: "wikilink", href: wikilinkHref(replacementInner) }, newSource);
  const originalFragment = link.href.includes("#") ? link.href.slice(link.href.indexOf("#") + 1) : "";
  if (!address || "status" in address || address.fragment !== originalFragment ||
      (address.short ? !uniqueBasename || address.path !== posix.basename(expectedTarget) : address.path !== expectedTarget)) return undefined;
  return replacement;
}
