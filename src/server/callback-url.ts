/**
 * Whether NextAuth would answer a 500 to this callback URL, whether it comes from a query, a form or JSON body, or its
 * own cookie: not a string; a control character or anything past U+00FF (it cannot go into a Location header); or
 * neither a path starting with a single "/" nor a parseable http(s) URL. Used by the auth route and src/proxy.ts.
 */
export function isBadCallbackUrl(value: unknown): boolean {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]|[^\u0000-ÿ]/.test(value)) return true;
  if (/^\/(?![/\\])/.test(value)) return false;
  try {
    return !/^https?:$/.test(new URL(value).protocol);
  } catch {
    return true;
  }
}
