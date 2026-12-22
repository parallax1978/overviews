/**
 * Google sometimes cites a source in an AI Overview through its own redirect,
 * https://google.com/goto?url=<token>, instead of the page's address. The
 * token can't be decoded, but Google answers it with a redirect to the page.
 * We follow only Google's own hops, never the destination, and keep the page's
 * address, so citations show (and count) the real page, and the report can
 * read it.
 *
 * Since 16 December 2026 Google answers only about two of these lookups in
 * quick succession from our servers and refuses the rest for a few seconds.
 * So every lookup in this process goes through one line, two at a time. It runs
 * without pauses until Google refuses, then keeps a gap that grows until Google
 * stops refusing; refused links go again until the caller's time budget runs
 * out. lib/stored-links.ts finishes what a capture had no time for.
 */
import { isGoogleHost, isGoogleRedirect } from "@/lib/google-links";
import { normalizeUrl } from "@/lib/overview";
import type { OverviewInlineLink, OverviewReference } from "@/lib/types";
import { domainFromUrl } from "@/lib/utils";

export { isGoogleRedirect } from "@/lib/google-links";

const MAX_HOPS = 4;
const HOP_TIMEOUT_MS = 5_000;
/** Lookups Google answers in one go. */
const BURST = 2;
/** Gap between bursts once Google refuses: starts here, doubles while a whole burst is refused, up to the maximum. */
const FIRST_GAP_MS = 2_000;
const MAX_GAP_MS = 10_000;
/** With no refusal for this long, go back to no gap: the limit may be gone. */
const FORGET_REFUSALS_MS = 5 * 60_000;
/** Times one link is asked for within a single call before it is left for later. */
const MAX_TRIES = 8;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Test seams: the clock, waiting and the network. */
export interface LookupDeps {
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * One link's answer. `refused` means "not now" (throttled, challenged or
 * unreachable) and is worth asking again; otherwise Google has no page for it.
 */
export type Lookup =
  | { page: string }
  | { page: null; refused: boolean; answer: string; retryAfterMs: number | null };

function plainTarget(u: URL): string | null {
  // /url?q=https://... (and some /goto links) carry the address in the clear.
  for (const key of ["q", "url"]) {
    const value = u.searchParams.get(key);
    if (value && /^https?:\/\//i.test(value)) return value;
  }
  return null;
}

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Asks Google where one redirect link leads. Never requests the page itself. */
export async function lookUpRedirect(url: string, fetchImpl: FetchLike = fetch): Promise<Lookup> {
  const no = (refused: boolean, answer: string, wait: number | null = null): Lookup => ({
    page: null,
    refused,
    answer,
    retryAfterMs: wait,
  });

  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return no(false, "not a link");
  }
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (!isGoogleHost(current.hostname)) {
      // consent.google.com and the like are Google asking something, not the page.
      return /(^|\.)google\.[a-z.]+$/i.test(current.hostname) && current.hostname.startsWith("consent.")
        ? no(true, "consent page")
        : { page: current.toString() };
    }
    if (current.pathname.startsWith("/sorry")) return no(true, "unusual traffic page");
    const plain = plainTarget(current);
    if (plain) return { page: plain };
    // google.com only forwards to www.google.com: ask there and save Google a request.
    if (!current.hostname.startsWith("www.")) current.hostname = `www.${current.hostname}`;

    let response: Response;
    try {
      response = await fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; LegiitOverviews/1.0)" },
        signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
      });
    } catch (err) {
      return no(true, err instanceof Error && err.name === "TimeoutError" ? "timeout" : "unreachable");
    }
    // Only the redirect matters; don't download Google's page body.
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      // 404, 410 and 400 are final; anything else (429, 403, 5xx, a 200 challenge page) may pass later.
      const final = [400, 404, 410].includes(response.status);
      return no(!final, String(response.status), retryAfterMs(response));
    }
    try {
      current = new URL(location, current);
    } catch {
      return no(false, "bad redirect");
    }
  }
  return isGoogleHost(current.hostname) ? no(false, "too many hops") : { page: current.toString() };
}

/** The page a Google redirect link leads to, or null when Google doesn't say right now. */
export async function resolveGoogleRedirect(url: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
  return (await lookUpRedirect(url, fetchImpl)).page;
}

/**
 * The line every lookup in this process waits in: samples are captured in
 * parallel, but to Google they all come from one address.
 */
const line = { tail: Promise.resolve() as Promise<void>, notBefore: 0, gap: 0, refusedAt: Number.NEGATIVE_INFINITY };

/** Forgets earlier refusals. For tests. */
export function resetLookupLine(): void {
  line.tail = Promise.resolve();
  line.notBefore = 0;
  line.gap = 0;
  line.refusedAt = Number.NEGATIVE_INFINITY;
}

async function takeTurn(): Promise<() => void> {
  const before = line.tail;
  let release: () => void = () => {};
  line.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await before;
  return release;
}

export interface LookupBatch {
  /** Each resolved redirect link and the page it leads to. */
  pages: Map<string, string>;
  /** What Google said when it didn't resolve a link, and how often ("429" -> 12). */
  answers: Map<string, number>;
}

/**
 * Resolves redirect links two at a time at the pace Google allows, asking
 * again for refused ones, for at most about `budgetMs`. Links still refused
 * then are simply missing from `pages`.
 */
export async function lookUpRedirects(urls: string[], budgetMs: number, deps: LookupDeps = {}): Promise<LookupBatch> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + budgetMs;
  const pages = new Map<string, string>();
  const answers = new Map<string, number>();
  const tries = new Map<string, number>();
  const queue = [...new Set(urls)];

  while (queue.length > 0) {
    const release = await takeTurn();
    try {
      if (now() - line.refusedAt > FORGET_REFUSALS_MS) line.gap = 0;
      const wait = Math.max(0, line.notBefore - now());
      if (now() + wait >= deadline) break;
      if (wait > 0) await sleep(wait);

      const batch = queue.splice(0, BURST);
      const results = await Promise.all(batch.map((url) => lookUpRedirect(url, deps.fetchImpl)));
      let refusals = 0;
      let askedToWait = 0;
      results.forEach((result, i) => {
        const url = batch[i];
        if (result.page !== null) {
          pages.set(url, result.page);
          return;
        }
        answers.set(result.answer, (answers.get(result.answer) ?? 0) + 1);
        if (!result.refused) return;
        refusals += 1;
        askedToWait = Math.max(askedToWait, result.retryAfterMs ?? 0);
        const tried = (tries.get(url) ?? 0) + 1;
        tries.set(url, tried);
        if (tried < MAX_TRIES) queue.push(url);
      });

      if (refusals > 0) {
        line.refusedAt = now();
        // Part of the burst got through: the pace is about right. None of it did: too fast, slow down.
        line.gap = refusals < batch.length ? Math.max(line.gap, FIRST_GAP_MS) : Math.min(Math.max(line.gap * 2, FIRST_GAP_MS), MAX_GAP_MS);
      }
      line.notBefore = now() + Math.max(line.gap, askedToWait);
    } finally {
      release();
    }
  }
  return { pages, answers };
}

/** "429 x12, timeout x1", for the api_log row. */
export function describeAnswers(answers: Map<string, number>): string {
  return [...answers].map(([answer, times]) => `${answer} x${times}`).join(", ");
}

/** Google redirect links written into the overview text, e.g. its footnote markers "[[1]](https://google.com/goto?url=...)". */
const MARKDOWN_REDIRECT = /https?:\/\/(?:www\.)?google\.[a-z.]+\/(?:goto|url)\?[^\s)\]"'<>]+/gi;

/** The site's domain when Google's `source` field names one ("proseocontent.com"), else null. */
function domainFromSource(source: string | null): string | null {
  const value = source?.trim().toLowerCase() ?? "";
  return /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ? value.replace(/^www\./, "") : null;
}

export interface OverviewLinks {
  references: OverviewReference[];
  inlineLinks: OverviewInlineLink[];
  markdown: string | null;
}

export interface ResolvedLinks extends OverviewLinks {
  /** Google redirect links found, and how many of them now point at the page. */
  found: number;
  resolved: number;
  /** Each resolved redirect link and the page it leads to. */
  destinations: Map<string, string>;
  /** What Google said about lookups that didn't resolve (see LookupBatch). */
  answers: Map<string, number>;
}

/**
 * Replaces Google redirect links in a sample's citations, inline links and
 * markdown (whose footnote markers carry links of their own) with the pages
 * they lead to, spending at most about `budgetMs`. Citations that end up on
 * the same page are merged (the first one is kept). A link Google wouldn't
 * resolve in time stays as it was, with its site's domain from `source` when
 * Google gave one.
 */
export async function resolveOverviewLinks(
  overview: OverviewLinks,
  budgetMs: number,
  deps: LookupDeps = {},
): Promise<ResolvedLinks> {
  // The citations come first: they are what people see and what gets counted.
  const redirects = [
    ...new Set(
      [
        ...overview.references.map((r) => r.url),
        ...overview.inlineLinks.map((l) => l.url),
        ...(overview.markdown?.match(MARKDOWN_REDIRECT) ?? []),
      ].filter(isGoogleRedirect),
    ),
  ];
  if (redirects.length === 0) {
    return { ...overview, found: 0, resolved: 0, destinations: new Map(), answers: new Map() };
  }

  const { pages, answers } = await lookUpRedirects(redirects, budgetMs, deps);
  const destination = new Map<string, string>();
  for (const [url, page] of pages) destination.set(url, normalizeUrl(page));

  const references = new Map<string, OverviewReference>();
  for (const ref of overview.references) {
    const target = destination.get(ref.url);
    const url = target ?? ref.url;
    if (references.has(url)) continue;
    const domain = target
      ? domainFromUrl(target)
      : isGoogleRedirect(ref.url)
        ? (domainFromSource(ref.source) ?? ref.domain)
        : ref.domain;
    references.set(url, { ...ref, url, domain });
  }

  const inlineLinks = new Map<string, OverviewInlineLink>();
  for (const link of overview.inlineLinks) {
    const target = destination.get(link.url);
    const url = target ?? link.url;
    if (inlineLinks.has(url)) continue;
    inlineLinks.set(url, { ...link, url, domain: target ? domainFromUrl(target) : link.domain });
  }

  let markdown = overview.markdown;
  if (markdown) {
    for (const [from, to] of destination) markdown = markdown.split(from).join(to);
  }

  return {
    references: [...references.values()],
    inlineLinks: [...inlineLinks.values()],
    markdown,
    found: redirects.length,
    resolved: destination.size,
    destinations: destination,
    answers,
  };
}
