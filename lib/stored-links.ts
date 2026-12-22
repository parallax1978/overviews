/**
 * Finishes resolving the Google redirect links that a capture had no time for:
 * Google limits those lookups (see google-redirect.ts), so a sample is saved
 * with the ones it got and the count of the rest (snapshots.links_unresolved).
 * Runs right after a keyword's first capture, before its report reads the
 * cited pages, and at the end of the daily job. Uses the service role: callers
 * are server code that already checked ownership, or the cron.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { logApiCall } from "@/lib/api-log";
import { type Comparable, computeDayDiff } from "@/lib/diff";
import { describeAnswers, resolveOverviewLinks, type LookupDeps, type ResolvedLinks } from "@/lib/google-redirect";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ApiLogInsert, OverviewInlineLink, OverviewReference, Snapshot, Tracker } from "@/lib/types";
import { domainMatches } from "@/lib/utils";

/** Older samples are left as they are: their keyword's study is long over. */
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const SAMPLES_PER_CALL = 100;
/** Background time to finish a first capture's links; a little longer than finishingLinks() keeps the page refreshing. */
export const FIRST_CAPTURE_LINKS_BUDGET_MS = 90_000;

/** True while a just-captured sample's links are still being finished, so its page keeps refreshing. Pure. */
export function finishingLinks(
  snapshots: Pick<Snapshot, "captured_at" | "links_unresolved">[],
  now = Date.now(),
): boolean {
  return snapshots.some(
    (s) => (s.links_unresolved ?? 0) > 0 && now - Date.parse(s.captured_at) < FIRST_CAPTURE_LINKS_BUDGET_MS + 30_000,
  );
}

type StoredSample = Pick<
  Snapshot,
  "id" | "tracker_id" | "day_number" | "sample" | "references" | "inline_links" | "overview_markdown"
>;

export interface StoredLinksResult {
  /** Samples that had links left, links found in them, and how many now point at their page. */
  samples: number;
  found: number;
  resolved: number;
}

/** The api_log row for one sample's lookups: 200 when all resolved, else what Google answered instead. */
export function linkLookupLog(
  links: Pick<ResolvedLinks, "found" | "resolved" | "answers">,
  tracker: Pick<Tracker, "id" | "user_id" | "billing_source">,
  durationMs: number,
): ApiLogInsert {
  const refused = describeAnswers(links.answers);
  return {
    tracker_id: tracker.id,
    provider: "google",
    endpoint: "goto-redirect",
    status: links.resolved === links.found ? 200 : null,
    cost_usd: 0,
    duration_ms: durationMs,
    error:
      links.resolved === links.found
        ? null
        : `resolved ${links.resolved} of ${links.found} redirect links${refused ? ` (${refused})` : ""}`,
    billing_source: tracker.billing_source ?? "platform",
    user_id: tracker.user_id ?? null,
  };
}

/**
 * Resolves links left in stored samples, newest first, for one keyword or for
 * all, spending at most about `budgetMs`. What depended on them is corrected
 * too: the day-to-day changes, and the day the owner's site was first cited.
 */
export async function resolveStoredLinks(
  opts: { trackerId?: string; budgetMs: number },
  deps: LookupDeps = {},
): Promise<StoredLinksResult> {
  const now = deps.now ?? Date.now;
  const deadline = now() + opts.budgetMs;
  const admin = createAdminClient();
  const result: StoredLinksResult = { samples: 0, found: 0, resolved: 0 };

  let query = admin
    .from("snapshots")
    .select("id, tracker_id, day_number, sample, references, inline_links, overview_markdown")
    .gt("links_unresolved", 0)
    .gte("captured_at", new Date(now() - MAX_AGE_MS).toISOString());
  if (opts.trackerId) query = query.eq("tracker_id", opts.trackerId);
  const { data, error } = await query.order("captured_at", { ascending: false }).limit(SAMPLES_PER_CALL);
  if (error) throw new Error(`Could not load samples with open links: ${error.message}`);

  const trackers = new Map<string, Tracker>();
  const changedDays = new Map<string, Set<number>>();
  for (const sample of (data ?? []) as StoredSample[]) {
    const left = deadline - now();
    if (left <= 0) break;
    const tracker = trackers.get(sample.tracker_id) ?? (await loadTracker(admin, sample.tracker_id));
    if (!tracker) continue;
    trackers.set(tracker.id, tracker);

    const startedAt = now();
    const links = await resolveOverviewLinks(
      {
        references: (sample.references ?? []) as OverviewReference[],
        inlineLinks: (sample.inline_links ?? []) as OverviewInlineLink[],
        markdown: sample.overview_markdown ?? null,
      },
      left,
      deps,
    );
    result.samples += 1;
    result.found += links.found;
    result.resolved += links.resolved;
    if (links.found > 0) await logApiCall(admin, linkLookupLog(links, tracker, now() - startedAt));

    const { error: updateError } = await admin
      .from("snapshots")
      .update({
        references: links.references,
        inline_links: links.inlineLinks,
        overview_markdown: links.markdown,
        links_unresolved: links.found - links.resolved,
      })
      .eq("id", sample.id);
    if (updateError) throw new Error(`Could not save resolved links: ${updateError.message}`);
    if (links.resolved > 0) {
      const days = changedDays.get(tracker.id) ?? new Set<number>();
      changedDays.set(tracker.id, days.add(sample.day_number));
    }
  }

  for (const [trackerId, days] of changedDays) {
    await correctKeyword(admin, trackers.get(trackerId) as Tracker, days);
  }
  return result;
}

/** resolveStoredLinks for background work: a failure is logged, never thrown (the daily job tries again). */
export async function finishLinksInBackground(trackerId: string, budgetMs: number): Promise<void> {
  try {
    await resolveStoredLinks({ trackerId, budgetMs });
  } catch (err) {
    console.error("finishing links failed", trackerId, err instanceof Error ? err.message : err);
  }
}

async function loadTracker(admin: SupabaseClient, trackerId: string): Promise<Tracker | null> {
  const { data, error } = await admin.from("trackers").select("*").eq("id", trackerId).maybeSingle();
  if (error) throw new Error(`Could not load the keyword: ${error.message}`);
  return (data as Tracker | null) ?? null;
}

type DaySample = Pick<Snapshot, "id" | "day_number" | "sample" | "overview_text" | "references">;

/**
 * Recomputes what a keyword derives from its citations' addresses after some
 * changed: the change shown on each affected day and the day after it, and
 * when the owner's site was first cited (a redirect link hides the site).
 */
export async function correctKeyword(
  admin: SupabaseClient,
  tracker: Pick<Tracker, "id" | "target_domain" | "cited_on_day">,
  days: Set<number>,
): Promise<void> {
  const { data, error } = await admin
    .from("snapshots")
    .select("id, day_number, sample, overview_text, references")
    .eq("tracker_id", tracker.id)
    .order("day_number", { ascending: true })
    .order("sample", { ascending: true });
  if (error) throw new Error(`Could not load samples: ${error.message}`);
  const samples = (data ?? []) as DaySample[];

  const byDay = new Map<number, DaySample[]>();
  for (const sample of samples) byDay.set(sample.day_number, [...(byDay.get(sample.day_number) ?? []), sample]);
  const affected = new Set([...days].flatMap((day) => [day, day + 1]));
  for (const day of affected) {
    const current = byDay.get(day);
    if (!current) continue;
    const previous = byDay.get(day - 1);
    const diff = computeDayDiff(previous ? previous.map(comparable) : null, current.map(comparable));
    const { error: diffError } = await admin.from("snapshots").update({ diff }).eq("id", current[0].id);
    if (diffError) throw new Error(`Could not save day changes: ${diffError.message}`);
  }

  const target = tracker.target_domain;
  if (!target) return;
  const first = samples.find((s) => (s.references ?? []).some((ref) => domainMatches(ref.domain, target)));
  if (first && (tracker.cited_on_day == null || first.day_number < tracker.cited_on_day)) {
    const { error: citedError } = await admin
      .from("trackers")
      .update({ cited_on_day: first.day_number })
      .eq("id", tracker.id);
    if (citedError) throw new Error(`Could not save the citation day: ${citedError.message}`);
  }
}

function comparable(sample: Pick<Snapshot, "overview_text" | "references">): Comparable {
  return { text: sample.overview_text, references: sample.references ?? [] };
}
