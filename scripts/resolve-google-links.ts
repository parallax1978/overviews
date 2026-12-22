/**
 * Replaces every Google redirect link (https://google.com/goto?url=...) still
 * stored in snapshots, however old. The app does this by itself for recent
 * samples (lib/stored-links.ts); this is for a backlog. Also corrects the
 * day-to-day changes and the "you were cited" day of the keywords it touched,
 * and swaps the same links inside their reports. Safe to run again: links that
 * still won't resolve are left as they are.
 *
 *   npx tsx --conditions=react-server scripts/resolve-google-links.ts [--dry-run]
 *
 * Reads Supabase settings from .env.local (or the environment).
 */
import { existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const envFile = path.join(root, ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

/** Google limits these lookups per address, so allow for waiting (see lib/google-redirect.ts). */
const BUDGET_PER_SAMPLE_MS = 5 * 60 * 1000;

type Row = Record<string, unknown>;

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const { isGoogleRedirect, resolveGoogleRedirect, resolveOverviewLinks } = await import("@/lib/google-redirect");
  const { normalizeUrl } = await import("@/lib/overview");
  const { correctKeyword } = await import("@/lib/stored-links");
  const { domainFromUrl } = await import("@/lib/utils");
  const admin = createAdminClient();

  // 1. Snapshots with a redirect link anywhere (a few thousand rows at most: filtered here).
  const rows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from("snapshots")
      .select("id, tracker_id, day_number, sample, references, inline_links, overview_markdown")
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as Row[]).filter((r) => JSON.stringify(r).includes("google.com/goto")));
    if ((data ?? []).length < 1000) break;
  }

  const destination = new Map<string, string>();
  const touched = new Map<string, Set<number>>();
  let found = 0;
  let resolved = 0;
  for (const row of rows) {
    const before = {
      references: (row.references ?? []) as never[],
      inlineLinks: (row.inline_links ?? []) as never[],
      markdown: (row.overview_markdown as string | null) ?? null,
    };
    const after = await resolveOverviewLinks(before, BUDGET_PER_SAMPLE_MS);
    if (after.found === 0) continue;
    found += after.found;
    resolved += after.resolved;
    // Remember each redirect's page for the reports below.
    for (const [from, to] of after.destinations) destination.set(from, to);
    if (after.resolved === 0) continue;
    const days = touched.get(row.tracker_id as string) ?? new Set<number>();
    touched.set(row.tracker_id as string, days.add(row.day_number as number));
    console.log(`snapshot ${row.id} (day ${row.day_number}, sample ${row.sample}): ${after.resolved} of ${after.found} resolved`);
    if (!dryRun) {
      const { error: updateError } = await admin
        .from("snapshots")
        .update({
          references: after.references,
          inline_links: after.inlineLinks,
          overview_markdown: after.markdown,
          links_unresolved: after.found - after.resolved,
        })
        .eq("id", row.id as string);
      if (updateError) throw new Error(updateError.message);
    }
  }

  // 2. The day-to-day changes and the "you were cited" day follow from the addresses: correct them too.
  for (const [trackerId, days] of touched) {
    if (dryRun) continue;
    const { data: tracker, error: trackerError } = await admin
      .from("trackers")
      .select("id, target_domain, cited_on_day")
      .eq("id", trackerId)
      .single();
    if (trackerError) throw new Error(trackerError.message);
    await correctKeyword(admin, tracker, days);
    console.log(`keyword ${trackerId}: corrected ${days.size} days`);
  }

  // 3. Reports that name a redirect link: point them at the pages too.
  const { data: analyses, error: analysesError } = await admin.from("analyses").select("id, patterns, citation_research");
  if (analysesError) throw new Error(analysesError.message);
  for (const analysis of ((analyses ?? []) as Row[]).filter((a) => JSON.stringify(a).includes("google.com/goto"))) {
    let changed = 0;
    const fix = async (item: { url?: string; domain?: string }) => {
      if (!item.url || !isGoogleRedirect(item.url)) return;
      const target = destination.get(item.url) ?? (await resolveGoogleRedirect(item.url).then((t) => (t ? normalizeUrl(t) : null)));
      if (!target) return;
      item.url = target;
      item.domain = domainFromUrl(target);
      changed++;
    };
    const research = (analysis.citation_research ?? []) as { url?: string; domain?: string }[];
    for (const item of research) await fix(item);
    const patterns = (analysis.patterns ?? {}) as { frequent_sources?: { url?: string; domain?: string }[] };
    for (const item of patterns.frequent_sources ?? []) await fix(item);
    if (changed === 0) continue;
    console.log(`report ${analysis.id}: ${changed} links pointed at their pages`);
    if (!dryRun) {
      const { error: updateError } = await admin
        .from("analyses")
        .update({ citation_research: research, patterns })
        .eq("id", analysis.id as string);
      if (updateError) throw new Error(updateError.message);
    }
  }

  console.log(`${dryRun ? "[dry run] " : ""}${resolved} of ${found} redirect links resolved.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
