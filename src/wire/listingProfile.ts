import { activeRig } from "../internal/rig-context.js";

/**
 * An HTTPS origin: `https://` and an authority, then at most one `/`, with no
 * credentials, path, query or fragment. A request goes to the origin followed
 * by the signed route path, and discovery to its `/.well-known/dacs-seller.json`
 * (RFC 8615), so a path would leave two buyers forming different URLs.
 * Compared byte for byte, never normalized. Before parsing, the spellings the
 * URL parser would repair into another URL are refused: a backslash, a tab or
 * line break anywhere, and a trailing space or control character. Otherwise
 * the parser repairs spellings such as `https:host` or `https:\\host` that a
 * browser resolves against its own page. Spellings it only normalizes (letter
 * case, a default port) are accepted as written; byte equality with the
 * Listing's endpoint is what binds them.
 */
export function isPublicEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  const rig = activeRig();
  if (rig) return rig.sellerOrigins.includes(value);
  if (!/^https:\/\/[^/\\]/.test(value) || /[\\\t\n\r]/.test(value) || value.charCodeAt(value.length - 1) <= 0x20) return false;
  if (!/^https:\/\/[^/]+\/?$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && !value.includes("#") && !value.includes("?");
  } catch {
    return false;
  }
}

/** DACS-3 §8.5.2 check 9: the only commit phase TP-1 continues, and the Agreement type it requires. */
export const TP1_COMMIT_PHASE = "commit-payee-bound-agreement";
