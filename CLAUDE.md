# Legiit Overviews

A small SaaS: a user enters a Google search, we capture its AI Overview every day for 7 days
with DataForSEO, then Claude finds the patterns, studies the cited pages, and writes a better page.
The full product plan is in `PLAN.md`. Read it before changing product behavior.

## Stack

- Next.js 16 (App Router, TypeScript, Turbopack). **This Next.js version differs from older
  training data**: `proxy.ts` replaces `middleware.ts`, `params`/`searchParams` are Promises,
  `cookies()` is async. Docs ship in `node_modules/next/dist/docs/`.
- Tailwind CSS v4. Design tokens live in `app/globals.css` (`@theme`). Use the generated
  utilities (`text-ink`, `bg-brand`, `border-line`, `shadow-pop`, `rounded-card`) and the custom
  utilities (`brand-gradient`, `hero-dark`, `eyebrow`, `text-gradient`, `prose-overview`).
  Never hardcode hex colors in components.
- Supabase: Postgres + Auth (email OTP code / magic link, no passwords) + RLS.
  Schema: `supabase/migrations/0001_init.sql`. Types: `lib/types.ts`.
  Clients: `lib/supabase/server.ts` (user, RLS), `lib/supabase/client.ts` (browser),
  `lib/supabase/admin.ts` (service role, server only, bypasses RLS).
- DataForSEO SERP API for AI Overview capture: `lib/dataforseo.ts`. Google cites some pages as
  `google.com/goto?url=<token>` redirects and limits how fast they can be resolved: `lib/google-redirect.ts`
  paces the lookups, `lib/stored-links.ts` finishes what a capture had no time for
  (`snapshots.links_unresolved`), and `citationSite` in `lib/google-links.ts` names sources on screen.
- Anthropic SDK (`claude-opus-5-5`) for analysis and writing: `lib/claude.ts`.
- Billing: plans and credit prices in `lib/plans.ts` (pure); credits, refunds and the daily spend
  ceiling in `lib/billing.ts` (atomic SQL functions from `0006_billing.sql`, service role only);
  users' own API keys in `lib/own-keys.ts` (encrypted with `lib/crypto.ts`); Stripe in `lib/stripe.ts`
  and `lib/stripe-sync.ts` (webhook at `/api/stripe/webhook`; `lib/stripe-setup.ts` creates the product, prices, webhook and
  portal settings, run by `POST /api/stripe/setup` with the cron secret or `scripts/stripe-setup.ts`).
- Vercel hosting + Vercel Cron (`vercel.json` -> `/api/cron/capture`, daily).

## Rules

- Real APIs and real data only. No mock data, no fake fixtures in the app. Test fixtures saved
  from real responses live under `tests/fixtures/` and are used by unit tests only.
- Keep it simple for an everyday user: short sentences, no SEO jargon in the UI, one obvious
  next action per screen.
- Every external API call writes an `api_log` row (provider, endpoint, status, cost, duration).
  The one exception is the Clicky analytics relay (`lib/clicky.ts`): it passes visitors' own
  analytics pings through our domain and makes no API calls of its own.
- Server code that writes `snapshots`, `analyses`, `drafts` uses the admin client **after**
  verifying the caller owns the tracker (or from the cron, which is secret-protected).
- Env vars are read through `lib/env.ts` only.
- Credits are charged and refunded on the server only. Browsers can read their own `accounts`,
  `credit_ledger` and keywords, but create and change keywords only through server code
  (`0007_tracker_writes_server_only.sql`). A keyword's `billing_source` decides whose keys its API calls
  use and whether they cost credits.
- Commit messages: imperative, one line summary, blank line, details.

## Commands

```
npm run dev          # local dev server
npm run typecheck    # tsc --noEmit
npm run lint         # eslint
npm run test         # vitest unit tests
npm run build        # production build
```

## Layout

```
app/                 routes (landing, login, auth callbacks, /app dashboard, /api)
components/          ui primitives (button, card, chip, markdown), brand, site, app
lib/                 env, types, utils, auth, supabase clients, dataforseo, claude, capture, analyze
supabase/migrations  SQL schema (apply with `supabase db push`)
scripts/             one-off dev scripts (run with `npx tsx scripts/<name>.ts`)
tests/               vitest tests and real-response fixtures
```
