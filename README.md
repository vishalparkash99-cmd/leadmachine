# LeadMachine

LeadMachine is an evidence-based B2B opportunity discovery app. It collects public signals, groups them by company, separates *buying intent* from simple hiring relevance, scores opportunities with an explainable rubric, and shows the source evidence behind every conclusion.

Stack: Cloudflare Workers, Cloudflare Queues, Supabase PostgreSQL REST, vanilla JS dashboard. No frontend framework or paid API is required.

## What changed in 0.2.0

- Company-level identity with conservative domain/name dedupe and merge tracking.
- Explainable 100-point scoring across seven dimensions; salary is never counted as project budget.
- Buying intent classification with explicit confidence, evidence snippets and AI suggestions validated against source text.
- Public contacts with `email_status` (`verified`, `publicly_listed`, `inferred`, `unverified`, etc.) instead of a single “email found” flag.
- Evidence-first opportunity detail API/dashboard: every score reason links back to a source, snippet and freshness.
- HMAC signed sessions via `POST /api/auth/login`; legacy `ADMIN_TOKEN` still works but emits `X-Deprecated-Auth`.
- Tenant-scoped REST paths, RLS grants limited to `service_role`, same-origin/allowlist CORS, rate limits and SSRF protections.
- Durable job records with idempotency, retry scheduling, locked claims, dead-letter queue and admin job visibility.
- Feedback endpoints (`relevant`, `irrelevant`, `incorrect_information`, etc.) that record outcomes and trigger re-scoring when an opportunity is rejected.
- Automated tests, typecheck and a clean Wrangler dry-run build.

## Prerequisites

- Node.js `>=22.12.0` is required by Wrangler `4.169.1`. The automated checks also pass on Node 20 for `tsc`/`node --test`, but `wrangler deploy` must be run with Node 22+.
- Cloudflare account and Supabase project.
- `npm install`.

## Database setup

Apply migrations in this order in the Supabase SQL editor:

1. `supabase/schema.sql`
2. `supabase/migration2.sql`
3. `supabase/migration3.sql`
4. `supabase/migration4.sql`

`migration3.sql` and `migration4.sql` are additive. `migration4.sql` adds tenant-safe uniqueness, retry state, merge RPCs, privacy processing, and idempotency guards.

`migration3.sql` is additive: it creates new tables/RPCs and adds nullable columns to `leads`. It does not delete existing lead data. The bootstrap tenant/user IDs are:

- Tenant: `00000000-0000-0000-0000-000000000001`
- User: `00000000-0000-0000-0000-000000000002`

RLS is enabled and all new functions/grants are limited to `service_role`. The Worker must use the Supabase `service_role` key, never the anon key.

## Environment

Copy `.dev.vars.example` to `.dev.vars` and fill in at minimum:

```env
SUPABASE_URL=https://YOUR-PROJECT.supabase.co
SUPABASE_SERVICE_KEY=your-service-role-key
ADMIN_TOKEN=long-random-token
SESSION_SECRET=another-long-random-secret
```

Optional JSON settings:

| Variable | Purpose |
| --- | --- |
| `ALLOWED_ORIGINS` | Comma-separated origins allowed to call the API cross-origin. Same-origin is always allowed. |
| `SCORING_CONFIG` | Weights must total 100; thresholds `hot > warm > 0`; `freshnessHalfLifeDays`. |
| `TARGET_SERVICES` | Service definitions with regex patterns and industries. |
| `TARGET_INDUSTRIES` | Industries used for company-fit scoring. |
| `ENRICHMENT_CONFIG` | `enabled`, `maxFetchBytes`, `timeoutMs`, `allowedHosts`. Disabled by default. |
| `AI_CONFIG` | `enabled`, `provider`, `model`, `timeoutMs`, `maxRetries`, `maxTokens`. Disabled by default. |
| `RETENTION_DAYS` | Retention policy input for future cleanup jobs. |

Secrets in production:

```bash
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_KEY
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put SESSION_SECRET
```

## Queues and deployment

`wrangler.toml` expects two queues:

```bash
npx wrangler queues create lead-queue
npx wrangler queues create lead-queue-dlq
```

Bindings:

- `LEAD_QUEUE` → `lead-queue` (producer + consumer)
- `DLQ_QUEUE` → `lead-queue-dlq` (dead-letter sink)
- `PRIMARY_QUEUE_NAME`, `DEAD_LETTER_QUEUE_NAME` → informational vars

Deploy and verify:

```bash
npm run typecheck
npm test
npm run build
npm run deploy
```

`npm run build` and `npm run deploy` require Node 22+. With the local Node 20 runtime, the build was verified using `npx -y node@22 ./node_modules/wrangler/bin/wrangler.js deploy --dry-run --outdir dist`.

The cron trigger runs at 03:00 UTC daily.

## API

All `/api/*` endpoints except `/api/health` and `/api/auth/login` require `Authorization: Bearer <session-token>`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Public health check. |
| POST | `/api/auth/login` | Exchange an admin/workspace token for a 12-hour HMAC session. |
| GET | `/api/auth/me` | Current principal. |
| POST | `/api/collect` | Fetch public signals and queue scoring jobs. |
| POST | `/api/reprocess` | Queue all recent leads for re-scoring. |
| GET | `/api/stats` | Counts, intent distribution, source/day breakdown, queue health. |
| GET | `/api/metrics` | Feedback outcome metrics. |
| GET | `/api/jobs` | Recent jobs, including retry/dead-letter state. |
| GET | `/api/leads` | Filter/list opportunities. Returns `X-Next-Cursor` when more pages exist. |
| GET | `/api/leads/:id` | Evidence-first opportunity view with score breakdown and contacts. |
| PATCH | `/api/leads/:id` | Update stage, notes, follow-up date. |
| POST | `/api/leads/:id/feedback` | Record relevance/outcome; rejected leads are re-scored. |
| GET | `/api/companies` | Find companies by domain. |
| GET | `/api/companies/:id` | Company facts, contacts, signals, scores and linked leads. |
| POST | `/api/companies/:id/enrich` | Queue public-website enrichment. |
| POST | `/api/privacy/requests` | Record an email/domain removal request. |

### `/api/leads` filters

| Parameter | Values |
| --- | --- |
| `label` | `unscored`, `hot`, `warm`, `cold` |
| `status` | `new`, `contacted`, `replied`, `meeting`, `proposal`, `won`, `lost` |
| `intent` | `high`, `medium`, `low`, `unknown` |
| `source` | `remotive`, `remoteok`, `arbeitnow`, `jobicy`, `hn_hiring` |
| `industry` | Company industry (case-insensitive partial match). |
| `budget` | `any` or numeric minimum, e.g. `50000`. Refers to project budget only. |
| `has_email` | `1` |
| `min_score` | `0`–`100` |
| `q` | Company/title search. |
| `limit` | `1`–`200` (default `50`). |
| `cursor` | Opaque cursor from `X-Next-Cursor`. |

Example:

```bash
curl -X POST https://YOUR-WORKER.workers.dev/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"token":"YOUR_ADMIN_TOKEN"}'

curl 'https://YOUR-WORKER.workers.dev/api/leads?intent=high&has_email=1&limit=20' \
  -H 'Authorization: Bearer SESSION_TOKEN'
```

## Scoring model

Weights total 100:

| Dimension | Weight |
| --- | ---: |
| Buying intent | 30 |
| Service relevance | 20 |
| Project budget indicators | 15 |
| Urgency | 10 |
| Company fit | 10 |
| Contact availability | 5 |
| Signal freshness | 10 |

- Labels: `hot` ≥ 75, `warm` ≥ 45, otherwise `cold`.
- Confidence and verification status reduce awarded points; missing information never awards points.
- High and low intent signals together cap effective intent at `medium` and record a conflict.
- Salary/compensation is stored separately and excluded from budget scoring.
- AI may suggest intent, but evidence snippets must appear in the source text and AI cannot make a direct high-intent claim without deterministic support.

## Security model

- Token login issues an HMAC-signed, expiring session; legacy admin tokens are deprecated.
- CORS allows same-origin requests and explicit `ALLOWED_ORIGINS`; all other origins are rejected.
- Rate limits protect login, collection, feedback and privacy endpoints.
- Supabase REST calls are tenant-scoped (`tenant_id=eq.<id>`); RLS restricts tables to `service_role`.
- External fetches are http(s)-only, block credentials, odd ports, localhost/private/metadata hosts, use manual redirects and respect an optional host allowlist.
- Queue messages are shape-validated; job/body mismatches are acknowledged without running handlers.
- Logs redact token/secret/password/authorization/api-key/email fields.

## Dashboard

The dashboard at `/` provides:

- Login/session handling.
- KPIs for stated project budget, opportunities, hot count, high-intent count and companies.
- Filters for stage, score label, intent, source, project budget, public email, industry and text search.
- Queue-health panel showing pending/retrying/dead jobs.
- Evidence-first detail drawer: intent warning, recommended action, conflicts, score explanation with reasons, evidence with source links, public contacts with verification status, and feedback actions.

## Project structure

```text
src/
  index.ts       Worker routes, auth, CORS, cron and queue handlers
  types.ts       Domain types
  config.ts      Env, defaults and JSON config parsing
  validation.ts  Input/queue validation, safe URL fetching, logging
  auth.ts        HMAC sessions and legacy token login
  rate-limit.ts  Memory/KV rate limiters
  normalize.ts   Company/domain normalization and dedupe matching
  intent.ts      Deterministic + validated-AI intent classification
  scoring.ts     Explainable scoring rubric
  enrich.ts      Emails, monetary signals, websites, contacts, page facts
  evidence.ts    Evidence items and opportunity view assembly
  ai.ts          Workers AI client, validation, usage logging, null client
  db.ts          Supabase REST helpers
  store.ts       REST store and tenant-safe query paths
  jobs.ts        Idempotent enqueue, claims, retries, DLQ
  pipeline.ts    Scoring, enrichment and collection orchestration
  sources.ts     Public source adapters
public/index.html  Dashboard
supabase/          SQL migrations
tests/             Node test suite
```

## Verification performed

- `npm test`: 68 tests passed, 0 failed.
- `npm run typecheck`: passed.
- Wrangler dry-run with Node 22: passed, both queue bindings present, no config warnings.
- `npm audit`: 0 vulnerabilities after dependency updates.

Tests cover scoring, intent, normalization, enrichment, evidence assembly, auth/session tampering, SSRF/input validation, queue retry/DLQ behavior, API auth/tenant isolation/filters/feedback, and an end-to-end scoring/enrichment flow with mocked storage and fetch.

## Engineering report

### A. Original architecture
A single Cloudflare Worker exposed REST endpoints and a static dashboard. It fetched public job boards, wrote leads to Supabase, queued scoring messages, and used `schema.sql`/`migration2.sql` plus a stats RPC.

### B. Problems found
Shared static admin token, wildcard CORS, no tenant isolation, salary treated as budget, no company/contact/evidence model, non-explainable score, no retry/DLQ state, no tests/build script, weak queue validation.

### C. Files modified/added
All files under `src/`, `public/index.html`, `package.json`, `tsconfig.json`, `wrangler.toml`, `.dev.vars.example`, `.gitignore`, `supabase/migration3.sql`, and `tests/*.test.ts`. Original SQL files remain intact.

### D. Functionality implemented
Company dedupe, intent classification, explainable scoring, evidence view, contact statuses, feedback, privacy requests, queue jobs, enrichment jobs, company APIs, secured login and dashboard workflows.

### E. Schema changes
`migration3.sql` adds tenants/users/sources/companies/signals/scores/facts/contacts/merges/jobs/logs/activities/feedback/campaigns/suppression/privacy/AI usage tables and RPCs. Existing leads gain nullable new columns.

### F. Security
HMAC sessions, deprecated legacy token, origin allowlist, rate limits, tenant-scoped queries, service_role-only grants, SSRF guard, validated queue messages and redacted logs.

### G. Performance
Queue batching, bounded response sizes, bounded query limits, cursor pagination, KV-backed optional rate limiting, AI cache hook and deterministic fallback when AI is disabled.

### H. Tests and results
68 automated tests pass; typecheck passes; Node 22 Wrangler dry-run passes. See “Verification performed”.

### I. Incomplete items
Live Supabase migration was not applied (no credentials available). Real Workers AI and external enrichment fetches were not exercised against live services. There is no email sending, no OAuth/SSO provider, and no automated browser test.

### J. Environment/services required
Cloudflare account with two queues, Supabase project with service_role key, `SESSION_SECRET`, optional Workers AI binding/KV namespaces. All optional AI/enrichment features are off by default.

### K. Deployment/migration
Apply `schema.sql` → `migration2.sql` → `migration3.sql` → `migration4.sql`; create queues and KV namespaces; set secrets; run `npm run typecheck && npm test && npm run build && npm run deploy` with Node 22+.

### L. Limitations/debt
Workers cannot fully prevent DNS rebinding after validation. Contact verification remains `publicly_listed` unless later verified by a trusted source. AI suggestions are intentionally conservative. The dashboard is tenant-aware through the authenticated principal but has no team-management UI.

### M. Next phase
Add verified outreach channels and suppression handling, UI for company merge review, scheduled retention enforcement with real metrics, browser E2E tests, and optional Workers AI drafts grounded in stored evidence.
