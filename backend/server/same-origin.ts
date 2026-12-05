import "server-only";

/**
 * Cookie-authenticated API routes accept JSON and multipart bodies, which a
 * cross-site form or fetch could send. Requests whose Origin names another
 * host are refused; a missing Origin (same-origin GET, older clients) passes,
 * and a malformed one is refused instead of throwing.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === new URL(req.url).host || host === req.headers.get("host");
  } catch {
    return false;
  }
}
