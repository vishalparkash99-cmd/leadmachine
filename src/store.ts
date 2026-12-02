import type { Env } from "./config";
import { dbEmpty, dbJson, dbRequest, dbRpc, enc, tenantFilter, withParams } from "./db";
import type { Company, CompanyFact, Contact, Feedback, Job, Lead, LeadSignal, ScoreRecord, RawLead } from "./types";
import { matchCompany } from "./normalize";

export interface LeadFilters {
  label?: string | null;
  status?: string | null;
  source?: string | null;
  budget?: string | null;
  hasEmail?: boolean;
  intent?: string | null;
  minScore?: number | null;
  industry?: string | null;
  search?: string | null;
  cursor?: string | null;
  limit: number;
}

export interface LeadPage {
  rows: Lead[];
  nextCursor: string | null;
}

export interface AnalysisPayload {
  lead_id: string;
  company_id: string | null;
  company: Partial<Company> & { name: string; normalized_name: string };
  signal: Omit<LeadSignal, "id" | "created_at" | "tenant_id">;
  score: Omit<ScoreRecord, "id" | "created_at" | "tenant_id">;
  contacts: Array<Omit<Contact, "id" | "created_at">>;
  facts: Array<Omit<CompanyFact, "id">>;
  email: string | null;
  budget_text: string | null;
  budget_usd: number | null;
  intent_level: string;
  intent_category: string;
  confidence: string;
  score_breakdown: unknown;
  log: { kind: string; status: string; provider: string; attempts: number; error_code: string | null; run_id?: string };
}

export interface Store {
  findUserByTokenHash(hash: string): Promise<{ userId: string; tenantId: string; role: "admin" | "member" } | null>;
  findUserById(tenantId: string, userId: string): Promise<{ userId: string; tenantId: string; role: "admin" | "member"; disabled: boolean } | null>;
  listUsers(tenantId: string): Promise<Array<{ id: string; email: string | null; display_name: string | null; role: "admin" | "member"; disabled_at: string | null }>>;
  upsertUserToken(tenantId: string, userId: string, tokenHash: string, role?: "admin" | "member"): Promise<void>;
  createUser(tenantId: string, input: { email: string; displayName: string | null; tokenHash: string; role: "admin" | "member" }): Promise<{ id: string }>;
  disableUser(tenantId: string, userId: string): Promise<boolean>;
  insertRawLeads(tenantId: string, leads: RawLead[]): Promise<{ ids: string[]; error?: string }>;
  listLeads(tenantId: string, filters: LeadFilters): Promise<LeadPage>;
  getLead(tenantId: string, id: string): Promise<Lead | null>;
  patchLead(tenantId: string, id: string, patch: Record<string, unknown>): Promise<Lead | null>;
  getLeadContext(tenantId: string, leadId: string): Promise<{
    lead: Lead; signals: LeadSignal[]; facts: CompanyFact[]; contacts: Contact[]; scores: ScoreRecord[]; company: Company | null;
  } | null>;
  applyLeadAnalysis(tenantId: string, payload: AnalysisPayload): Promise<{ companyId: string | null }>;
  applyCompanyEnrichment(tenantId: string, payload: Record<string, unknown>): Promise<void>;
  findCompanies(tenantId: string, input: { domain?: string | null; normalizedName?: string | null }): Promise<Company[]>;
  getCompany(tenantId: string, id: string): Promise<Company | null>;
  getCompanyContext(tenantId: string, id: string): Promise<{
    company: Company; facts: CompanyFact[]; contacts: Contact[]; signals: LeadSignal[]; scores: ScoreRecord[]; leads: Lead[];
  } | null>;
  patchCompany(tenantId: string, id: string, patch: Record<string, unknown>): Promise<Company | null>;
  recordMerge(tenantId: string, sourceId: string, targetId: string, info: Record<string, unknown>): Promise<void>;
  upsertSource(tenantId: string, code: string, name: string, kind: string): Promise<void>;
  insertSignal(tenantId: string, signal: Omit<LeadSignal, "id" | "created_at" | "tenant_id">): Promise<void>;
  insertJob(tenantId: string, job: Omit<Job, "created_at" | "updated_at" | "completed_at">): Promise<{ job: Job; created: boolean }>;
  getJob(tenantId: string, id: string): Promise<Job | null>;
  claimJob(tenantId: string, id: string, nowIso: string, lockedUntil: string): Promise<Job | null>;
  updateJob(tenantId: string, id: string, patch: Partial<Job>): Promise<void>;
  listJobs(tenantId: string, limit: number): Promise<Job[]>;
  insertFeedback(tenantId: string, feedback: Feedback): Promise<void>;
  getLeadFeedback(tenantId: string, leadId: string): Promise<Feedback[]>;
  insertActivity(tenantId: string, activity: { lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }): Promise<void>;
  insertPrivacyRequest(tenantId: string, payload: { email: string | null; domain: string | null; reason: string; user_id: string }): Promise<{ requestId: string; processed: boolean }>;
  listDueJobs(tenantId: string, limit?: number): Promise<Job[]>;
  insertAiUsage(tenantId: string, payload: Record<string, unknown>): Promise<void>;
  getStats(tenantId: string): Promise<Record<string, unknown>>;
  getMetrics(tenantId: string): Promise<Record<string, unknown>>;
  listTenants(): Promise<Array<{ id: string }>>;
}

const first = <T>(rows: T[]): T | null => rows[0] ?? null;

const scoped = (
  tenantId: string,
  table: string,
  params: Array<[string, string | number | null | undefined]>
): string => {
  const path = withParams(table, params);
  return `${path}${path.includes("?") ? "&" : "?"}${tenantFilter(tenantId)}`;
};

export class RestStore implements Store {
  constructor(private readonly env: Env) {}

  async findUserByTokenHash(hash: string) {
    const rows = await dbJson<Array<{ id: string; tenant_id: string; role: "admin" | "member" }>>(
      this.env,
      withParams("users", [["token_hash", hash], ["disabled_at", "is.null"], ["select", "id,tenant_id,role"], ["limit", 1]]),
      "user lookup"
    );
    const user = first(rows);
    return user ? { userId: user.id, tenantId: user.tenant_id, role: user.role } : null;
  }

  async findUserById(tenantId: string, userId: string) {
    const rows = await dbJson<Array<{ id: string; tenant_id: string; role: "admin" | "member"; disabled_at: string | null }>>(
      this.env,
      scoped(tenantId, "users", [["id", `eq.${enc(userId)}`], ["select", "id,tenant_id,role,disabled_at"], ["limit", 1]]),
      "user lookup"
    );
    const user = first(rows);
    return user ? { userId: user.id, tenantId: user.tenant_id, role: user.role, disabled: !!user.disabled_at } : null;
  }

  async listUsers(tenantId: string) {
    return dbJson<Array<{ id: string; email: string | null; display_name: string | null; role: "admin" | "member"; disabled_at: string | null }>>(
      this.env,
      scoped(tenantId, "users", [["select", "id,email,display_name,role,disabled_at"], ["order", "created_at.asc"], ["limit", 500]]),
      "user list"
    );
  }

  async upsertUserToken(tenantId: string, userId: string, tokenHash: string, role: "admin" | "member" = "member") {
    await dbEmpty(this.env, scoped(tenantId, "users", [["id", `eq.${enc(userId)}`]]), "user token update", {
      method: "PATCH",
      body: JSON.stringify({ tenant_id: tenantId, token_hash: tokenHash, role, disabled_at: null }),
    });
  }

  async createUser(tenantId: string, input: { email: string; displayName: string | null; tokenHash: string; role: "admin" | "member" }) {
    const rows = await dbRequest(this.env, "users?select=id", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=representation",
      body: JSON.stringify({ tenant_id: tenantId, email: input.email, display_name: input.displayName, token_hash: input.tokenHash, role: input.role }),
    });
    if (!rows.ok) throw new Error(`user create status ${rows.status}`);
    const result = await rows.json() as Array<{ id: string }>;
    if (!result[0]) throw new Error("user create failed");
    return { id: result[0].id };
  }

  async disableUser(tenantId: string, userId: string) {
    const response = await dbRequest(this.env, `users?tenant_id=eq.${enc(tenantId)}&id=eq.${enc(userId)}&select=id`, {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({ disabled_at: new Date().toISOString(), token_hash: null }),
    });
    if (!response.ok) throw new Error(`user disable status ${response.status}`);
    const rows = await response.json() as Array<{ id: string }>;
    return rows.length > 0;
  }

  async insertRawLeads(tenantId: string, leads: RawLead[]) {
    const payload = leads.map((lead) => ({ ...lead, tenant_id: tenantId }));
    const response = await dbRequest(this.env, "leads?on_conflict=tenant_id,source,external_id&select=id", {
      method: "POST",
      prefer: "resolution=ignore-duplicates,return=representation",
      body: JSON.stringify(payload),
    });
    if (!response.ok) return { ids: [], error: `insert failed with status ${response.status}` };
    const rows = (await response.json()) as Array<{ id: string }>;
    return { ids: rows.map((row) => row.id) };
  }

  async listLeads(tenantId: string, filters: LeadFilters): Promise<LeadPage> {
    const params: Array<[string, string | number | null | undefined]> = [
      ["select", "*,companies(industry)"],
      ["order", "score.desc,created_at.desc,id.desc"],
      ["limit", Math.min(filters.limit + 1, 201)],
    ];
    const add = (key: string, value: string | number | null | undefined) => params.push([key, value]);
    add("label", filters.label);
    add("status", filters.status);
    add("source", filters.source);
    add("intent_level", filters.intent);
    add("score", filters.minScore != null ? `gte.${filters.minScore}` : null);
    add("email", filters.hasEmail ? "not.is.null" : null);
    if (filters.budget === "any") add("budget_usd", "not.is.null");
    else if (filters.budget && /^\d+$/.test(filters.budget)) add("budget_usd", `gte.${filters.budget}`);
    if (filters.search) {
      const term = filters.search.replace(/[^a-z0-9 ._-]/gi, "").slice(0, 100);
      if (term) add("or", `(company.ilike.%${term}%,title.ilike.%${term}%)`);
    }
    if (filters.industry) {
      const companies = await dbJson<Array<{ id: string }>>(
        this.env,
        `${withParams("companies", [["industry", `ilike.*${filters.industry.replace(/[^a-z0-9 ]/gi, "").slice(0, 60)}*`], ["select", "id"], ["limit", 500]])}&${tenantFilter(tenantId)}`,
        "company filter"
      );
      const ids = companies.map((company) => company.id);
      if (!ids.length) return { rows: [], nextCursor: null };
      add("company_id", `in.(${ids.join(",")})`);
    }
    if (filters.cursor) {
      let cursor: { score: number; created: string; id: string };
      try {
        cursor = JSON.parse(atob(filters.cursor)) as { score: number; created: string; id: string };
      } catch {
        cursor = { score: 0, created: "", id: "" };
      }
      if (cursor.id) {
        add("or", `(score.lt.${cursor.score},and(score.eq.${cursor.score},created_at.lt.${cursor.created}),and(score.eq.${cursor.score},created_at.eq.${cursor.created},id.lt.${cursor.id}))`);
      }
    }
    const path = withParams("leads", params);
    const prefixed = `${path}${path.includes("?") ? "&" : "?"}${tenantFilter(tenantId)}`;
    const rows = await dbJson<Array<Lead & { companies?: { industry: string | null } | null }>>(this.env, prefixed, "lead list");
    const mapped: Lead[] = rows.map((row) => ({ ...row, industry: row.companies?.industry ?? null }));
    const page = mapped.slice(0, filters.limit);
    const last = page.at(-1);
    const nextCursor = rows.length > filters.limit && last
      ? btoa(JSON.stringify({ score: last.score, created: last.created_at, id: last.id }))
      : null;
    return { rows: page, nextCursor };
  }

  async getLead(tenantId: string, id: string) {
    const rows = await dbJson<Lead[]>(this.env, scoped(tenantId, "leads", [["id", `eq.${enc(id)}`], ["select", "*"], ["limit", 1]]), "lead lookup");
    return first(rows);
  }

  async patchLead(tenantId: string, id: string, patch: Record<string, unknown>) {
    const rows = await dbJson<Lead[]>(this.env, scoped(tenantId, "leads", [["id", `eq.${enc(id)}`]]), "lead update", {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify(patch),
    });
    return first(rows);
  }

  async getLeadContext(tenantId: string, leadId: string) {
    const lead = await this.getLead(tenantId, leadId);
    if (!lead) return null;
    const [signals, scores, company] = await Promise.all([
      dbJson<LeadSignal[]>(this.env, scoped(tenantId, "lead_signals", [["lead_id", `eq.${enc(leadId)}`], ["order", "discovered_at.desc"], ["limit", 100]]), "signals"),
      dbJson<ScoreRecord[]>(this.env, scoped(tenantId, "lead_scores", [["lead_id", `eq.${enc(leadId)}`], ["order", "created_at.desc"], ["limit", 50]]), "scores"),
      lead.company_id ? this.getCompany(tenantId, lead.company_id) : Promise.resolve(null),
    ]);
    const companyId = company?.id ?? lead.company_id;
    const [facts, contacts] = companyId
      ? await Promise.all([
        dbJson<CompanyFact[]>(this.env, scoped(tenantId, "company_facts", [["company_id", `eq.${enc(companyId)}`], ["limit", 100]]), "facts"),
        dbJson<Contact[]>(this.env, scoped(tenantId, "contacts", [["company_id", `eq.${enc(companyId)}`], ["limit", 100]]), "contacts"),
      ])
      : [[], []] as [CompanyFact[], Contact[]];
    return { lead, signals, facts, contacts, scores, company };
  }

  async applyLeadAnalysis(tenantId: string, payload: AnalysisPayload) {
    const result = await dbRpc<{ company_id: string | null }[]>(this.env, "apply_lead_analysis", { p_tenant: tenantId, p_payload: payload }, "analysis write");
    return { companyId: first(result)?.company_id ?? null };
  }

  async applyCompanyEnrichment(tenantId: string, payload: Record<string, unknown>) {
    await dbRpc(this.env, "apply_company_enrichment", { p_tenant: tenantId, p_payload: payload }, "enrichment write");
  }

  async findCompanies(tenantId: string, input: { domain?: string | null; normalizedName?: string | null }) {
    const rows = await dbJson<Company[]>(this.env, scoped(tenantId, "companies", [
      ["select", "*"],
      ["merged_into", "is.null"],
      ["limit", 1000],
    ]), "company lookup");
    return rows.filter((company) => matchCompany({
      normalized_name: input.normalizedName ?? null,
      canonical_domain: input.domain ?? null,
    }, company).matched);
  }

  async getCompany(tenantId: string, id: string) {
    const rows = await dbJson<Company[]>(this.env, scoped(tenantId, "companies", [["id", `eq.${enc(id)}`], ["limit", 1]]), "company lookup");
    return first(rows);
  }

  async getCompanyContext(tenantId: string, id: string) {
    const company = await this.getCompany(tenantId, id);
    if (!company) return null;
    const [facts, contacts, signals, scores, leads] = await Promise.all([
      dbJson<CompanyFact[]>(this.env, scoped(tenantId, "company_facts", [["company_id", `eq.${enc(id)}`], ["limit", 200]]), "facts"),
      dbJson<Contact[]>(this.env, scoped(tenantId, "contacts", [["company_id", `eq.${enc(id)}`], ["limit", 200]]), "contacts"),
      dbJson<LeadSignal[]>(this.env, scoped(tenantId, "lead_signals", [["company_id", `eq.${enc(id)}`], ["limit", 200]]), "signals"),
      dbJson<ScoreRecord[]>(this.env, scoped(tenantId, "lead_scores", [["company_id", `eq.${enc(id)}`], ["limit", 200]]), "scores"),
      dbJson<Lead[]>(this.env, scoped(tenantId, "leads", [["company_id", `eq.${enc(id)}`], ["limit", 200]]), "company leads"),
    ]);
    return { company, facts, contacts, signals, scores, leads };
  }

  async patchCompany(tenantId: string, id: string, patch: Record<string, unknown>) {
    const rows = await dbJson<Company[]>(this.env, scoped(tenantId, "companies", [["id", `eq.${enc(id)}`]]), "company update", {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify(patch),
    });
    return first(rows);
  }

  async recordMerge(tenantId: string, sourceId: string, targetId: string, info: Record<string, unknown>) {
    await dbRpc(this.env, "merge_company", {
      p_tenant: tenantId,
      p_source: sourceId,
      p_target: targetId,
      p_method: typeof info.match_method === "string" ? info.match_method : "unknown",
      p_confidence: typeof info.confidence === "number" ? info.confidence : 0,
    }, "company merge");
  }

  async upsertSource(tenantId: string, code: string, name: string, kind: string) {
    await dbEmpty(this.env, "sources?on_conflict=tenant_id,code", "source upsert", {
      method: "POST",
      prefer: "resolution=ignore-duplicates",
      body: JSON.stringify({ tenant_id: tenantId, code, name, kind }),
    });
  }

  async insertSignal(tenantId: string, signal: Omit<LeadSignal, "id" | "created_at" | "tenant_id">) {
    await dbEmpty(this.env, "lead_signals?on_conflict=tenant_id,source_code,source_external_id", "signal upsert", {
      method: "POST",
      prefer: "resolution=ignore-duplicates",
      body: JSON.stringify({ ...signal, tenant_id: tenantId }),
    });
  }

  async insertJob(tenantId: string, job: Omit<Job, "created_at" | "updated_at" | "completed_at">) {
    const response = await dbRequest(this.env, "jobs?on_conflict=tenant_id,idempotency_key&select=*", {
      method: "POST",
      prefer: "resolution=ignore-duplicates,return=representation",
      body: JSON.stringify({ ...job, tenant_id: tenantId }),
    });
    if (!response.ok) throw new Error(`job insert status ${response.status}`);
    const rows = (await response.json()) as Job[];
    if (rows[0]) return { job: rows[0], created: true };
    const existing = await dbJson<Job[]>(
      this.env,
      scoped(tenantId, "jobs", [["idempotency_key", `eq.${enc(job.idempotency_key)}`], ["select", "*"], ["limit", 1]]),
      "existing job lookup"
    );
    const jobRow = first(existing);
    if (!jobRow) throw new Error("job idempotency lookup failed");
    return { job: jobRow, created: false };
  }

  async getJob(tenantId: string, id: string) {
    const rows = await dbJson<Job[]>(this.env, scoped(tenantId, "jobs", [["id", `eq.${enc(id)}`], ["limit", 1]]), "job lookup");
    return first(rows);
  }

  async claimJob(tenantId: string, id: string, nowIso: string, lockedUntil: string) {
    const rows = await dbRpc<Job[]>(this.env, "claim_job", {
      p_tenant: tenantId, p_job_id: id, p_now: nowIso, p_lock_until: lockedUntil,
    }, "job claim");
    return first(rows);
  }

  async updateJob(tenantId: string, id: string, patch: Partial<Job>) {
    await dbEmpty(this.env, scoped(tenantId, "jobs", [["id", `eq.${enc(id)}`]]), "job update", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async listJobs(tenantId: string, limit: number) {
    return dbJson<Job[]>(this.env, scoped(tenantId, "jobs", [
      ["select", "*"], ["order", "created_at.desc"], ["limit", limit],
    ]), "job list");
  }

  async insertFeedback(tenantId: string, feedback: Feedback) {
    await dbEmpty(this.env, "feedback?on_conflict=tenant_id,lead_id,user_id,feedback_type", "feedback insert", {
      method: "POST",
      prefer: "resolution=ignore-duplicates",
      body: JSON.stringify({ ...feedback, tenant_id: tenantId }),
    });
  }

  async getLeadFeedback(tenantId: string, leadId: string) {
    const rows = await dbJson<Feedback[]>(this.env, scoped(tenantId, "feedback", [["lead_id", `eq.${enc(leadId)}`]]), "lead feedback");
    return rows;
  }

  async insertActivity(tenantId: string, activity: { lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }) {
    await dbEmpty(this.env, "activities", "activity insert", {
      method: "POST",
      body: JSON.stringify({ ...activity, tenant_id: tenantId }),
    });
  }

  async insertPrivacyRequest(tenantId: string, payload: { email: string | null; domain: string | null; reason: string; user_id: string }) {
    const response = await dbRequest(this.env, "privacy_requests?select=id", {
      method: "POST",
      prefer: "return=representation",
      body: JSON.stringify({ ...payload, tenant_id: tenantId }),
    });
    if (!response.ok) throw new Error(`privacy request insert status ${response.status}`);
    const rows = await response.json() as Array<{ id: string }>;
    const requestId = rows[0]?.id;
    if (!requestId) throw new Error("privacy request id missing");
    const result = await dbRpc<Array<{ processed: boolean }>>(this.env, "process_privacy_request", {
      p_tenant: tenantId,
      p_request_id: requestId,
    }, "privacy request process");
    return { requestId, processed: result[0]?.processed === true };
  }

  async listDueJobs(tenantId: string, limit = 100) {
    return dbRpc<Job[]>(this.env, "list_due_jobs", {
      p_tenant: tenantId,
      p_limit: limit,
    }, "due job list");
  }

  async insertAiUsage(tenantId: string, payload: Record<string, unknown>) {
    await dbEmpty(this.env, "ai_usage", "AI usage record", {
      method: "POST",
      body: JSON.stringify({ tenant_id: tenantId, ...payload }),
    });
  }

  async getStats(tenantId: string) {
    const rows = await dbRpc<Record<string, unknown>[]>(this.env, "opportunity_stats", { p_tenant: tenantId }, "stats");
    return first(rows) ?? {};
  }

  async getMetrics(tenantId: string) {
    const rows = await dbRpc<Record<string, unknown>[]>(this.env, "feedback_metrics", { p_tenant: tenantId }, "metrics");
    return first(rows) ?? {};
  }

  async listTenants() {
    return dbJson<Array<{ id: string }>>(this.env, withParams("tenants", [["select", "id"], ["limit", 1000]]), "tenant list");
  }
}
