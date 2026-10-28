import { collectAll } from "./sources";
import { scoreLead } from "./scoring";
import { decode, findEmail, findBudget } from "./enrich";

export interface Env {
  LEAD_QUEUE: Queue<{ id: string }>;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  ADMIN_TOKEN: string;
}

const sb = (env: Env, path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    },
  });

const LABELS = ["unscored", "hot", "warm", "cold"];
const STATUSES = ["new", "contacted", "replied", "meeting", "proposal", "won", "lost"];

// Collect -> save new leads -> queue them for scoring
async function runCollect(env: Env) {
  const { leads, errors } = await collectAll();
  let inserted = 0;
  if (leads.length) {
    // One batched insert; duplicates are ignored, only NEW rows come back.
    const res = await sb(env, "leads?on_conflict=source,external_id&select=id", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(leads),
    });
    if (!res.ok) {
      errors.push(`db insert failed: ${res.status} ${await res.text()}`);
    } else {
      const rows = (await res.json()) as { id: string }[];
      inserted = rows.length;
      for (let i = 0; i < rows.length; i += 100) {
        await env.LEAD_QUEUE.sendBatch(
          rows.slice(i, i + 100).map((r) => ({ body: { id: r.id } }))
        );
      }
    }
  }
  return { fetched: leads.length, new_leads: inserted, errors };
}

export default {
  async fetch(req, env): Promise<Response> {
    if (req.method === "OPTIONS") return json({});
    const url = new URL(req.url);
    if (url.pathname === "/api/health") return json({ ok: true });

    if (req.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`)
      return json({ error: "unauthorized" }, 401);

    if (url.pathname === "/api/collect" && req.method === "POST")
      return json(await runCollect(env));

    if (url.pathname === "/api/reprocess" && req.method === "POST") {
      const r = await sb(env, "leads?select=id&order=created_at.desc&limit=1000");
      const rows = (await r.json()) as { id: string }[];
      for (let i = 0; i < rows.length; i += 100)
        await env.LEAD_QUEUE.sendBatch(rows.slice(i, i + 100).map((x) => ({ body: { id: x.id } })));
      return json({ queued: rows.length });
    }

    if (url.pathname === "/api/stats" && req.method === "GET") {
      const r = await sb(env, "rpc/lead_stats", { method: "POST", body: "{}" });
      return json(await r.json(), r.status);
    }

    if (url.pathname === "/api/leads" && req.method === "GET") {
      const label = url.searchParams.get("label");
      const status = url.searchParams.get("status");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 200);
      let q = `leads?select=*&order=score.desc,created_at.desc&limit=${limit}`;
      const g = (k: string) => url.searchParams.get(k);
      const source = g("source"), budget = g("budget");
      if (source && /^[a-z_]+$/.test(source)) q += `&source=eq.${source}`;
      if (g("has_email") === "1") q += "&email=not.is.null";
      if (budget === "any") q += "&budget_usd=not.is.null";
      else if (budget && /^\d+$/.test(budget)) q += `&budget_usd=gte.${budget}`;
      if (label && LABELS.includes(label)) q += `&label=eq.${label}`;
      if (status && STATUSES.includes(status)) q += `&status=eq.${status}`;
      const r = await sb(env, q);
      return json(await r.json(), r.status);
    }

    const m = url.pathname.match(/^\/api\/leads\/([0-9a-f-]{36})$/);
    if (m && req.method === "PATCH") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (typeof body.status === "string" && STATUSES.includes(body.status)) patch.status = body.status;
      if (typeof body.notes === "string") patch.notes = body.notes.slice(0, 5000);
      if (typeof body.next_follow_up === "string") patch.next_follow_up = body.next_follow_up;
      if (!Object.keys(patch).length) return json({ error: "nothing to update" }, 400);
      const r = await sb(env, `leads?id=eq.${m[1]}`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(patch),
      });
      return json(await r.json(), r.status);
    }

    return json({ error: "not found" }, 404);
  },

  // Daily cron (also keeps the free Supabase project from pausing)
  async scheduled(_event, env, ctx): Promise<void> {
    ctx.waitUntil(runCollect(env).then((r) => console.log(JSON.stringify(r))));
  },

  // Queue consumer: clean text, find email + budget, score
  async queue(batch, env): Promise<void> {
    const ids = batch.messages.map((m) => m.body.id);
    const res = await sb(env, `leads?id=in.(${ids.join(",")})&select=id,company,title,description,posted_at`);
    if (!res.ok) return batch.retryAll();
    const rows = (await res.json()) as { id: string; company: string; title: string; description: string; posted_at: string | null }[];
    for (const msg of batch.messages) {
      const row = rows.find((r) => r.id === msg.body.id);
      if (!row) { msg.ack(); continue; }
      const company = decode(row.company), title = decode(row.title), description = decode(row.description);
      const email = findEmail(description), bd = findBudget(description);
      const { score, label } = scoreLead(title, description, row.posted_at, !!email, !!bd);
      const p = await sb(env, `leads?id=eq.${row.id}`, {
        method: "PATCH",
        body: JSON.stringify({ company, title, description, email, budget_text: bd?.text ?? null, budget_usd: bd ? Math.round(bd.usd) : null, score, label }),
      });
      p.ok ? msg.ack() : msg.retry();
    }
  },
} satisfies ExportedHandler<Env, { id: string }>;
