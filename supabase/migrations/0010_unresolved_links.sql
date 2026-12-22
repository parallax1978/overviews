-- How many of a sample's Google redirect links still have to be resolved to
-- the page they lead to (lib/google-redirect.ts). Google limits those lookups,
-- so lib/stored-links.ts finishes them after the capture.
alter table public.snapshots add column if not exists links_unresolved integer not null default 0;
create index if not exists snapshots_links_unresolved_idx on public.snapshots (captured_at desc) where links_unresolved > 0;
