/**
 * Recognises the two kinds of google.com links an AI Overview cites. Pure and
 * safe to import from client components (the lookups are in google-redirect.ts).
 *
 *   google.com/goto?url=<token>, /url?q=<address>  a redirect to the cited page
 *   google.com/searchviewer/...                    Google's own listing of a local business
 */

export function isGoogleHost(hostname: string): boolean {
  return /^(www\.)?google\.[a-z.]+$/i.test(hostname);
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** True for Google's redirect links: /goto?url=<token> and /url?q=<address>. */
export function isGoogleRedirect(url: string): boolean {
  const u = parse(url);
  return Boolean(u && isGoogleHost(u.hostname) && (u.pathname === "/goto" || u.pathname === "/url"));
}

/** True for Google's "Place Viewer" page of a local business: a source of its own, with no page behind it. */
export function isGoogleListing(url: string): boolean {
  const u = parse(url);
  return Boolean(u && isGoogleHost(u.hostname) && u.pathname.startsWith("/searchviewer"));
}

/**
 * What to call a cited source on screen: its domain, except that a business
 * listing says so, and a redirect Google hasn't resolved for us yet goes by
 * the publisher name Google gave it. Neither should read as "google.com".
 */
export function citationSite(ref: { url: string; domain: string; source?: string | null }): string {
  if (isGoogleListing(ref.url)) return "Google business listing";
  if (isGoogleRedirect(ref.url) && isGoogleHost(ref.domain)) return ref.source?.trim() || ref.domain;
  return ref.domain;
}
