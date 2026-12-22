import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CircleCheck, Globe, TriangleAlert } from "lucide-react";
import { AutoRefresh } from "@/components/app/auto-refresh";
import { CitationsTable } from "@/components/app/citations-table";
import { DraftAutoStart } from "@/components/app/draft-auto-start";
import { DraftView, type DraftVersions } from "@/components/app/draft-view";
import { ReportView } from "@/components/app/report-view";
import { StatusChip } from "@/components/app/status-chip";
import { Timeline } from "@/components/app/timeline";
import { TrackerControls } from "@/components/app/tracker-controls";
import { Chip } from "@/components/ui/chip";
import { isDraftWriting, isReportStale, recoverStaleAnalysis } from "@/lib/analyze";
import { ReportAutoStart } from "@/components/app/report-auto-start";
import { aggregateCitations, countTotals } from "@/lib/citations";
import { finishingLinks } from "@/lib/stored-links";
import { createClient } from "@/lib/supabase/server";
import { LANGUAGES, type Analysis, type Draft, type DraftMode, type Snapshot, type Tracker } from "@/lib/types";
import { Tabs, resolveTab } from "./tabs";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
};

/** Postgres "invalid input syntax" (e.g. an id that is not a uuid): treat as not found. */
const INVALID_TEXT_REPRESENTATION = "22P02";

/** Enough recent drafts to find the newest of both versions for the current report. */
const DRAFTS_TO_LOAD = 10;

/**
 * The newest draft of each version written for the given report, from rows
 * ordered newest first. Drafts of older reports are ignored. Rows from before
 * the two versions existed carry no mode and count as placeholder drafts.
 */
function latestDraftsFor(rows: Draft[], analysisId: string | null): DraftVersions {
  const drafts: DraftVersions = { researched: null, placeholders: null };
  if (!analysisId) return drafts;
  for (const row of rows) {
    if (row.analysis_id !== analysisId) continue;
    const mode: DraftMode = row.mode === "researched" ? "researched" : "placeholders";
    if (!drafts[mode]) drafts[mode] = row;
  }
  return drafts;
}

export async function generateMetadata({ params }: Pick<PageProps, "params">): Promise<Metadata> {
  const { id } = await params;
  const supabase = await createClient();
  const { data } = await supabase.from("trackers").select("keyword").eq("id", id).maybeSingle();
  const keyword = (data as Pick<Tracker, "keyword"> | null)?.keyword;
  return { title: keyword ?? "Keyword" };
}

/** Keyword page: header with status and controls, then the Timeline / Citations / Report / Draft tab. */
export default async function TrackerPage({ params, searchParams }: PageProps) {
  const [{ id }, { tab }] = await Promise.all([params, searchParams]);
  const supabase = await createClient();

  const { data: trackerRow, error: trackerError } = await supabase
    .from("trackers")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (trackerError) {
    if (trackerError.code === INVALID_TEXT_REPRESENTATION) notFound();
    throw new Error(`Could not load the keyword: ${trackerError.message}`);
  }
  if (!trackerRow) notFound();
  let tracker = trackerRow as Tracker;

  // A report the platform stopped mid-way would show "Writing your report" forever.
  // Recovery is idempotent and only touches trackers stuck for 15+ minutes.
  if (tracker.status === "analyzing") {
    try {
      const { recovered } = await recoverStaleAnalysis(id);
      if (recovered) {
        const { data: fresh } = await supabase.from("trackers").select("*").eq("id", id).maybeSingle();
        if (fresh) tracker = fresh as Tracker;
      }
    } catch (err) {
      console.error("stale analysis recovery failed", err instanceof Error ? err.message : err);
    }
  }

  const [snapshotsRes, analysisRes, reportRes, draftRes, accountRes] = await Promise.all([
    supabase
      .from("snapshots")
      .select("*")
      .eq("tracker_id", id)
      .order("day_number", { ascending: true })
      .order("sample", { ascending: true }),
    // The newest report of any status: says whether one is running or the last run failed.
    supabase
      .from("analyses")
      .select("*")
      .eq("tracker_id", id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    // The newest finished report: what the Report tab shows, even after a later re-run failed.
    supabase
      .from("analyses")
      .select("*")
      .eq("tracker_id", id)
      .eq("status", "done")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    // The newest drafts, both versions: the keyword page shows the latest of each for the current report.
    supabase
      .from("drafts")
      .select("*")
      .eq("tracker_id", id)
      .order("created_at", { ascending: false })
      .limit(DRAFTS_TO_LOAD),
    // The owner's plan: the staff plan never pays credits. Read through RLS (own row only).
    supabase.from("accounts").select("plan").eq("user_id", tracker.user_id).maybeSingle(),
  ]);
  if (snapshotsRes.error) console.error("snapshots query failed", snapshotsRes.error.message);
  if (analysisRes.error) console.error("analysis query failed", analysisRes.error.message);
  if (reportRes.error) console.error("report query failed", reportRes.error.message);
  if (draftRes.error) console.error("draft query failed", draftRes.error.message);

  const snapshots = (snapshotsRes.data ?? []) as Snapshot[];
  const analysis = (analysisRes.data as Analysis | null) ?? null;
  const report = (reportRes.data as Analysis | null) ?? null;
  const drafts = latestDraftsFor((draftRes.data ?? []) as Draft[], report?.id ?? null);

  const citationRows = aggregateCitations(snapshots);
  // Each day holds several samples (one snapshot row each); the report and the Citations tab count samples.
  const totals = countTotals(snapshots);
  const snapshotsWithOverview = totals.samplesWithOverview;
  const analyzing = tracker.status === "analyzing";
  // A finished report exists and none is being built. A paused keyword keeps its report and stays paused.
  const hasReport = !analyzing && report !== null;
  const activeTab = resolveTab(tab, hasReport);
  // The report is done but its ready-to-publish page was never written (the function was
  // stopped in between, or the report predates that version): write it on open.
  // Another request (the cron, another tab) is writing the ready-to-publish page right now.
  const draftWriting = report !== null && drafts.researched === null && isDraftWriting(report);
  const needsDraft = !analyzing && report !== null && drafts.researched === null && !draftWriting;
  // All days are in but no report was ever built (the cron ran out of time): build it on open.
  const needsReport = tracker.status === "ready" && !analysis && snapshotsWithOverview > 0;
  // A report exists but days were captured after it: offer a fresh one once all days are in.
  const reportStale =
    tracker.status === "analyzed" && tracker.day_count >= tracker.days_target && isReportStale(report, snapshots);
  // Keywords on the app's keys pay credits for extra reports and pages (never on the staff plan);
  // keywords on the owner's own keys are free here and refresh their report by themselves on the last day.
  const ownKeys = tracker.billing_source === "own_keys";
  const staffPlan = (accountRes.data as { plan?: string } | null)?.plan === "staff";
  const chargesCredits = !ownKeys && !staffPlan;
  // The last of a new capture's citation links are still being looked up: they fill in by themselves.
  const linksPending = finishingLinks(snapshots);
  const languageName = LANGUAGES.find((l) => l.code === tracker.language_code)?.name ?? tracker.language_code;
  const deviceName = tracker.device === "mobile" ? "Mobile" : "Desktop";

  return (
    <div>
      {analyzing ? <AutoRefresh intervalMs={4000} /> : null}
      {draftWriting && !analyzing ? <AutoRefresh intervalMs={5000} /> : null}
      {linksPending && !analyzing && !draftWriting ? <AutoRefresh intervalMs={5000} /> : null}
      {needsDraft && activeTab !== "draft" ? (
        <DraftAutoStart trackerId={tracker.id} analysisId={report.id} silent />
      ) : null}

      <Link href="/app" className="inline-flex items-center gap-1.5 text-sm text-ink-muted hover:text-ink">
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Your keywords
      </Link>

      <div className="mt-4 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="max-w-full break-words text-3xl font-bold tracking-tight text-ink">{tracker.keyword}</h1>
            <StatusChip tracker={tracker} />
          </div>
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-muted">
            <span className="inline-flex items-center gap-1.5">
              <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {tracker.location_name}
            </span>
            <span aria-hidden="true">·</span>
            <span>{languageName}</span>
            <span aria-hidden="true">·</span>
            <span>{deviceName}</span>
            {tracker.target_domain ? (
              <>
                <span aria-hidden="true">·</span>
                <span>Watching for {tracker.target_domain}</span>
              </>
            ) : null}
            {ownKeys ? (
              <>
                <span aria-hidden="true">·</span>
                <span>On your own keys</span>
              </>
            ) : null}
          </p>
          {tracker.cited_on_day != null ? (
            <div className="mt-3">
              <Chip tone="good">
                <CircleCheck className="h-3 w-3" aria-hidden="true" />
                You were cited on day {tracker.cited_on_day}
              </Chip>
            </div>
          ) : null}
          {tracker.status === "error" && tracker.last_error ? (
            <div role="alert" className="mt-3 flex items-start gap-2 rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <p>{tracker.last_error}</p>
            </div>
          ) : null}
        </div>

        <TrackerControls
          tracker={{
            id: tracker.id,
            status: tracker.status,
            keep_tracking: tracker.keep_tracking,
            share_token: tracker.share_token ?? null,
          }}
          hasReport={report !== null}
        />
      </div>

      <div className="mt-8">
        <Tabs trackerId={tracker.id} active={activeTab} citationsCount={citationRows.length} analyzing={analyzing} />
      </div>

      <div className="mt-6">
        {activeTab === "timeline" ? (
          <Timeline snapshots={snapshots} tracker={tracker} />
        ) : activeTab === "citations" ? (
          <CitationsTable
            rows={citationRows}
            totalSamples={totals.samples}
            totalDays={totals.days}
            targetDomain={tracker.target_domain}
          />
        ) : activeTab === "report" ? (
          needsReport ? (
            <ReportAutoStart trackerId={tracker.id} daysTarget={tracker.days_target} />
          ) : (
            <ReportView
              tracker={tracker}
              analysis={analysis}
              report={report}
              snapshotsWithOverview={snapshotsWithOverview}
              daysWithOverview={totals.daysWithOverview}
              dayCount={tracker.day_count}
              staleReport={reportStale}
              chargesCredits={chargesCredits}
              updatesAtTarget={ownKeys}
            />
          )
        ) : (
          <DraftView
            trackerId={tracker.id}
            keyword={tracker.keyword}
            drafts={drafts}
            canRegenerate={hasReport}
            autoStart={needsDraft ? report.id : null}
            writing={draftWriting}
            chargesCredits={chargesCredits}
          />
        )}
      </div>
    </div>
  );
}
