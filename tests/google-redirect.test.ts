import { beforeEach, describe, expect, it, vi } from "vitest";
import { citationSite, isGoogleListing, isGoogleRedirect } from "@/lib/google-links";
import {
  describeAnswers,
  lookUpRedirects,
  resetLookupLine,
  resolveGoogleRedirect,
  resolveOverviewLinks,
} from "@/lib/google-redirect";
import type { OverviewReference } from "@/lib/types";

beforeEach(() => resetLookupLine());

const GOTO_A = "https://google.com/goto?url=CAESbAHEIkXXtokenA";
const GOTO_B = "https://google.com/goto?url=CAESbAHEIkXXtokenB";
const GOTO_DEAD = "https://google.com/goto?url=CAESdead";

/**
 * A clock that jumps to the next moment something is waiting for, so waiting
 * costs the tests nothing. Several sleepers wait at the same time, as in life.
 */
function fakeClock() {
  let time = 1_000_000;
  const waiting: { at: number; wake: () => void }[] = [];
  const wakeNext = () => {
    waiting.sort((a, b) => a.at - b.at);
    const next = waiting.shift();
    if (!next) return;
    time = Math.max(time, next.at);
    next.wake();
  };
  return {
    now: () => time,
    pass: (ms: number) => void (time += ms),
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        waiting.push({ at: time + ms, wake });
        setImmediate(wakeNext);
      }),
  };
}

/** Google's real chain, as seen in November 2026: google.com 301 -> www.google.com 302 -> the page. */
function fakeGoogle(destinations: Record<string, string>) {
  return vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.hostname === "google.com") {
      return new Response(null, { status: 301, headers: { location: `https://www.google.com${url.pathname}${url.search}` } });
    }
    const token = url.searchParams.get("url") ?? "";
    const target = destinations[token];
    if (url.hostname === "www.google.com" && target) {
      return new Response(null, { status: 302, headers: { location: target } });
    }
    return new Response("<html>unusual traffic</html>", { status: 200 });
  });
}

function ref(url: string, overrides: Partial<OverviewReference> = {}): OverviewReference {
  return { url, domain: "google.com", title: "A page", snippet: null, source: null, element_index: 0, ...overrides };
}

describe("isGoogleRedirect", () => {
  it("spots Google's redirect links only", () => {
    expect(isGoogleRedirect(GOTO_A)).toBe(true);
    expect(isGoogleRedirect("https://www.google.co.uk/url?q=https://example.com")).toBe(true);
    expect(isGoogleRedirect("https://www.google.com/search?q=movers")).toBe(false);
    expect(isGoogleRedirect("https://example.com/goto?url=x")).toBe(false);
    expect(isGoogleRedirect("not a url")).toBe(false);
  });
});

describe("resolveGoogleRedirect", () => {
  it("follows Google's hops to the page without ever requesting the page", async () => {
    const fetchImpl = fakeGoogle({ CAESbAHEIkXXtokenA: "https://www.instagram.com/reel/DU4K4g1Eo6n/?hl=en" });
    await expect(resolveGoogleRedirect(GOTO_A, fetchImpl)).resolves.toBe("https://www.instagram.com/reel/DU4K4g1Eo6n/?hl=en");
    // google.com only forwards to www.google.com, so it asks there straight away.
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(["www.google.com"]);
  });

  it("reads an address Google put in the clear without any request", async () => {
    const fetchImpl = vi.fn();
    await expect(
      resolveGoogleRedirect("https://www.google.com/url?q=https://example.com/guide&sa=U", fetchImpl),
    ).resolves.toBe("https://example.com/guide");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("gives up on a challenge page, a network error or an endless loop", async () => {
    await expect(resolveGoogleRedirect(GOTO_DEAD, fakeGoogle({}))).resolves.toBeNull();
    await expect(resolveGoogleRedirect(GOTO_A, vi.fn(async () => Promise.reject(new Error("offline"))))).resolves.toBeNull();
    const loop = vi.fn(async () => new Response(null, { status: 302, headers: { location: GOTO_A } }));
    await expect(resolveGoogleRedirect(GOTO_A, loop)).resolves.toBeNull();
  });
});

describe("resolveOverviewLinks", () => {
  it("swaps redirect links for their pages, merges citations of the same page and fixes the markdown", async () => {
    const fetchImpl = fakeGoogle({
      CAESbAHEIkXXtokenA: "https://www.angi.com/articles/movers-cost/",
      CAESbAHEIkXXtokenB: "https://www.angi.com/articles/movers-cost/?utm_source=google",
      CAESfootnote: "https://www.hireahelper.com/advice/stairs/",
    });
    const result = await resolveOverviewLinks(
      {
        references: [
          ref(GOTO_A, { title: "Angi guide" }),
          ref(GOTO_B, { title: "Angi guide again" }),
          ref(GOTO_DEAD, { source: "proseocontent.com", title: "Unresolved" }),
          ref("https://collegemovers.us/stairs", { domain: "collegemovers.us" }),
        ],
        inlineLinks: [{ url: GOTO_A, domain: "google.com", title: "Angi" }],
        markdown: `Movers cost more with stairs ([Angi](${GOTO_A})).[[1]](https://google.com/goto?url=CAESfootnote)`,
      },
      60_000,
      { fetchImpl, ...fakeClock() },
    );

    expect(result.found).toBe(4);
    expect(result.resolved).toBe(3);
    expect(result.references.map((r) => [r.url, r.domain, r.title])).toEqual([
      ["https://www.angi.com/articles/movers-cost", "angi.com", "Angi guide"],
      [GOTO_DEAD, "proseocontent.com", "Unresolved"],
      ["https://collegemovers.us/stairs", "collegemovers.us", "A page"],
    ]);
    expect(result.inlineLinks).toEqual([{ url: "https://www.angi.com/articles/movers-cost", domain: "angi.com", title: "Angi" }]);
    expect(result.markdown).toBe(
      "Movers cost more with stairs ([Angi](https://www.angi.com/articles/movers-cost)).[[1]](https://www.hireahelper.com/advice/stairs)",
    );
  });

  it("makes no request when there is no redirect link", async () => {
    const fetchImpl = vi.fn();
    const result = await resolveOverviewLinks(
      { references: [ref("https://example.com/a", { domain: "example.com" })], inlineLinks: [], markdown: "text" },
      60_000,
      { fetchImpl },
    );
    expect(result.found).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

/**
 * Google since 16 December 2026, as our servers see it: a couple of lookups go
 * through, the rest are refused until a few seconds have passed.
 */
function limitedGoogle(clock: { now: () => number }, opts: { allowance?: number; everyMs?: number; refusal?: () => Response } = {}) {
  const { allowance = 2, everyMs = 3_000 } = opts;
  const refusal = opts.refusal ?? (() => new Response(null, { status: 429 }));
  let left = allowance;
  let windowStart = clock.now();
  return vi.fn(async (input: string) => {
    if (clock.now() - windowStart >= everyMs) {
      windowStart = clock.now();
      left = allowance;
    }
    if (left <= 0) return refusal();
    left -= 1;
    const token = new URL(input).searchParams.get("url");
    return new Response(null, { status: 302, headers: { location: `https://site.com/${token}` } });
  });
}

const manyLinks = (n: number, prefix = "t") => Array.from({ length: n }, (_, i) => `https://google.com/goto?url=${prefix}${i}`);

describe("lookUpRedirects under Google's limit", () => {
  it("resolves every link of a sample by waiting and asking again", async () => {
    const clock = fakeClock();
    const { pages, answers } = await lookUpRedirects(manyLinks(15), 90_000, { fetchImpl: limitedGoogle(clock), ...clock });
    expect(pages.size).toBe(15);
    expect(pages.get("https://google.com/goto?url=t14")).toBe("https://site.com/t14");
    // It learns the pace from the first refusals and keeps to it, instead of running into the limit every time.
    expect(answers.get("429")).toBeLessThanOrEqual(6);
  });

  it("shares one line between samples captured at the same time, never more than two requests at once", async () => {
    const clock = fakeClock();
    const google = limitedGoogle(clock);
    let inFlight = 0;
    let most = 0;
    const fetchImpl = async (url: string) => {
      most = Math.max(most, ++inFlight);
      await Promise.resolve();
      const response = await google(url);
      inFlight -= 1;
      return response;
    };
    const batches = await Promise.all(["a", "b", "c"].map((s) => lookUpRedirects(manyLinks(8, s), 90_000, { fetchImpl, ...clock })));
    expect(batches.map((b) => b.pages.size)).toEqual([8, 8, 8]);
    expect(most).toBe(2);
  });

  it("stops at its time budget and says what is left", async () => {
    const clock = fakeClock();
    const started = clock.now();
    const { pages } = await lookUpRedirects(manyLinks(30), 4_000, { fetchImpl: limitedGoogle(clock), ...clock });
    expect(pages.size).toBeGreaterThanOrEqual(2);
    expect(pages.size).toBeLessThan(30);
    expect(clock.now() - started).toBeLessThanOrEqual(4_000);
  });

  it("doesn't take the time nobody was asking for the pace Google wants", async () => {
    const clock = fakeClock();
    const fetchImpl = limitedGoogle(clock);
    // A capture runs out of time right after a refusal; the rest is looked up a minute later.
    await lookUpRedirects(manyLinks(4, "capture"), 1_500, { fetchImpl, ...clock });
    clock.pass(60_000);
    const started = clock.now();
    const { pages } = await lookUpRedirects(manyLinks(10, "later"), 90_000, { fetchImpl, ...clock });
    expect(pages.size).toBe(10);
    expect(clock.now() - started).toBeLessThan(20_000);
  });

  it("never holds up a caller with little time behind one with a lot", async () => {
    const clock = fakeClock();
    const started = clock.now();
    const fetchImpl = async () => new Response(null, { status: 429, headers: { "retry-after": "120" } });
    // A capture comes in just as the daily job settles down to wait two minutes.
    let capture: Promise<number> | null = null;
    const sleep = (ms: number) => {
      capture ??= lookUpRedirects(manyLinks(2, "capture"), 4_000, { fetchImpl, ...clock }).then(() => clock.now() - started);
      return clock.sleep(ms);
    };
    await lookUpRedirects(manyLinks(6, "job"), 400_000, { fetchImpl, now: clock.now, sleep });
    expect(await capture).toBeLessThanOrEqual(4_000);
  });

  it("still resolves everything when Google's window is much longer than expected", async () => {
    const clock = fakeClock();
    const fetchImpl = limitedGoogle(clock, { everyMs: 9_000 });
    const { pages } = await lookUpRedirects(manyLinks(12), 120_000, { fetchImpl, ...clock });
    expect(pages.size).toBe(12);
  });

  it.each([2_500, 4_000, 7_000])("keeps close to the pace Google allows (a pair every %i ms)", async (everyMs) => {
    const clock = fakeClock();
    const started = clock.now();
    const { pages, answers } = await lookUpRedirects(manyLinks(120), 20 * 60_000, { fetchImpl: limitedGoogle(clock, { everyMs }), ...clock });
    expect(pages.size).toBe(120);
    const fastestPossible = (120 / 2 - 1) * everyMs;
    expect(clock.now() - started).toBeLessThan(fastestPossible * 1.6);
    // And without hammering: well under one refused lookup for each answered one.
    expect(answers.get("429")).toBeLessThan(100);
  });

  it("leaves one link Google keeps refusing without holding up the others", async () => {
    const clock = fakeClock();
    const google = limitedGoogle(clock, { allowance: 1000 });
    const stuck = "https://google.com/goto?url=stuck";
    const fetchImpl = async (url: string) => (url.includes("stuck") ? new Response("", { status: 200 }) : google(url));
    const { pages, answers } = await lookUpRedirects([stuck, ...manyLinks(9)], 120_000, { fetchImpl, ...clock });
    expect(pages.size).toBe(9);
    expect(pages.has(stuck)).toBe(false);
    expect(answers.get("200")).toBe(8);
  });

  it("treats Google's 'unusual traffic' page as a refusal, and waits as long as Google asks", async () => {
    const clock = fakeClock();
    const sorry = () => new Response(null, { status: 302, headers: { location: "https://www.google.com/sorry/index?continue=x" } });
    const viaSorry = await lookUpRedirects(manyLinks(5), 60_000, { fetchImpl: limitedGoogle(clock, { refusal: sorry }), ...clock });
    expect(viaSorry.pages.size).toBe(5);
    expect(viaSorry.answers.has("unusual traffic page")).toBe(true);

    resetLookupLine();
    const started = clock.now();
    const slow = () => new Response(null, { status: 429, headers: { "retry-after": "20" } });
    await lookUpRedirects(manyLinks(3), 60_000, { fetchImpl: limitedGoogle(clock, { refusal: slow }), ...clock });
    expect(clock.now() - started).toBeGreaterThanOrEqual(20_000);
  });

  it("doesn't keep asking about a link Google has no page for", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    const { pages, answers } = await lookUpRedirects(manyLinks(1), 60_000, { fetchImpl, ...fakeClock() });
    expect(pages.size).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(describeAnswers(answers)).toBe("404 x1");
  });

  it("doesn't slow down when Google isn't limiting", async () => {
    const clock = fakeClock();
    const started = clock.now();
    const { pages } = await lookUpRedirects(manyLinks(20), 4_000, { fetchImpl: limitedGoogle(clock, { allowance: 1000 }), ...clock });
    expect(pages.size).toBe(20);
    expect(clock.now()).toBe(started);
  });
});

describe("citationSite", () => {
  const listing = "https://www.google.com/searchviewer/10?svid=CCYSDyoNCgsvZy8xdHh5MzUwYhgK";

  it("never shows a citation as google.com", () => {
    expect(isGoogleListing(listing)).toBe(true);
    expect(citationSite({ url: listing, domain: "google.com", source: "Google" })).toBe("Google business listing");
    expect(citationSite({ url: GOTO_A, domain: "google.com", source: "Aslane Samai" })).toBe("Aslane Samai");
    expect(citationSite({ url: GOTO_A, domain: "jamesdooley.com", source: "jamesdooley.com" })).toBe("jamesdooley.com");
    expect(citationSite({ url: "https://www.angi.com/x", domain: "angi.com", source: "Angi" })).toBe("angi.com");
  });

  it("leaves Google's own real pages alone", () => {
    expect(isGoogleListing("https://developers.google.com/search/docs")).toBe(false);
    expect(citationSite({ url: "https://support.google.com/a", domain: "support.google.com" })).toBe("support.google.com");
  });
});
