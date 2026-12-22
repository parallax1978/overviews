import { beforeEach, describe, expect, it, vi } from "vitest";
import { rankCandidateUrls, type AnalysisSnapshotInput } from "@/lib/claude";
import { resetLookupLine } from "@/lib/google-redirect";
import type { OverviewReference } from "@/lib/types";

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]> }));

/** Just enough of the Supabase client for lib/stored-links. */
function fakeAdmin() {
  return {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      const order: string[] = [];
      let patch: Row | null = null;
      let inserted: Row | null = null;
      const run = () => {
        const rows = (db.tables[table] ??= []);
        if (inserted) rows.push(inserted);
        const matched = rows.filter((r) => filters.every((f) => f(r)));
        if (patch) for (const r of matched) Object.assign(r, patch);
        const sorted = [...matched].sort((a, b) => {
          for (const c of order) if (a[c] !== b[c]) return (a[c] as number) < (b[c] as number) ? -1 : 1;
          return 0;
        });
        return { data: sorted, error: null };
      };
      const builder = {
        select: () => builder,
        insert: (row: Row) => ((inserted = row), builder),
        update: (values: Row) => ((patch = values), builder),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), builder),
        gt: (c: string, v: number) => (filters.push((r) => (r[c] as number) > v), builder),
        gte: (c: string, v: string) => (filters.push((r) => (r[c] as string) >= v), builder),
        order: (c: string) => (order.push(c), builder),
        limit: () => builder,
        maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
        then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, no),
      };
      return builder;
    },
  };
}

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => fakeAdmin() }));
const { finishingLinks, resolveStoredLinks } = await import("@/lib/stored-links");

const NOW = Date.parse("2026-12-22T12:00:00Z");
const clock = () => {
  let time = NOW;
  return { now: () => time, sleep: async (ms: number) => void (time += ms) };
};

function ref(url: string, domain: string, title = "A page"): OverviewReference {
  return { url, domain, title, snippet: null, source: null, element_index: 0 };
}

function sample(day: number, n: number, references: OverviewReference[], open: number): Row {
  return {
    id: `s${day}-${n}`,
    tracker_id: "t1",
    day_number: day,
    sample: n,
    captured_at: "2026-12-20T06:00:00.000Z",
    overview_text: `Day ${day}`,
    overview_markdown: null,
    references,
    inline_links: [],
    diff: null,
    links_unresolved: open,
  };
}

const PAGES: Record<string, string> = {
  own: "https://legiit.com/blog/tips-to-become-successful-freelance-professional",
  angi: "https://www.angi.com/articles/movers",
};
const google = async (url: string) => {
  const page = PAGES[new URL(url).searchParams.get("url") ?? ""];
  return page ? new Response(null, { status: 302, headers: { location: page } }) : new Response(null, { status: 429 });
};
const goto = (token: string) => `https://google.com/goto?url=${token}`;

beforeEach(() => {
  resetLookupLine();
  db.tables = {
    trackers: [{ id: "t1", user_id: "u1", billing_source: "platform", target_domain: "legiit.com", cited_on_day: null }],
    snapshots: [],
    api_log: [],
  };
});

describe("resolveStoredLinks", () => {
  it("finishes a sample's links and notices the owner's site was cited all along", async () => {
    db.tables.snapshots = [
      sample(1, 1, [ref("https://www.angi.com/articles/movers", "angi.com")], 0),
      sample(2, 1, [ref(goto("own"), "google.com"), ref(goto("angi"), "google.com")], 2),
    ];
    const result = await resolveStoredLinks({ budgetMs: 60_000 }, { fetchImpl: google, ...clock() });

    expect(result).toEqual({ samples: 1, found: 2, resolved: 2 });
    const day2 = db.tables.snapshots[1];
    expect((day2.references as OverviewReference[]).map((r) => r.domain)).toEqual(["legiit.com", "angi.com"]);
    expect(day2.links_unresolved).toBe(0);
    expect(db.tables.trackers[0].cited_on_day).toBe(2);
    // Angi was there the day before under its real address: only the owner's page is new.
    expect(day2.diff).toMatchObject({ added_refs: [PAGES.own], removed_refs: [] });
    expect(db.tables.api_log[0]).toMatchObject({ provider: "google", status: 200, error: null, user_id: "u1" });
  });

  it("keeps what Google still refuses for the next run, and records why", async () => {
    db.tables.snapshots = [sample(1, 1, [ref(goto("own"), "google.com"), ref(goto("refused"), "google.com")], 2)];
    const result = await resolveStoredLinks({ budgetMs: 5_000 }, { fetchImpl: google, ...clock() });

    expect(result).toEqual({ samples: 1, found: 2, resolved: 1 });
    expect(db.tables.snapshots[0].links_unresolved).toBe(1);
    expect(db.tables.api_log[0].error).toMatch(/^resolved 1 of 2 redirect links \(429 x\d+\)$/);
    expect(db.tables.trackers[0].cited_on_day).toBe(1);
  });

  it("only touches the keyword it was asked about", async () => {
    db.tables.snapshots = [{ ...sample(1, 1, [ref(goto("own"), "google.com")], 1), tracker_id: "someone-else" }];
    const result = await resolveStoredLinks({ trackerId: "t1", budgetMs: 5_000 }, { fetchImpl: google, ...clock() });
    expect(result.samples).toBe(0);
    expect(db.tables.snapshots[0].links_unresolved).toBe(1);
  });
});

describe("finishingLinks", () => {
  it("keeps a page refreshing only while a fresh capture's links are being finished", () => {
    const at = (secondsAgo: number, open: number) => ({ captured_at: new Date(NOW - secondsAgo * 1000).toISOString(), links_unresolved: open });
    expect(finishingLinks([at(20, 3)], NOW)).toBe(true);
    expect(finishingLinks([at(20, 0)], NOW)).toBe(false);
    expect(finishingLinks([at(600, 3)], NOW)).toBe(false);
  });
});

describe("rankCandidateUrls", () => {
  it("spends the report's page reads on real pages, not Google's business listings", () => {
    const listing = "https://www.google.com/searchviewer/10?svid=abc";
    const snap = (day: number, refs: OverviewReference[]) =>
      ({ day_number: day, sample: 1, has_overview: true, references: refs }) as unknown as AnalysisSnapshotInput;
    const ranked = rankCandidateUrls([
      snap(1, [ref(listing, "google.com"), ref("https://a.com/x", "a.com")]),
      snap(2, [ref(listing, "google.com")]),
    ]);
    expect(ranked.map((c) => c.url)).toEqual(["https://a.com/x"]);
  });

  it("reads pages that open before sites that never do, however often those are cited", () => {
    const yelp = "https://m.yelp.com/search?find_desc=Window+Glass+Repair";
    const facebook = "https://www.facebook.com/groups/1/posts/2";
    const pages = [ref(yelp, "m.yelp.com"), ref(facebook, "facebook.com"), ref("https://a.com/x", "a.com")];
    const snap = (day: number, refs: OverviewReference[]) =>
      ({ day_number: day, sample: 1, has_overview: true, references: refs }) as unknown as AnalysisSnapshotInput;
    const snapshots = [snap(1, pages), snap(2, [pages[0], pages[1]]), snap(3, [pages[0], ref("https://b.com/y", "b.com")])];
    expect(rankCandidateUrls(snapshots).map((c) => c.domain)).toEqual(["a.com", "b.com", "m.yelp.com", "facebook.com"]);
    expect(rankCandidateUrls(snapshots, 2).map((c) => c.domain)).toEqual(["a.com", "b.com"]);
    // A site that merely ends the same way is not one of them.
    const lookalike = snap(1, [ref("https://notyelp.com/z", "notyelp.com"), ref(yelp, "m.yelp.com")]);
    expect(rankCandidateUrls([lookalike, snap(2, [pages[0]])])[0].domain).toBe("notyelp.com");
  });
});
