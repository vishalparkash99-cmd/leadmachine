import { authenticate, loginWithToken, sha256Hex } from "./auth";
import { getAiClient, type AiClient } from "./ai";
import { loadConfig, type AppConfig, type Env } from "./config";
import { buildOpportunityView } from "./evidence";
import { enqueueJob, processQueueBatch, rescheduleDueJobs, type JobHandler, type QueueBatch } from "./jobs";
import type { JobKind } from "./types";
import { getRateLimiter, clientKey, type RateLimiter } from "./rate-limit";
import { enrichCompanyJob, runCollection, scoreLeadJob } from "./pipeline";
import { RestStore, type LeadFilters, type Store } from "./store";
import type { FeedbackType, Principal } from "./types";
import {
  AppError, AuthError, boundedInt, boundedString, enumValue, ForbiddenError, isoDate, log,
  readJson, requireUuid, safeErrorMessage, ValidationError,
} from "./validation";

export interface WorkerDeps {
  store?: Store;
  config?: AppConfig;
  limiter?: RateLimiter;
  ai?: AiClient;
  nowMs?: number;
}

interface ResolvedDeps {
  env: Env;
  store: Store;
  config: AppConfig;
  limiter: RateLimiter;
  ai: AiClient;
  nowMs: number;
}

const resolveDeps = (env: Env, overrides: WorkerDeps): ResolvedDeps => ({
  env,
  store: overrides.store ?? new RestStore(env),
  config: overrides.config ?? loadConfig(env),
  limiter: overrides.limiter ?? getRateLimiter(env),
  ai: overrides.ai ?? getAiClient(env),
  nowMs: overrides.nowMs ?? Date.now(),
});

const cors = (req: Request, config: AppConfig): Record<string, string> => {
  const origin = req.headers.get("origin");
  if (!origin) return { Vary: "Origin" };
  const requestOrigin = new URL(req.url).origin;
  if (origin === requestOrigin || config.corsOrigins.includes(origin)) {
    return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS", Vary: "Origin" };
  }
  return { "Access-Control-Allow-Origin": "null", Vary: "Origin" };
};

const reply = (req: Request, config: AppConfig, data: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...cors(req, config),
      ...extra,
    },
  });

const rateLimit = async (deps: ResolvedDeps, req: Request, name: string, limit: number, windowMs: number) => {
  const result = await deps.limiter.check(`${name}:${clientKey(req)}`, limit, windowMs, deps.nowMs);
  if (!result.allowed) throw new AppError("rate limit exceeded", 429, "rate_limited", { retryAfter: result.retryAfter });
};

const allowedOrigin = (req: Request, config: AppConfig): boolean => {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(req.url).origin || config.corsOrigins.includes(origin);
};

async function authenticatePrincipal(req: Request, env: Env, deps: ResolvedDeps): Promise<Principal> {
  if (!allowedOrigin(req, deps.config)) throw new ForbiddenError("origin not allowed");
  const principal = await authenticate(req, env, deps.config, deps.nowMs);
  if (!principal.legacy) {
    const isBootstrap = principal.userId === deps.config.bootstrapUserId && principal.tenantId === deps.config.bootstrapTenantId;
    if (!isBootstrap) {
      const user = await deps.store.findUserById(principal.tenantId, principal.userId);
      if (!user || user.disabled) throw new AuthError("account disabled");
    }
  }
  return principal;
}

const requireAdmin = (principal: Principal): void => {
  if (principal.role !== "admin") throw new ForbiddenError("admin role required");
};

export async function handleRequest(req: Request, env: Env, overrides: WorkerDeps = {}): Promise<Response> {
  const deps = resolveDeps(env, overrides);
  const requestId = crypto.randomUUID();
  const headers = { "X-Request-Id": requestId };
  try {
    const url = new URL(req.url);
    if (!allowedOrigin(req, deps.config)) return reply(req, deps.config, { error: "origin not allowed" }, 403, headers);

    if (req.method === "OPTIONS") return reply(req, deps.config, {}, 204, headers);
    if (url.pathname === "/api/health" && req.method === "GET") {
      return reply(req, deps.config, { ok: true, version: "0.2.0" }, 200, headers);
    }

    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      await rateLimit(deps, req, "login", 10, 15 * 60_000);
      const body = await readJson(req, deps.config.maxBodyBytes);
      const token = boundedString(body.token, "token", 512, true)!;
      const session = await loginWithToken(env, deps.config, token, deps.store, deps.nowMs);
      if (!session) throw new AuthError("invalid credentials");
      log("info", "login_success", { userId: session.principal.userId, tenant: session.principal.tenantId });
      return reply(req, deps.config, { token: session.token, principal: session.principal }, 200, headers);
    }

    const principal = await authenticatePrincipal(req, env, deps);
    const legacyHeader: Record<string, string> = principal.legacy ? { "X-Deprecated-Auth": "use /api/auth/login" } : {};

    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      return reply(req, deps.config, { principal }, 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/collect" && req.method === "POST") {
      requireAdmin(principal);
      await rateLimit(deps, req, "collect", 10, 60 * 60_000);
      const result = await runCollection(deps, principal.tenantId);
      await deps.store.insertActivity(principal.tenantId, { lead_id: "00000000-0000-0000-0000-000000000000", company_id: null, user_id: principal.userId, type: "collect", payload: result as unknown as Record<string, unknown> });
      return reply(req, deps.config, result, 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/reprocess" && req.method === "POST") {
      requireAdmin(principal);
      await rateLimit(deps, req, "collect", 10, 60 * 60_000);
      const page = await deps.store.listLeads(principal.tenantId, { limit: 1000 });
      for (const lead of page.rows) {
        await enqueueJob(env, deps.store, deps.config, {
          tenantId: principal.tenantId,
          kind: "score_lead",
          subjectId: lead.id,
          idempotencyKey: `reprocess:${lead.id}:${deps.nowMs}`,
        }, deps.nowMs);
      }
      return reply(req, deps.config, { queued: page.rows.length }, 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/stats" && req.method === "GET") {
      return reply(req, deps.config, await deps.store.getStats(principal.tenantId), 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/metrics" && req.method === "GET") {
      return reply(req, deps.config, await deps.store.getMetrics(principal.tenantId), 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/jobs" && req.method === "GET") {
      const limit = boundedInt(url.searchParams.get("limit"), "limit", 1, 200, 50);
      return reply(req, deps.config, await deps.store.listJobs(principal.tenantId, limit), 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/leads" && req.method === "GET") {
      const source = boundedString(url.searchParams.get("source"), "source", 60);
      if (source && !/^[a-z_]+$/.test(source)) throw new ValidationError("source is invalid");
      const filters: LeadFilters = {
        limit: boundedInt(url.searchParams.get("limit"), "limit", 1, 200, 50),
        label: enumValue(url.searchParams.get("label"), "label", ["unscored", "hot", "warm", "cold"] as const),
        status: enumValue(url.searchParams.get("status"), "status", ["new", "contacted", "replied", "meeting", "proposal", "won", "lost"] as const),
        intent: enumValue(url.searchParams.get("intent"), "intent", ["high", "medium", "low", "unknown"] as const),
        industry: boundedString(url.searchParams.get("industry"), "industry", 60),
        source,
        budget: boundedString(url.searchParams.get("budget"), "budget", 30),
        hasEmail: url.searchParams.get("has_email") === "1",
        minScore: boundedInt(url.searchParams.get("min_score"), "min_score", 0, 100, null),
        search: boundedString(url.searchParams.get("q"), "q", 100),
        cursor: boundedString(url.searchParams.get("cursor"), "cursor", 500),
      };
      if (filters.budget && filters.budget !== "any" && !/^\d+$/.test(filters.budget)) throw new ValidationError("budget is invalid");
      const page = await deps.store.listLeads(principal.tenantId, filters);
      return reply(req, deps.config, page.rows, 200, {
        ...headers,
        ...legacyHeader,
        "X-Next-Cursor": page.nextCursor ?? "",
      });
    }

    if (url.pathname === "/api/companies" && req.method === "GET") {
      const domain = boundedString(url.searchParams.get("domain"), "domain", 200);
      const companies = await deps.store.findCompanies(principal.tenantId, { domain });
      return reply(req, deps.config, companies.slice(0, 200), 200, { ...headers, ...legacyHeader });
    }

    const leadDetail = /^\/api\/leads\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (leadDetail && req.method === "GET") {
      const leadId = requireUuid(leadDetail[1], "id");
      const context = await deps.store.getLeadContext(principal.tenantId, leadId);
      if (!context) throw new AppError("lead not found", 404, "not_found");
      const score = context.scores[0];
      const view = buildOpportunityView({
        lead: context.lead,
        company: context.company,
        signals: context.signals,
        facts: context.facts,
        contacts: context.contacts,
        score: score ? {
          score: score.score,
          label: score.label,
          breakdown: score.breakdown,
          conflicts: score.conflicts,
          confidence: score.confidence,
        } : null,
        nowMs: deps.nowMs,
      });
      return reply(req, deps.config, view, 200, { ...headers, ...legacyHeader });
    }

    if (leadDetail && req.method === "PATCH") {
      const leadId = requireUuid(leadDetail[1], "id");
      const body = await readJson(req, deps.config.maxBodyBytes);
      const patch: Record<string, unknown> = {};
      const status = enumValue(body.status, "status", ["new", "contacted", "replied", "meeting", "proposal", "won", "lost"] as const);
      if (status) patch.status = status;
      const notes = boundedString(body.notes, "notes", 5000);
      if (notes !== null) patch.notes = notes;
      const followUp = isoDate(body.next_follow_up, "next_follow_up");
      if (followUp) patch.next_follow_up = followUp;
      if (!Object.keys(patch).length) throw new ValidationError("nothing to update");
      const lead = await deps.store.patchLead(principal.tenantId, leadId, patch);
      if (!lead) throw new AppError("lead not found", 404, "not_found");
      await deps.store.insertActivity(principal.tenantId, { lead_id: leadId, company_id: lead.company_id, user_id: principal.userId, type: "lead_updated", payload: patch });
      return reply(req, deps.config, lead, 200, { ...headers, ...legacyHeader });
    }

    const feedbackRoute = /^\/api\/leads\/([0-9a-f-]{36})\/feedback$/i.exec(url.pathname);
    if (feedbackRoute && req.method === "POST") {
      await rateLimit(deps, req, "feedback", 60, 60 * 60_000);
      const leadId = requireUuid(feedbackRoute[1], "id");
      const body = await readJson(req, deps.config.maxBodyBytes);
      const feedbackType = enumValue(body.feedback_type, "feedback_type", [
        "relevant", "irrelevant", "contacted", "responded", "meeting", "converted", "not_interested", "incorrect_information",
      ] as const, true) as FeedbackType;
      const note = boundedString(body.note, "note", 2000);
      const lead = await deps.store.getLead(principal.tenantId, leadId);
      if (!lead) throw new AppError("lead not found", 404, "not_found");
      await deps.store.insertFeedback(principal.tenantId, {
        tenant_id: principal.tenantId,
        lead_id: leadId,
        company_id: lead.company_id,
        user_id: principal.userId,
        feedback_type: feedbackType,
        note,
      });
      await deps.store.insertActivity(principal.tenantId, { lead_id: leadId, company_id: lead.company_id, user_id: principal.userId, type: "feedback", payload: { feedback_type: feedbackType } });
      if (feedbackType === "incorrect_information" || feedbackType === "irrelevant") {
        await enqueueJob(env, deps.store, deps.config, {
          tenantId: principal.tenantId,
          kind: "score_lead",
          subjectId: leadId,
          idempotencyKey: `feedback-rescore:${leadId}:${deps.nowMs}`,
        }, deps.nowMs);
      }
      return reply(req, deps.config, { recorded: true }, 201, { ...headers, ...legacyHeader });
    }

    const companyDetail = /^\/api\/companies\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (companyDetail && req.method === "GET") {
      const context = await deps.store.getCompanyContext(principal.tenantId, requireUuid(companyDetail[1], "id"));
      if (!context) throw new AppError("company not found", 404, "not_found");
      return reply(req, deps.config, context, 200, { ...headers, ...legacyHeader });
    }

    const companyEnrich = /^\/api\/companies\/([0-9a-f-]{36})\/enrich$/i.exec(url.pathname);
    if (companyEnrich && req.method === "POST") {
      requireAdmin(principal);
      await rateLimit(deps, req, "collect", 10, 60 * 60_000);
      const companyId = requireUuid(companyEnrich[1], "id");
      const company = await deps.store.getCompany(principal.tenantId, companyId);
      if (!company) throw new AppError("company not found", 404, "not_found");
      const result = await enqueueJob(env, deps.store, deps.config, {
        tenantId: principal.tenantId,
        kind: "enrich_company",
        subjectId: companyId,
        idempotencyKey: `enrich:${companyId}:${deps.nowMs}`,
      }, deps.nowMs);
      return reply(req, deps.config, { queued: true, job_id: result.jobId }, 202, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/users" && req.method === "GET") {
      requireAdmin(principal);
      return reply(req, deps.config, await deps.store.listUsers(principal.tenantId), 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/users" && req.method === "POST") {
      requireAdmin(principal);
      const body = await readJson(req, deps.config.maxBodyBytes);
      const email = boundedString(body.email, "email", 200, true)!;
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) throw new ValidationError("email is invalid");
      const displayName = boundedString(body.display_name, "display_name", 120);
      const role = enumValue(body.role, "role", ["admin", "member"] as const, true)!;
      const token = boundedString(body.token, "token", 512, true)!;
      const created = await deps.store.createUser(principal.tenantId, { email, displayName, tokenHash: await sha256Hex(token), role });
      return reply(req, deps.config, { id: created.id, token_configured: true }, 201, { ...headers, ...legacyHeader });
    }

    const disableUserRoute = /^\/api\/users\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (disableUserRoute && req.method === "DELETE") {
      requireAdmin(principal);
      const disabled = await deps.store.disableUser(principal.tenantId, requireUuid(disableUserRoute[1], "id"));
      if (!disabled) throw new AppError("user not found", 404, "not_found");
      return reply(req, deps.config, { disabled: true }, 200, { ...headers, ...legacyHeader });
    }

    if (url.pathname === "/api/privacy/requests" && req.method === "POST") {
      await rateLimit(deps, req, "feedback", 30, 60 * 60_000);
      const body = await readJson(req, deps.config.maxBodyBytes);
      const email = boundedString(body.email, "email", 200);
      const domain = boundedString(body.domain, "domain", 200);
      const reason = boundedString(body.reason, "reason", 2000, true)!;
      if (!email && !domain) throw new ValidationError("email or domain is required");
      if (email && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) throw new ValidationError("email is invalid");
      const result = await deps.store.insertPrivacyRequest(principal.tenantId, { email, domain, reason, user_id: principal.userId });
      return reply(req, deps.config, { recorded: true, ...result }, 201, { ...headers, ...legacyHeader });
    }

    return reply(req, deps.config, { error: "not found" }, 404, headers);
  } catch (error) {
    const info = safeErrorMessage(error);
    log("error", "request_failed", {
      status: info.status,
      code: info.code,
      path: new URL(req.url).pathname,
      method: req.method,
      requestId,
    });
    return reply(req, deps.config, { error: info.message, code: info.code }, info.status, headers);
  }
}

const queueHandlers: Record<JobKind, JobHandler> = {
  score_lead: (job, ctx) => scoreLeadJob(job, { ...ctx, ai: getAiClient(ctx.env) }),
  enrich_company: (job, ctx) => enrichCompanyJob(job, { ...ctx, ai: getAiClient(ctx.env) }),
  collect: async (job, ctx) => {
    const result = await runCollection({ env: ctx.env, store: ctx.store, config: ctx.config, ai: getAiClient(ctx.env) }, job.tenant_id);
    log("info", "scheduled_collection_complete", result);
  },
};

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handleRequest(req, env);
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const config = loadConfig(env);
    const store = new RestStore(env);
    ctx.waitUntil((async () => {
      const tenants = await store.listTenants();
      for (const tenant of tenants) {
        await runCollection({ env, store, config, ai: getAiClient(env) }, tenant.id)
          .then((result) => log("info", "scheduled_collection", { tenant: tenant.id, ...result }))
          .catch((error) => log("error", "scheduled_collection_failed", { tenant: tenant.id, reason: error instanceof Error ? error.name : "unknown" }));
        const due = await store.listDueJobs(tenant.id, 200);
        for (const job of rescheduleDueJobs(due, Date.now())) {
          try {
            await env.LEAD_QUEUE.send({ jobId: job.id, kind: job.kind, tenantId: job.tenant_id, subjectId: job.subject_id, attempt: job.attempts });
            await store.updateJob(job.tenant_id, job.id, { status: "pending", publish_status: "queue_sent", published_at: new Date().toISOString(), publish_error: null });
          } catch (error) {
            await store.updateJob(job.tenant_id, job.id, { status: "queue_failed", publish_status: "queue_failed", publish_error: error instanceof Error ? error.message.slice(0, 300) : "queue_send_failed" });
          }
        }
      }
    })());
  },
  async queue(batch: QueueBatch, env: Env): Promise<void> {
    const config = loadConfig(env);
    const store = new RestStore(env);
    await processQueueBatch(batch, env, store, config, queueHandlers);
  },
};
