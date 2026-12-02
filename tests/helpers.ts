import { loadConfig, type AppConfig, type Env, type QueueMessage } from "../src/config";
import { matchCompany } from "../src/normalize";
import type { AnalysisPayload, Store } from "../src/store";
import type { Company, CompanyFact, Contact, Feedback, Job, Lead, LeadSignal, ScoreRecord, RawLead } from "../src/types";

export interface FakeQueue {
  sent: Array<{ message: QueueMessage; options?: { delaySeconds?: number } }>;
  send(message: QueueMessage, options?: { delaySeconds?: number }): Promise<void>;
}

export function fakeQueue(): FakeQueue {
  const sent: Array<{ message: QueueMessage; options?: { delaySeconds?: number } }> = [];
  return {
    sent,
    async send(message, options) {
      sent.push({ message, options });
    },
  };
}

export function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_KEY: "service-key",
    ADMIN_TOKEN: "test-admin-token",
    SESSION_SECRET: "test-session-secret",
    LEAD_QUEUE: fakeQueue() as unknown as Queue<QueueMessage>,
    PRIMARY_QUEUE_NAME: "lead-queue",
    DEAD_LETTER_QUEUE_NAME: "lead-queue-dlq",
    ...overrides,
  };
}

export function testConfig(env = testEnv()): AppConfig {
  return loadConfig(env);
}

export function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    tenant_id: "00000000-0000-0000-0000-000000000001",
    source: "remotive",
    external_id: "ext-1",
    company: "Acme Labs",
    title: "Senior AI Engineer",
    url: "https://remotive.com/jobs/1",
    description: "We are hiring a senior AI engineer. Salary: $150,000/year.",
    posted_at: new Date(Date.now() - 86_400_000).toISOString(),
    score: 0,
    label: "unscored",
    status: "new",
    notes: "",
    next_follow_up: null,
    created_at: new Date().toISOString(),
    email: null,
    budget_text: null,
    budget_usd: null,
    company_id: null,
    intent_level: null,
    intent_category: null,
    confidence: null,
    score_breakdown: null,
    last_scored_at: null,
    updated_at: null,
    ...overrides,
  };
}

export class MemoryStore implements Store {
  async listTenants() {
    return [...new Set([...this.leads.values()].map((lead) => lead.tenant_id))].map((id) => ({ id }));
  }

  leads = new Map<string, Lead>();
  companies = new Map<string, Company>();
  signals = new Map<string, LeadSignal>();
  scores: ScoreRecord[] = [];
  facts: CompanyFact[] = [];
  contacts: Contact[] = [];
  jobs = new Map<string, Job>();
  feedback: Feedback[] = [];
  activities: Array<{ tenant_id: string; lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }> = [];
  privacyRequests: Array<{ email: string | null; domain: string | null; reason: string; user_id: string }> = [];
  users = new Map<string, { userId: string; tenantId: string; role: "admin" | "member" }>();
  sourceUpserts: string[] = [];
  enrichCalls = 0;

  constructor(seed: Lead[] = []) {
    for (const lead of seed) this.leads.set(lead.id, { ...lead });
  }

  async findUserByTokenHash(hash: string) {
    return this.users.get(hash) ?? null;
  }

  async findUserById(tenantId: string, userId: string) {
    const entry = [...this.users.values()].find((user) => user.userId === userId && user.tenantId === tenantId);
    return entry ? { ...entry, disabled: false } : null;
  }

  async listUsers(tenantId: string) {
    return [...this.users.entries()].map(([hash, user]) => ({ id: user.userId, email: null, display_name: null, role: user.role, disabled_at: null })).filter((user) => {
      const source = [...this.users.values()].find((item) => item.userId === user.id);
      return source?.tenantId === tenantId;
    });
  }

  async upsertUserToken(tenantId: string, userId: string, tokenHash: string, role: "admin" | "member" = "member") {
    this.users.set(tokenHash, { userId, tenantId, role });
  }

  async createUser(tenantId: string, input: { email: string; displayName: string | null; tokenHash: string; role: "admin" | "member" }) {
    const id = crypto.randomUUID();
    this.users.set(input.tokenHash, { userId: id, tenantId, role: input.role });
    return { id };
  }

  async disableUser(tenantId: string, userId: string) {
    for (const [hash, user] of this.users) {
      if (user.tenantId === tenantId && user.userId === userId) this.users.delete(hash);
    }
    return true;
  }

  async insertRawLeads(tenantId: string, leads: RawLead[]) {
    const ids: string[] = [];
    for (const raw of leads) {
      const exists = [...this.leads.values()].find((lead) => lead.tenant_id === tenantId && lead.source === raw.source && lead.external_id === raw.external_id);
      if (exists) continue;
      const id = crypto.randomUUID();
      this.leads.set(id, {
        ...makeLead({ id, tenant_id: tenantId }),
        ...raw,
      });
      ids.push(id);
    }
    return { ids };
  }

  async listLeads(tenantId: string, filters: import("../src/store").LeadFilters) {
    let rows = [...this.leads.values()].filter((lead) => lead.tenant_id === tenantId);
    if (filters.label) rows = rows.filter((lead) => lead.label === filters.label);
    if (filters.status) rows = rows.filter((lead) => lead.status === filters.status);
    if (filters.source) rows = rows.filter((lead) => lead.source === filters.source);
    if (filters.intent) rows = rows.filter((lead) => (lead.intent_level ?? "unknown") === filters.intent);
    if (filters.minScore != null) rows = rows.filter((lead) => lead.score >= filters.minScore!);
    if (filters.hasEmail) rows = rows.filter((lead) => !!lead.email);
    if (filters.budget === "any") rows = rows.filter((lead) => lead.budget_usd !== null);
    if (filters.budget && /^\d+$/.test(filters.budget)) rows = rows.filter((lead) => (lead.budget_usd ?? 0) >= Number(filters.budget));
    if (filters.search) rows = rows.filter((lead) => `${lead.company} ${lead.title}`.toLowerCase().includes(filters.search!.toLowerCase()));
    if (filters.industry) {
      const companyIds = [...this.companies.values()].filter((company) => company.industry?.toLowerCase() === filters.industry!.toLowerCase()).map((company) => company.id);
      rows = rows.filter((lead) => !!lead.company_id && companyIds.includes(lead.company_id));
    }
    rows.sort((a, b) => b.score - a.score || b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    if (filters.cursor) {
      try {
        const cursor = JSON.parse(atob(filters.cursor)) as { id: string; score: number; created: string };
        const index = rows.findIndex((row) => row.id === cursor.id);
        if (index >= 0) rows = rows.slice(index + 1);
      } catch { }
    }
    const page = rows.slice(0, filters.limit);
    const nextCursor = rows.length > filters.limit && page.length
      ? btoa(JSON.stringify({ id: page.at(-1)!.id, score: page.at(-1)!.score, created: page.at(-1)!.created_at }))
      : null;
    return { rows: page, nextCursor };
  }

  async getLead(tenantId: string, id: string) {
    const lead = this.leads.get(id);
    return lead && lead.tenant_id === tenantId ? lead : null;
  }

  async patchLead(tenantId: string, id: string, patch: Record<string, unknown>) {
    const lead = await this.getLead(tenantId, id);
    if (!lead) return null;
    Object.assign(lead, patch);
    return lead;
  }

  async getLeadContext(tenantId: string, leadId: string) {
    const lead = await this.getLead(tenantId, leadId);
    if (!lead) return null;
    const signals = [...this.signals.values()].filter((signal) => signal.lead_id === leadId && signal.tenant_id === tenantId);
    const companyId = lead.company_id ?? signals[0]?.company_id ?? null;
    const company = companyId ? await this.getCompany(tenantId, companyId) : null;
    return {
      lead,
      signals,
      scores: this.scores.filter((score) => score.lead_id === leadId && score.tenant_id === tenantId),
      company,
      facts: companyId ? this.facts.filter((fact) => fact.company_id === companyId && fact.tenant_id === tenantId) : [],
      contacts: companyId ? this.contacts.filter((contact) => contact.company_id === companyId && contact.tenant_id === tenantId) : [],
    };
  }

  async applyLeadAnalysis(tenantId: string, payload: AnalysisPayload) {
    let companyId = payload.company_id ?? crypto.randomUUID();
    if (!this.companies.has(companyId)) {
      const domain = payload.company.canonical_domain ?? null;
      this.companies.set(companyId, {
        id: companyId,
        tenant_id: tenantId,
        name: payload.company.name,
        normalized_name: payload.company.normalized_name,
        canonical_domain: domain,
        official_website: payload.company.official_website ?? null,
        industry: null,
        description: null,
        headquarters: null,
        company_size: null,
        technology_focus: [],
        business_model: null,
        last_enriched_at: null,
        merged_into: null,
        created_at: new Date().toISOString(),
        updated_at: null,
      });
    }
    const lead = this.leads.get(payload.lead_id);
    if (lead) {
      Object.assign(lead, {
        company_id: companyId,
        email: payload.email,
        budget_text: payload.budget_text,
        budget_usd: payload.budget_usd,
        intent_level: payload.intent_level,
        intent_category: payload.intent_category,
        confidence: payload.confidence,
        score_breakdown: payload.score.breakdown,
        score: payload.score.score,
        label: payload.score.label,
        last_scored_at: new Date().toISOString(),
      });
    }
    const signalKey = `${tenantId}:${payload.signal.source_code}:${payload.signal.source_external_id}`;
    if (!this.signals.has(signalKey)) {
      this.signals.set(signalKey, {
        ...payload.signal,
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        company_id: companyId,
      });
    }
    this.scores.push({ ...payload.score, id: crypto.randomUUID(), tenant_id: tenantId, company_id: companyId, created_at: new Date().toISOString() });
    for (const contact of payload.contacts) {
      if (!this.contacts.some((item) => item.email === contact.email && item.company_id === contact.company_id)) {
        this.contacts.push({ ...contact, id: crypto.randomUUID() });
      }
    }
    for (const fact of payload.facts) this.facts.push({ ...fact, id: crypto.randomUUID() });
    return { companyId };
  }

  async applyCompanyEnrichment(tenantId: string, payload: Record<string, unknown>) {
    this.enrichCalls += 1;
    const company = this.companies.get(String(payload.company_id));
    if (company && company.tenant_id === tenantId) company.last_enriched_at = String(payload.last_enriched_at ?? new Date().toISOString());
    for (const fact of (payload.facts ?? []) as CompanyFact[]) this.facts.push({ ...fact, id: crypto.randomUUID() });
    for (const contact of (payload.contacts ?? []) as Contact[]) {
      if (!this.contacts.some((item) => item.email === contact.email && item.company_id === contact.company_id)) {
        this.contacts.push({ ...contact, id: crypto.randomUUID() });
      }
    }
  }

  async findCompanies(tenantId: string, input: { domain?: string | null; normalizedName?: string | null }) {
    return [...this.companies.values()].filter((company) => company.tenant_id === tenantId && company.merged_into === null &&
      matchCompany({ normalized_name: input.normalizedName ?? null, canonical_domain: input.domain ?? null }, company).matched);
  }

  async getCompany(tenantId: string, id: string) {
    const company = this.companies.get(id);
    return company && company.tenant_id === tenantId ? company : null;
  }

  async getCompanyContext(tenantId: string, id: string) {
    const company = await this.getCompany(tenantId, id);
    if (!company) return null;
    return {
      company,
      facts: this.facts.filter((fact) => fact.company_id === id),
      contacts: this.contacts.filter((contact) => contact.company_id === id),
      signals: [...this.signals.values()].filter((signal) => signal.company_id === id),
      scores: this.scores.filter((score) => score.company_id === id),
      leads: [...this.leads.values()].filter((lead) => lead.company_id === id),
    };
  }

  async patchCompany(tenantId: string, id: string, patch: Record<string, unknown>) {
    const company = await this.getCompany(tenantId, id);
    if (!company) return null;
    Object.assign(company, patch);
    return company;
  }

  async recordMerge(tenantId: string, sourceId: string, targetId: string) {
    const source = this.companies.get(sourceId);
    if (source?.tenant_id === tenantId) source.merged_into = targetId;
    for (const lead of this.leads.values()) if (lead.tenant_id === tenantId && lead.company_id === sourceId) lead.company_id = targetId;
    for (const fact of this.facts) if (fact.tenant_id === tenantId && fact.company_id === sourceId) fact.company_id = targetId;
    for (const contact of this.contacts) if (contact.tenant_id === tenantId && contact.company_id === sourceId) contact.company_id = targetId;
  }

  async upsertSource(tenantId: string, code: string, name: string, kind: string) {
    this.sourceUpserts.push(`${tenantId}:${code}:${name}:${kind}`);
  }

  async insertSignal(tenantId: string, signal: Omit<LeadSignal, "id" | "created_at" | "tenant_id">) {
    const key = `${tenantId}:${signal.source_code}:${signal.source_external_id}`;
    if (!this.signals.has(key)) this.signals.set(key, { ...signal, id: crypto.randomUUID(), tenant_id: tenantId });
  }

  async insertJob(tenantId: string, job: Omit<Job, "created_at" | "updated_at" | "completed_at">) {
    const existing = [...this.jobs.values()].find((item) => item.tenant_id === tenantId && item.idempotency_key === job.idempotency_key);
    if (existing) return { job: existing, created: false };
    const record: Job = { ...job, created_at: new Date().toISOString(), updated_at: null, completed_at: null };
    this.jobs.set(job.id, record);
    return { job: record, created: true };
  }

  async getJob(tenantId: string, id: string) {
    const job = this.jobs.get(id);
    return job && job.tenant_id === tenantId ? job : null;
  }

  async claimJob(tenantId: string, id: string, nowIso: string, lockedUntil: string) {
    const job = await this.getJob(tenantId, id);
    if (!job || !["pending", "retry_scheduled", "queue_failed"].includes(job.status)) return null;
    if (job.locked_until && Date.parse(job.locked_until) >= Date.parse(nowIso)) return null;
    job.status = "processing";
    job.locked_until = lockedUntil;
    return job;
  }

  async updateJob(tenantId: string, id: string, patch: Partial<Job>) {
    const job = await this.getJob(tenantId, id);
    if (job) Object.assign(job, patch);
  }

  async listJobs(tenantId: string, limit: number) {
    return [...this.jobs.values()].filter((job) => job.tenant_id === tenantId).slice(0, limit);
  }

  async insertFeedback(tenantId: string, feedback: Feedback) {
    if (!this.feedback.some((item) => item.lead_id === feedback.lead_id && item.user_id === feedback.user_id && item.feedback_type === feedback.feedback_type)) {
      this.feedback.push({ ...feedback, id: crypto.randomUUID(), tenant_id: tenantId, created_at: new Date().toISOString() });
    }
  }

  async getLeadFeedback(tenantId: string, leadId: string) {
    return this.feedback.filter((item) => item.tenant_id === tenantId && item.lead_id === leadId);
  }

  async insertActivity(tenantId: string, activity: { lead_id: string; company_id: string | null; user_id: string; type: string; payload: Record<string, unknown> }) {
    this.activities.push({ ...activity, tenant_id: tenantId });
  }

  async insertPrivacyRequest(tenantId: string, payload: { email: string | null; domain: string | null; reason: string; user_id: string }) {
    const requestId = crypto.randomUUID();
    this.privacyRequests.push(payload);
    if (payload.email) {
      this.contacts = this.contacts.filter((contact) => !(contact.tenant_id === tenantId && contact.email?.toLowerCase() === payload.email?.toLowerCase()));
    }
    if (payload.domain) {
      for (const lead of this.leads.values()) {
        if (lead.tenant_id === tenantId && lead.email && lead.email.toLowerCase().split("@").pop() === payload.domain?.toLowerCase()) lead.email = null;
      }
    }
    return { requestId, processed: true };
  }

  async listDueJobs(tenantId: string, limit = 100) {
    return [...this.jobs.values()].filter((job) => job.tenant_id === tenantId && (
      job.status === "pending" ||
      job.status === "queue_failed" ||
      (job.status === "retry_scheduled" && !!job.next_run_at && Date.parse(job.next_run_at) <= Date.now())
    )).slice(0, limit);
  }

  async insertAiUsage() {}

  async getStats(tenantId: string) {
    const rows = [...this.leads.values()].filter((lead) => lead.tenant_id === tenantId);
    return {
      total: rows.length,
      labels: Object.fromEntries(["hot", "warm", "cold"].map((label) => [label, rows.filter((row) => row.label === label).length])),
      statuses: {},
      by_source: {},
      by_day: [],
      with_email: rows.filter((row) => !!row.email).length,
      with_budget: rows.filter((row) => !!row.budget_usd).length,
      intent: {},
      companies: this.companies.size,
      budget_open: 0,
      jobs: {},
    };
  }

  async getMetrics(tenantId: string) {
    const rows = this.feedback.filter((row) => row.tenant_id === tenantId);
    return { feedback: Object.fromEntries(rows.map((row) => [row.feedback_type, 1])), relevant_rate: 0, false_positive_rate: 0, contact_verification_rate: 0, response_rate: 0, meeting_rate: 0, opportunity_conversion_rate: 0 };
  }
}
