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
  log: { kind: string; status: string; provider: string; attempts: number; error_code: string | null };
}

export interface Store {
  findUserByTokenHash(hash: string): Promise<{ userId: string; tenantId: string; role: "admin" | "member" } | null>;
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
  insertActivity(tenantId: string, activity: { lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }): Promise<void>;
  insertPrivacyRequest(tenantId: string, payload: { email: string | null; domain: string | null; reason: string; user_id: string }): Promise<void>;
  getStats(tenantId: string): Promise<Record<string, unknown>>;
  getMetrics(tenantId: string): Promise<Record<string, unknown>>;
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
      withParams("users", [["token_hash", hash], ["select", "id,tenant_id,role"], ["limit", 1]]),
      "user lookup"
    );
    const user = first(rows);
    return user ? { userId: user.id, tenantId: user.tenant_id, role: user.role } : null;
  }

  async insertRawLeads(tenantId: string, leads: RawLead[]) {
    const payload = leads.map((lead) => ({ ...lead, tenant_id: tenantId }));
    const response = await dbRequest(this.env, "leads?on_conflict=source,external_id&select=id", {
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
    await dbEmpty(this.env, scoped(tenantId, "company_merges", []), "merge record", {
      method: "POST",
      body: JSON.stringify({ tenant_id: tenantId, source_company_id: sourceId, target_company_id: targetId, ...info }),
    });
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
    return {
      job: rows[0] ?? { ...job, created_at: new Date().toISOString(), updated_at: null, completed_at: null },
      created: rows.length > 0,
    };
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

  async insertActivity(tenantId: string, activity: { lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }) {
    await dbEmpty(this.env, "activities", "activity insert", {
      method: "POST",
      body: JSON.stringify({ ...activity, tenant_id: tenantId }),
    });
  }

  async insertPrivacyRequest(tenantId: string, payload: { email: string | null; domain: string | null; reason: string; user_id: string }) {
    await dbEmpty(this.env, "privacy_requests", "privacy request", {
      method: "POST",
      body: JSON.stringify({ ...payload, tenant_id: tenantId }),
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
}
