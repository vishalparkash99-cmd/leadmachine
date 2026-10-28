# LeadMachine

LeadMachine collects publicly available job postings from tech companies ("who is hiring" signals) for AI, blockchain, and fintech roles. It scores them as hot/warm/cold, enriches with contact/budget hints, and provides a web dashboard to track leads through your pipeline.

**Stack:** Cloudflare Workers + Queues, Supabase Postgres, vanilla JS dashboard. Designed to run within free tier limits.

## Features

- **Auto-collection**: Pulls from multiple public sources (Remotive, RemoteOK, Arbeitnow, Jobicy, HackerNews "Who's Hiring")
- **Smart scoring**: Scores based on keywords, recency, presence of email/budget signals
- **Enrichment**: Extracts emails and budget information from job descriptions
- **Queue-based processing**: Uses Cloudflare Queues to process leads asynchronously
- **Web dashboard**: Clean UI to view, filter, and update leads with status tracking
- **Pipeline management**: Track leads through statuses (new → contacted → replied → meeting → proposal → won/lost)
- **Stats & insights**: View counts by label, source, status, and recent activity
- **Cron job**: Daily collection at 03:00 UTC (keeps Supabase from pausing on free tier)

## Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [Cloudflare account](https://dash.cloudflare.com/sign-up) (free)
- [Supabase account](https://supabase.com/) (free)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (installed via npm)

## Setup

### 1) Set up Supabase database

1. Create a new project at [supabase.com](https://supabase.com/)
2. Go to **SQL Editor** → **New query**
3. Copy and paste the contents of [`supabase/schema.sql`](supabase/schema.sql) and run it
4. Create another query, paste the contents of [`supabase/migration2.sql`](supabase/migration2.sql) and run it (adds email/budget fields and stats function)
5. Go to **Project Settings** → **API** and copy:
   - **Project URL** (e.g., `https://xxxxx.supabase.co`)
   - **service_role** key (keep this secret!)

> Note: Row Level Security is enabled on the `leads` table. Only requests using the service role key can access it (which our Worker does).

### 2) Install dependencies

```bash
npm install
```

### 3) Authenticate with Cloudflare

```bash
npx wrangler login
```

### 4) Create the queue

```bash
npx wrangler queues create lead-queue
```

### 5) Configure secrets

Add the following secrets to your Worker (you'll be prompted to paste each value):

```bash
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_KEY
npx wrangler secret put ADMIN_TOKEN
```

- `ADMIN_TOKEN`: Create a long, random string (e.g., use `openssl rand -hex 32`). This protects your API and dashboard.
- `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`: From step 1.

### 6) Deploy

```bash
npx wrangler deploy
```

After deployment, Wrangler will print your Worker URL (e.g., `https://leadmachine.<your-subdomain>.workers.dev`). Visit this URL to access the dashboard.

## Local Development

1. Copy the example environment file:
```bash
cp .dev.vars.example .dev.vars
```

2. Fill in `.dev.vars` with your Supabase credentials and admin token:
```env
SUPABASE_URL=https://YOUR-PROJECT.supabase.co
SUPABASE_SERVICE_KEY=your-service-role-key
ADMIN_TOKEN=your-admin-token
```

3. Start the dev server:
```bash
npm run dev
```

The dev server will run at `http://localhost:8787`. It also simulates scheduled events with `--test-scheduled`.

## Usage

### Web Dashboard

Visit your Worker URL and sign in with your `ADMIN_TOKEN`. From the dashboard you can:
- View KPIs and lead distribution
- Filter by status, label (hot/warm/cold), source, budget, or email presence
- Search by company or role
- Click any lead to update status, add notes, or set follow-up dates
- Trigger "Collect new leads" to fetch immediately
- Trigger "Re-scan leads" to re-enrich and re-score all saved leads

### API Endpoints

All API endpoints under `/api/*` (except `/api/health`) require authentication via `Authorization: Bearer <ADMIN_TOKEN>` header.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/health` | No | Health check - returns `{"ok": true}` |
| POST | `/api/collect` | Yes | Manually trigger lead collection from all sources |
| POST | `/api/reprocess` | Yes | Queue all existing leads (up to 1000 most recent) for re-scoring/enrichment |
| GET | `/api/stats` | Yes | Get aggregate statistics (counts by label/status/source, recent activity, budget totals) |
| GET | `/api/leads` | Yes | List leads with filtering and sorting |
| PATCH | `/api/leads/:id` | Yes | Update a lead's status, notes, or next follow-up date |

### Query Parameters for `/api/leads`

| Parameter | Values | Description |
| --- | --- | --- |
| `label` | `hot`, `warm`, `cold`, `unscored` | Filter by score label |
| `status` | `new`, `contacted`, `replied`, `meeting`, `proposal`, `won`, `lost` | Filter by pipeline status |
| `source` | `remotive`, `remoteok`, `arbeitnow`, `jobicy`, `hn_hiring` | Filter by source |
| `budget` | `any` or numeric (e.g., `50000`) | `any` for leads with budget mentioned; numeric for budget >= value |
| `has_email` | `1` | Filter leads that have an email extracted |
| `limit` | 1-200 (default 50) | Number of results (sorted by score desc, then created_at desc) |

### Example API calls

```bash
# Health check
curl https://YOUR-WORKER-URL.workers.dev/api/health

# Trigger collection
curl -X POST https://YOUR-WORKER-URL.workers.dev/api/collect \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN"

# Get hot leads
curl "https://YOUR-WORKER-URL.workers.dev/api/leads?label=hot&limit=20" \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN"

# Get leads with budget >= $100k
curl "https://YOUR-WORKER-URL.workers.dev/api/leads?budget=100000" \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN"

# Update a lead
curl -X PATCH https://YOUR-WORKER-URL.workers.dev/api/leads/LEAD_ID \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"contacted","notes":"Emailed CTO","next_follow_up":"2026-10-30"}'
```

## How it works

1. **Collection** (`/api/collect` or daily cron): Fetches job postings from configured sources, deduplicates by `(source, external_id)`, inserts new leads to Supabase, and queues them for processing
2. **Queue processing**: Each queued lead is fetched, HTML entities decoded, emails and budgets extracted, scored based on keywords/recency/contact signals, then updated in the database
3. **Dashboard**: Served as static assets from `/public`, with API calls to `/api/*` handled by the Worker

## Free Tier Considerations

- **Queues**: Batch size limited to 10 messages, staying under Cloudflare's free subrequest limits
- **Database**: Leads saved directly to Supabase; queue only handles scoring/enrichment
- **Cron job**: Daily scheduled trigger keeps the Supabase free project from auto-pausing after inactivity
- **Ethical scraping**: Only collects publicly available job posting data; no authenticated scraping of LinkedIn or other gated sites

## Project Structure

```
leadmachine/
├── src/
│   ├── index.ts      # Worker entry point (routes, queue consumer, cron)
│   ├── sources.ts    # Data source implementations
│   ├── scoring.ts    # Lead scoring logic
│   └── enrich.ts     # Email/budget extraction and HTML decoding
├── public/
│   └── index.html    # Web dashboard
├── supabase/
│   ├── schema.sql    # Base schema
│   ├── migration2.sql # Additional fields and stats function
│   └── lead_stats.sql # Stats function (alternative)
├── wrangler.toml     # Cloudflare Worker config
├── package.json
└── .dev.vars.example
```

## Troubleshooting

**"unauthorized" errors**: Ensure you're passing the correct `ADMIN_TOKEN` in the Authorization header.

**Queue not processing**: Check that the queue `lead-queue` was created and bindings in `wrangler.toml` match. Run `npx wrangler queues list` to verify.

**Leads not appearing**: Check source availability - some job boards may rate-limit or change their APIs. Look at the response from `/api/collect` which includes any errors.

**Supabase connection issues**: Verify your `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` are correct. The service_role key (not anon key) is required.

**Local dev issues**: Make sure `.dev.vars` is configured correctly and you're running `npm run dev`.

## Roadmap

- **Week 2**: Gemini free API for AI-powered scoring + email/LinkedIn drafts (public info only, with 429 retry)
- **Week 3**: Proposal generator + enhanced dashboard with Supabase auth
- **Week 4**: Follow-up reminders, weekly reports, team testing
