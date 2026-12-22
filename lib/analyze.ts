/**
 * Orchestrates the report and the draft for one tracker. The analysis and the
 * draft are separate Claude calls that run in separate requests (each takes
 * minutes), so neither one risks the platform's function time limit.
 * Writes analyses / drafts / api_log rows with the admin client: callers must
 * already have verified ownership (route handlers) or be the secret-protected cron.
 */

import { estimateAnthropicCost, logApiCall } from "@/lib/api-log";
import {
  CLAUDE_MODEL,
  analyzeOverviews,
  anthropicErrorStatus,
  webSearchCost,
  writeDraft,
  type AnalysisSnapshotInput,
} from "@/lib/claude";
import { anthropicCredentialsFor } from "@/lib/own-keys";
import { resolveStoredLinks } from "@/lib/stored-links";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Analysis, ApiLogInsert, Draft, DraftMode, Snapshot, Tracker, TrackerStatus } from "@/lib/types";

type Admin = ReturnType<typeof createAdminClient>;

/** Thrown when a report is already being built for the tracker. */
export class AnalysisInProgressError extends Error {
  constructor() {
    super("Your report is already being built. Give it a minute.");
    this.name = "AnalysisInProgressError";
  }
}

/** Thrown when a draft is already being written for the tracker's report. */
export class DraftInProgressError extends Error {
  constructor() {
    super("Your page is already being written. Give it a minute.");
    this.name = "DraftInProgressError";
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whose keys a keyword's Claude calls ran on, for its api_log rows. */
function billingOf(tracker: Pick<Tracker, "user_id" | "billing_source">): Pick<ApiLogInsert, "billing_source" | "user_id"> {
  return { billing_source: tracker.billing_source ?? "platform", user_id: tracker.user_id ?? null };
}

async function loadTracker(admin: Admin, trackerId: string): Promise<Tracker> {
  const { data, error } = await admin.from("trackers").select("*").eq("id", trackerId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Keyword not found");
  return data as Tracker;
}

async function loadSnapshots(admin: Admin, trackerId: string): Promise<Snapshot[]> {
  const { data, error } = await admin
    .from("snapshots")
    .select("*")
    .eq("tracker_id", trackerId)
    .order("day_number", { ascending: true })
    .order("sample", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as Snapshot[];
}

async function loadLatestAnalysis(admin: Admin, trackerId: string, onlyDone = false): Promise<Analysis | null> {
  let query = admin.from("analyses").select("*").eq("tracker_id", trackerId);
  if (onlyDone) query = query.eq("status", "done");
  const { data, error } = await query.order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Analysis | null) ?? null;
}

function toAnalysisSnapshot(s: Snapshot): AnalysisSnapshotInput {
  return {
    day_number: s.day_number,
    sample: s.sample,
    captured_at: s.captured_at,
    has_overview: s.has_overview,
    overview_text: s.overview_text,
    overview_markdown: s.overview_markdown,
    references: s.references ?? [],
    inline_links: s.inline_links ?? [],
  };
}

/**
 * Time a report may spend finishing the keyword's redirect links before it
 * reads the cited pages. The most seen in one keyword-day is 32 links, at two
 * to three seconds each; a report itself has taken up to 510 seconds of the
 * function's 800.
 */
const LINKS_BEFORE_REPORT_MS = 100_000;

/**
 * The snapshots a report is built from, with any Google redirect links still
 * open resolved first: the report counts citations by address and opens the
 * most cited pages. Best effort: on a failure it works with what is stored.
 */
async function withResolvedLinks(admin: Admin, trackerId: string, snapshots: Snapshot[]): Promise<Snapshot[]> {
  if (!snapshots.some((s) => (s.links_unresolved ?? 0) > 0)) return snapshots;
  try {
    const { resolved } = await resolveStoredLinks({ trackerId, budgetMs: LINKS_BEFORE_REPORT_MS });
    return resolved > 0 ? await loadSnapshots(admin, trackerId) : snapshots;
  } catch (err) {
    console.error("finishing links before the report failed", trackerId, errorMessage(err));
    return snapshots;
  }
}

/** Number of distinct captured days among the snapshots (each day holds several samples). */
function countDays(snapshots: Pick<Snapshot, "day_number">[]): number {
  return new Set(snapshots.map((s) => s.day_number)).size;
}

/**
 * Status for a tracker that is not being analyzed and has no usable prior
 * status: "analyzed" when a finished report exists (it keeps capturing until
 * all days are in), else "ready" once all days are in, else "tracking".
 */
export function restingStatus(tracker: Pick<Tracker, "day_count" | "days_target">, hasReport: boolean): TrackerStatus {
  if (hasReport) return "analyzed";
  return tracker.day_count >= tracker.days_target ? "ready" : "tracking";
}

/**
 * Status for a tracker whose report just finished. A paused keyword stays
 * paused: a report must not restart the daily capture the user stopped.
 */
export function statusAfterAnalysis(previous: TrackerStatus): TrackerStatus {
  return previous === "paused" ? "paused" : "analyzed";
}

/** Error recorded when the platform stopped a report before it finished (e.g. the function hit maxDuration). */
const STALE_ANALYSIS_MESSAGE = "This took too long and was stopped. Try again.";

/** An "analyzing" tracker whose newest analyses row is older than this is considered abandoned. */
const STALE_ANALYSIS_MS = 15 * 60 * 1000;

/**
 * Put a tracker that is stuck in "analyzing" back into a resting state. When
 * the platform stops the function mid-run nothing would ever update the rows
 * again. Idempotent and cheap, so callers run it before acting on the tracker.
 * Returns whether anything changed.
 */
export async function recoverStaleAnalysis(trackerId: string): Promise<{ recovered: boolean }> {
  const admin = createAdminClient();
  const tracker = await loadTracker(admin, trackerId);
  if (tracker.status !== "analyzing") return { recovered: false };

  const analysis = await loadLatestAnalysis(admin, trackerId);
  const stale = !analysis || Date.now() - new Date(analysis.created_at).getTime() > STALE_ANALYSIS_MS;
  if (!stale) return { recovered: false };

  if (analysis?.status === "running") {
    const { error } = await admin
      .from("analyses")
      .update({ status: "error", step: null, error: STALE_ANALYSIS_MESSAGE })
      .eq("id", analysis.id);
    if (error) throw new Error(error.message);
  }

  const done = await loadLatestAnalysis(admin, trackerId, true);
  const { error: trackerError } = await admin
    .from("trackers")
    .update({
      status: restingStatus(tracker, Boolean(done)),
      last_error: done ? null : STALE_ANALYSIS_MESSAGE,
    })
    .eq("id", trackerId);
  if (trackerError) throw new Error(trackerError.message);

  return { recovered: true };
}

/**
 * Build the report for a tracker: patterns, citation research, blueprint and
 * summary. Claims the tracker atomically (status "analyzing"), so two callers
 * cannot start two paid analyses; the loser gets AnalysisInProgressError.
 * On success the tracker is "analyzed", or stays "paused" if it was paused;
 * the draft is written separately (regenerateDraft), which the keyword page
 * starts automatically.
 * Throws on failure after recording the error on the analyses row and the tracker.
 */
export async function runAnalysis(trackerId: string): Promise<Analysis> {
  const admin = createAdminClient();
  const tracker = await loadTracker(admin, trackerId);
  if (tracker.status === "analyzing") throw new AnalysisInProgressError();
  const snapshots = await loadSnapshots(admin, trackerId);
  if (!snapshots.some((s) => s.has_overview)) {
    throw new Error("No AI Overview has appeared for this keyword yet");
  }
  // The owner's own key for a keyword on their own keys (throws before anything is claimed when it is missing).
  const credentials = await anthropicCredentialsFor(tracker, admin);

  // Where to put the tracker back if this run fails: its previous resting state
  // (a paused keyword stays paused, an analyzed one keeps its old report).
  const fallback: TrackerStatus = tracker.status;

  const { data: claimed, error: claimError } = await admin
    .from("trackers")
    .update({ status: "analyzing", last_error: null })
    .eq("id", trackerId)
    .neq("status", "analyzing")
    .select("id");
  if (claimError) throw new Error(claimError.message);
  if (!claimed?.length) throw new AnalysisInProgressError();

  // How much data the report is built from, written up front so the progress UI can show it.
  const samplesTotal = snapshots.length;
  const daysTotal = countDays(snapshots);

  const { data: inserted, error: insertError } = await admin
    .from("analyses")
    .insert({
      tracker_id: trackerId,
      status: "running",
      step: "Starting",
      model: CLAUDE_MODEL,
      samples_total: samplesTotal,
      days_total: daysTotal,
    })
    .select("*")
    .single();
  if (insertError || !inserted) {
    await admin.from("trackers").update({ status: fallback }).eq("id", trackerId);
    throw new Error(insertError?.message ?? "Could not start the analysis");
  }
  const analysisId = (inserted as Analysis).id;
  const startedAt = Date.now();

  try {
    const result = await analyzeOverviews(
      {
        keyword: tracker.keyword,
        locationName: tracker.location_name,
        languageCode: tracker.language_code,
        snapshots: (await withResolvedLinks(admin, trackerId, snapshots)).map(toAnalysisSnapshot),
        targetDomain: tracker.target_domain,
        userEdge: tracker.user_edge,
        competitorPolicy: tracker.competitor_policy ?? "avoid",
      },
      {
        onStep: async (step) => {
          await admin.from("analyses").update({ step }).eq("id", analysisId);
        },
        credentials,
      },
    );

    const { data: doneRow, error: doneError } = await admin
      .from("analyses")
      .update({
        patterns: result.patterns,
        citation_research: result.citation_research,
        blueprint: result.blueprint,
        summary_md: result.summary_md,
        samples_total: samplesTotal,
        days_total: daysTotal,
        usage: result.usage,
        model: result.model,
        status: "done",
        step: null,
      })
      .eq("id", analysisId)
      .select("*")
      .single();
    if (doneError || !doneRow) throw new Error(doneError?.message ?? "Could not save the analysis");

    await logApiCall(admin, {
      tracker_id: trackerId,
      provider: "anthropic",
      endpoint: "messages:analyze",
      status: 200,
      cost_usd: estimateAnthropicCost(result.usage),
      duration_ms: Date.now() - startedAt,
      ...billingOf(tracker),
    });

    await admin
      .from("trackers")
      .update({ status: statusAfterAnalysis(fallback), last_error: null })
      .eq("id", trackerId);
    return doneRow as Analysis;
  } catch (err) {
    const message = errorMessage(err);
    await admin.from("analyses").update({ status: "error", error: message, step: null }).eq("id", analysisId);
    await admin.from("trackers").update({ status: fallback, last_error: message }).eq("id", trackerId);
    await logApiCall(admin, {
      tracker_id: trackerId,
      provider: "anthropic",
      endpoint: "messages:analyze",
      status: anthropicErrorStatus(err),
      cost_usd: 0,
      duration_ms: Date.now() - startedAt,
      error: message,
      ...billingOf(tracker),
    });
    throw err;
  }
}

/**
 * A draft claim (analyses.draft_started_at) older than this is considered
 * abandoned: the platform stopped the function before it could release it.
 * Longer than the route's and the cron's maxDuration (800 s).
 */
export const STALE_DRAFT_MS = 15 * 60 * 1000;

/** True while a draft is being written for the report (a claim younger than STALE_DRAFT_MS). Pure. */
export function isDraftWriting(
  analysis: { draft_started_at?: string | null } | null,
  now = Date.now(),
): boolean {
  const startedAt = analysis?.draft_started_at;
  if (!startedAt) return false;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && now - started < STALE_DRAFT_MS;
}

/**
 * Write a draft of one mode from the latest finished analysis. With `notes`,
 * revises the latest draft of that same mode and analysis; otherwise writes a
 * fresh page (a draft left over from an older analysis is not reused). A
 * researched draft (the default) searches the web for its figures and cites
 * them; a placeholders draft leaves [ADD YOUR DATA: ...] marks for the author.
 * Claims the report atomically (analyses.draft_started_at), so two callers
 * (the cron and the keyword page, or two browser tabs) cannot pay for the same
 * draft twice; the loser gets DraftInProgressError. A claim the platform never
 * released is taken over after STALE_DRAFT_MS.
 * Returns the new drafts row.
 */
export async function regenerateDraft(
  trackerId: string,
  notes?: string | null,
  mode: DraftMode = "researched",
): Promise<Draft> {
  const admin = createAdminClient();
  const tracker = await loadTracker(admin, trackerId);

  const analysis = await loadLatestAnalysis(admin, trackerId, true);
  if (!analysis?.patterns || !analysis.blueprint) {
    throw new Error("Build the report first, then you can write a new draft");
  }

  const { data: previousRow, error: previousError } = await admin
    .from("drafts")
    .select("*")
    .eq("tracker_id", trackerId)
    .eq("analysis_id", analysis.id)
    .eq("mode", mode)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (previousError) throw new Error(previousError.message);
  const previous = previousRow as Draft | null;

  const cleanNotes = notes?.trim() ? notes.trim() : null;
  // The owner's own key for a keyword on their own keys (throws before the claim when it is missing).
  const credentials = await anthropicCredentialsFor(tracker, admin);

  // One claim per report serializes both modes and notes revisions too, which
  // matches the UI (both buttons are disabled while any draft is written).
  const cutoff = new Date(Date.now() - STALE_DRAFT_MS).toISOString();
  const { data: claimed, error: claimError } = await admin
    .from("analyses")
    .update({ draft_started_at: new Date().toISOString() })
    .eq("id", analysis.id)
    .or(`draft_started_at.is.null,draft_started_at.lt.${cutoff}`)
    .select("id");
  if (claimError) throw new Error(claimError.message);
  if (!claimed?.length) throw new DraftInProgressError();

  const startedAt = Date.now();

  try {
    const written = await writeDraft(
      {
        keyword: tracker.keyword,
        blueprint: analysis.blueprint,
        patterns: analysis.patterns,
        citationResearch: analysis.citation_research ?? [],
        stableCore: analysis.patterns.stable_core,
        userEdge: tracker.user_edge,
        targetDomain: tracker.target_domain,
        competitorPolicy: tracker.competitor_policy ?? "avoid",
        mode,
        notes: cleanNotes,
        previousDraft:
          cleanNotes && previous?.content_md
            ? { title: previous.title ?? "", content_md: previous.content_md }
            : null,
      },
      { credentials },
    );

    const { data: draftRow, error: draftError } = await admin
      .from("drafts")
      .insert({
        tracker_id: trackerId,
        analysis_id: analysis.id,
        mode,
        sources: mode === "researched" ? written.sources : null,
        title: written.title,
        meta_description: written.meta_description,
        h1: written.h1,
        outline: written.outline,
        content_md: written.content_md,
        why_better_md: written.why_better_md,
        notes: cleanNotes,
        model: written.model,
        usage: written.usage,
      })
      .select("*")
      .single();
    if (draftError || !draftRow) throw new Error(draftError?.message ?? "Could not save the draft");

    await logApiCall(admin, {
      tracker_id: trackerId,
      provider: "anthropic",
      endpoint: "messages:draft",
      status: 200,
      // Tokens plus the per-search fee a researched draft pays (fetches are free).
      cost_usd: estimateAnthropicCost(written.usage) + webSearchCost(written.usage),
      duration_ms: Date.now() - startedAt,
      ...billingOf(tracker),
    });

    return draftRow as Draft;
  } catch (err) {
    await logApiCall(admin, {
      tracker_id: trackerId,
      provider: "anthropic",
      endpoint: "messages:draft",
      status: anthropicErrorStatus(err),
      cost_usd: 0,
      duration_ms: Date.now() - startedAt,
      error: errorMessage(err),
      ...billingOf(tracker),
    });
    throw err;
  } finally {
    // Release the claim whatever happened. A function the platform killed never
    // gets here; its claim expires after STALE_DRAFT_MS instead.
    const { error: releaseError } = await admin
      .from("analyses")
      .update({ draft_started_at: null })
      .eq("id", analysis.id);
    if (releaseError) console.warn("draft claim release failed", releaseError.message);
  }
}

/** Report then the ready-to-publish draft, back to back. For scripts and callers with their own time budget. */
export async function runAnalysisAndDraft(trackerId: string): Promise<{ analysis: Analysis; draft: Draft }> {
  const analysis = await runAnalysis(trackerId);
  const draft = await regenerateDraft(trackerId, null, "researched");
  return { analysis, draft };
}

/** True when a finished analysis exists but a newer snapshot has landed since it was built. */
export function isReportStale(
  analysis: Pick<Analysis, "status" | "created_at"> | null,
  snapshots: Pick<Snapshot, "captured_at">[],
): boolean {
  if (!analysis || analysis.status !== "done") return false;
  const latest = snapshots.reduce((max, s) => (s.captured_at > max ? s.captured_at : max), "");
  return Boolean(latest) && latest > analysis.created_at;
}
