/** Same destination for an extracted occurrence and a pasted link. The
 * separator may be escaped inside a Markdown table. */
export function wikilinkHref(inner: string): string {
  return inner.split(/\\?\|/u)[0]!.trim().replace(/\\([\\[\]|])/gu, "$1");
}

export const MAX_REFERENCE_LENGTH = 16_384;
