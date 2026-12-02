import type { AiClient } from "./ai";
import type { AppConfig, Env } from "./config";
import { decode, extractMonetarySignals, extractPageFacts, extractPublicContacts, extractWebsiteSignals, findCompensation, findEmails } from "./enrich";
import { classifyIntent, mergeAiIntent } from "./intent";
import { enqueueJob } from "./jobs";
import { domainFromEmail, domainFromUrl, isSourceHost, matchCompany, normalizeCompanyName } from "./normalize";
import { labelForScore, scoreOpportunity, type ScoringSignal } from "./scoring";
import { collectAll } from "./sources";
import type { AnalysisPayload, Store } from "./store";
import type { CompanyFact, Contact, Job, Lead, LeadSignal } from "./types";
import { fetchExternalText, log } from "./validation";

const SOURCE_META: Record<string, { name: string; kind: string }> = {
  remotive: { name: "Remotive", kind: "job_board" },
  remoteok: { name: "RemoteOK", kind: "job_board" },
  arbeitnow: { name: "Arbeitnow", kind: "job_board" },
  jobicy: { name: "Jobicy", kind: "job_board" },
  hn_hiring: { name: "Hacker News hiring", kind: "community" },
};

export interface PipelineDeps {
  env: Env;
  store: Store;
  config: AppConfig;
  ai: AiClient;
  nowMs?: number;
}

const nowIso = (ms: number) => new Date(ms).toISOString();

const signalKindFor = (category: string): ScoringSignal["kind"] => {
  if (category === "rfp_or_project_requirement" || category === "external_service_provider") return "external_service";
  if (category === "implementation_partner") return "external_service";
  if (category === "recently_funded") return "funding";
  if (category === "product_launch") return "product_launch";
  if (category === "team_expansion") return "hiring";
  return category === "technical_hiring" ? "hiring" : "general";
};

function companyDomain(lead: Lead, email: string | null): string | null {
  const urlDomain = domainFromUrl(lead.url);
  if (urlDomain && !isSourceHost(urlDomain)) return urlDomain;
  return domainFromEmail(email);
}

async function resolveCompany(
  deps: PipelineDeps,
  tenantId: string,
  input: { name: string; domain: string | null; website: string | null; description: string | null }
): Promise<{ id: string | null; matched: boolean; matchMethod: string }> {
  const normalizedName = normalizeCompanyName(input.name);
  const candidates = await deps.store.findCompanies(tenantId, {
    domain: input.domain,
    normalizedName,
  }).catch(() => []);
  let best: { id: string; confidence: number; method: string } | null = null;
  for (const candidate of candidates) {
    const match = matchCompany({
      normalized_name: normalizedName,
      canonical_domain: input.domain,
    }, candidate);
    if (match.matched && match.companyId && (!best || match.confidence > best.confidence)) {
      best = { id: match.companyId, confidence: match.confidence, method: match.method };
    }
  }
  if (best) return { id: best.id, matched: true, matchMethod: best.method };
  return { id: crypto.randomUUID(), matched: false, matchMethod: "new" };
}

function makeFacts(
  tenantId: string,
  companyId: string,
  input: { name: string; domain: string | null; website: string | null; description: string | null; sourceName: string; sourceUrl: string | null },
  observedAt: string
): CompanyFact[] {
  const facts: CompanyFact[] = [];
  const add = (field: string, value: string | null) => {
    if (!value) return;
    facts.push({
      tenant_id: tenantId,
      company_id: companyId,
      field,
      value: value.slice(0, 500),
      source_name: input.sourceName,
      source_url: input.sourceUrl,
      verification_status: "publicly_listed",
      observed_at: observedAt,
      verified_at: null,
    });
  };
  add("name", input.name);
  add("canonical_domain", input.domain);
  add("official_website", input.website);
  add("description", input.description);
  return facts;
}

export async function scoreLeadJob(job: Job, deps: PipelineDeps): Promise<void> {
  const { env, store, config, ai } = deps;
  const nowMs = deps.nowMs ?? Date.now();
  const timestamp = nowIso(nowMs);
  const context = await store.getLeadContext(job.tenant_id, job.subject_id);
  if (!context) throw new Error("lead_not_found");
  const lead = context.lead;
  const title = decode(lead.title);
  const description = decode(lead.description);
  const companyName = decode(lead.company) || "Unknown";
  const sourceMeta = SOURCE_META[lead.source] ?? { name: lead.source, kind: "other" };

  await store.upsertSource(job.tenant_id, lead.source, sourceMeta.name, sourceMeta.kind);

  const intentBase = classifyIntent({ title, description, sourceKind: sourceMeta.kind });
  const aiIntentResult = config.ai.enabled
    ? await ai.classifyIntent(`${title}\n${description}`.slice(0, 6000), config.ai)
    : null;
  if (aiIntentResult) {
    await store.insertAiUsage(job.tenant_id, {
      provider: aiIntentResult.usage.provider,
      model: aiIntentResult.usage.model,
      prompt_tokens: aiIntentResult.usage.promptTokens,
      completion_tokens: aiIntentResult.usage.completionTokens,
      estimated_cost_usd: aiIntentResult.usage.estimatedCostUsd,
      cache_hit: aiIntentResult.usage.cacheHit,
    }).catch(() => undefined);
  }
  const aiSuggestion = aiIntentResult?.value ?? null;
  const intent = mergeAiIntent(intentBase, aiSuggestion, `${title}\n${description}`);

  const monetary = extractMonetarySignals(description);
  const projectBudget = monetary.find((item) => item.kind === "project_budget") ?? null;
  const compensation = findCompensation(description);
  const emails = findEmails(description, lead.url);
  const businessEmail = emails.find((email) => email.business)?.email ?? lead.email ?? null;
  const domain = companyDomain(lead, businessEmail);
  const website = domain ? `https://${domain}` : null;
  const urgencyMatch = /\b(urgent|asap|immediately|deadline|closing date)\b/i.exec(description);

  const primary: ScoringSignal = {
    source: sourceMeta.name,
    sourceUrl: lead.url,
    snippet: intent.result.evidence[0]?.snippet ?? description.slice(0, 240),
    title,
    category: intent.result.category,
    intentLevel: intent.result.level,
    confidence: intent.result.confidence,
    verificationStatus: "publicly_listed",
    publishedAt: lead.posted_at,
    discoveredAt: lead.created_at || timestamp,
    kind: signalKindFor(intent.result.category),
  };
  const scoringSignals: ScoringSignal[] = [primary];
  if (projectBudget) {
    scoringSignals.push({
      source: sourceMeta.name,
      sourceUrl: lead.url,
      snippet: projectBudget.snippet,
      category: intent.result.category,
      intentLevel: "unknown",
      confidence: projectBudget.confidence,
      verificationStatus: "publicly_listed",
      publishedAt: lead.posted_at,
      discoveredAt: lead.created_at || timestamp,
      kind: "budget",
      extractedBudgetUsd: projectBudget.usd,
    });
  }
  if (compensation) {
    scoringSignals.push({
      source: sourceMeta.name,
      sourceUrl: lead.url,
      snippet: compensation.text,
      category: "technical_hiring",
      intentLevel: "unknown",
      confidence: 0.6,
      verificationStatus: "publicly_listed",
      publishedAt: lead.posted_at,
      discoveredAt: lead.created_at || timestamp,
      kind: "hiring",
      isCompensation: true,
    });
  }
  if (urgencyMatch) {
    scoringSignals.push({
      source: sourceMeta.name,
      sourceUrl: lead.url,
      snippet: description.slice(Math.max(0, urgencyMatch.index - 60), urgencyMatch.index + 100),
      category: intent.result.category,
      intentLevel: "unknown",
      confidence: 0.6,
      verificationStatus: "publicly_listed",
      publishedAt: lead.posted_at,
      discoveredAt: lead.created_at || timestamp,
      kind: "urgency",
    });
  }
  for (const evidence of intent.result.evidence.filter((item) => item.source === "ai")) {
    scoringSignals.push({
      source: "AI-assisted classification",
      sourceUrl: lead.url,
      snippet: evidence.snippet,
      category: intent.result.category,
      intentLevel: "unknown",
      confidence: evidence.confidence,
      verificationStatus: "ai_generated",
      publishedAt: lead.posted_at,
      discoveredAt: timestamp,
      kind: "general",
    });
  }

  const resolution = await resolveCompany(deps, job.tenant_id, { name: companyName, domain, website, description: null });
  const companyId = resolution.id;
  const company = companyId ? await store.getCompany(job.tenant_id, companyId) : null;
  let score = scoreOpportunity({
    signals: scoringSignals,
    company: {
      industry: company?.industry ?? null,
      companySize: company?.company_size ?? null,
      technologyFocus: company?.technology_focus ?? [],
      canonicalDomain: company?.canonical_domain ?? domain,
      verificationStatus: company ? "publicly_listed" : "unknown",
    },
    contact: {
      email: businessEmail,
      emailStatus: businessEmail ? "publicly_listed" : "unknown",
    },
    services: config.services,
    targetIndustries: config.targetIndustries,
    config: config.scoring,
    nowMs,
  });

  const feedback = await store.getLeadFeedback(job.tenant_id, lead.id).catch(() => []);
  const negativeTypes = new Set(["irrelevant", "incorrect_information", "not_interested"]);
  const negative = feedback.filter((item) => negativeTypes.has(item.feedback_type));
  if (negative.length) {
    const penalty = Math.min(30, negative.length * 10);
    const adjusted = Math.max(0, score.score - penalty);
    score = {
      ...score,
      score: adjusted,
      label: labelForScore(adjusted, config.scoring.thresholds),
      conflicts: [...score.conflicts, `${negative.length} negative feedback record(s) reduce the score`],
      breakdown: [
        ...score.breakdown,
        {
          dimension: "User feedback",
          weight: 0,
          awarded: -penalty,
          reasons: [{ label: "Negative feedback penalty", points: -penalty, detail: "Irrelevant or incorrect lead feedback lowers this score" }],
        },
      ],
    };
  }

  const signal: Omit<LeadSignal, "id" | "created_at" | "tenant_id"> = {
    lead_id: lead.id,
    company_id: companyId,
    source_code: lead.source,
    source_name: sourceMeta.name,
    source_url: lead.url,
    source_external_id: lead.external_id,
    signal_category: intent.result.category,
    intent_level: intent.result.level,
    title: title.slice(0, 300),
    summary: intent.result.rationale.slice(0, 300),
    evidence_text: intent.result.evidence.map((item) => item.snippet).join(" | ").slice(0, 2000) || description.slice(0, 500),
    published_at: lead.posted_at,
    discovered_at: lead.created_at || timestamp,
    confidence: intent.result.confidence,
    raw: {
      scoringSignals,
      intentEvidence: intent.result.evidence,
      aiUsed: intent.used,
      dedupeMethod: resolution.matchMethod,
    },
  };

  const contacts: Contact[] = companyId
    ? extractPublicContacts(description, job.tenant_id, companyId, lead.url, config, timestamp)
    : [];
  const facts = companyId ? makeFacts(job.tenant_id, companyId, {
    name: companyName, domain, website, description: null, sourceName: sourceMeta.name, sourceUrl: lead.url,
  }, timestamp) : [];

  if (companyId && config.ai.enabled) {
    const summary = await ai.summarize(intent.result.evidence.map((item) => item.snippet), config.ai);
    if (summary) {
      await store.insertAiUsage(job.tenant_id, {
        provider: summary.usage.provider,
        model: summary.usage.model,
        prompt_tokens: summary.usage.promptTokens,
        completion_tokens: summary.usage.completionTokens,
        estimated_cost_usd: summary.usage.estimatedCostUsd,
        cache_hit: summary.usage.cacheHit,
      }).catch(() => undefined);
      facts.push({
        tenant_id: job.tenant_id,
        company_id: companyId,
        field: "ai_opportunity_summary",
        value: summary.value.summary.slice(0, 500),
        source_name: "AI-generated analysis",
        source_url: lead.url,
        verification_status: "ai_generated",
        observed_at: timestamp,
        verified_at: null,
      });
    }
  }

  const payload: AnalysisPayload = {
    lead_id: lead.id,
    company_id: companyId,
    company: {
      name: companyName,
      normalized_name: normalizeCompanyName(companyName) ?? companyName.toLowerCase(),
      canonical_domain: domain,
      official_website: website,
    },
    signal,
    score: {
      lead_id: lead.id,
      company_id: companyId,
      score: score.score,
      label: score.label,
      breakdown: score.breakdown,
      intent_level: intent.result.level,
      confidence: score.confidence,
      conflicts: score.conflicts,
      model_version: "deterministic-v2",
      run_id: job.id,
    },
    contacts,
    facts,
    email: businessEmail,
    budget_text: projectBudget?.text ?? null,
    budget_usd: projectBudget?.usd ?? null,
    intent_level: intent.result.level,
    intent_category: intent.result.category,
    confidence: score.confidence,
    score_breakdown: score.breakdown,
    log: {
      kind: "score_lead",
      status: "completed",
      provider: intent.used && config.ai.enabled ? config.ai.provider : "deterministic",
      attempts: job.attempts,
      error_code: null,
      run_id: job.id,
    },
  };
  const result = await store.applyLeadAnalysis(job.tenant_id, payload);
  const canonicalId = result.companyId ?? companyId;
  if (companyId && result.companyId && result.companyId !== companyId) {
    await store.recordMerge(job.tenant_id, companyId, result.companyId, {
      match_method: resolution.matchMethod,
      confidence: 0.85,
      rationale: { lead_id: lead.id },
    });
  }

  if (canonicalId && job.payload?.rescore !== true) {
    const contextAfter = await store.getCompanyContext(job.tenant_id, canonicalId);
    const siblings = (contextAfter?.leads ?? []).filter((item) => item.id !== lead.id).slice(0, 20);
    for (const sibling of siblings) {
      await enqueueJob(env, store, config, {
        tenantId: job.tenant_id,
        kind: "score_lead",
        subjectId: sibling.id,
        idempotencyKey: `rescore:${sibling.id}:${job.id}`,
        payload: { rescore: true },
      }, nowMs);
    }
  }
}

export async function enrichCompanyJob(job: Job, deps: PipelineDeps): Promise<void> {
  const { env, store, config } = deps;
  const nowMs = deps.nowMs ?? Date.now();
  const timestamp = nowIso(nowMs);
  const context = await store.getCompanyContext(job.tenant_id, job.subject_id);
  if (!context) throw new Error("company_not_found");
  const company = context.company;
  const facts: CompanyFact[] = [];
  const contacts: Contact[] = [];
  let status = "completed";
  let errorCode: string | null = null;

  if (config.enrichment.enabled && company.official_website) {
    try {
      const page = await fetchExternalText(company.official_website, config);
      const parsed = extractPageFacts(page.text, config);
      const websiteSignals = extractWebsiteSignals(page.text, company.name, config);
      const addFact = (field: string, value: string | null) => {
        if (!value) return;
        facts.push({
          tenant_id: job.tenant_id,
          company_id: company.id,
          field,
          value: value.slice(0, 500),
          source_name: "official website",
          source_url: page.url,
          verification_status: "publicly_listed",
          observed_at: timestamp,
          verified_at: null,
        });
      };
      addFact("description", parsed.description ?? parsed.title);
      const canonicalDomain = parsed.canonical ? new URL(parsed.canonical).hostname : websiteSignals[0]?.domain ?? company.canonical_domain;
      addFact("canonical_domain", canonicalDomain);
      contacts.push(...extractPublicContacts(parsed.emails.map((email) => `${email.snippet} ${email.email}`).join("\n"), job.tenant_id, company.id, page.url, config, timestamp));
      if (contacts.length === 0) {
        for (const email of parsed.emails.filter((item) => item.business).slice(0, 5)) {
          contacts.push({
            tenant_id: job.tenant_id,
            company_id: company.id,
            name: null,
            designation: null,
            contact_type: "general_contact",
            email: email.email,
            email_status: "publicly_listed",
            profile_url: null,
            source_url: page.url,
            confidence: 0.7,
            last_verified_at: timestamp,
          });
        }
      }
    } catch (error) {
      status = "partial";
      errorCode = error instanceof Error ? error.name.slice(0, 40) : "fetch_failed";
      log("warn", "company_fetch_failed", { companyId: company.id, reason: errorCode });
    }
  }

  await store.applyCompanyEnrichment(job.tenant_id, {
    company_id: company.id,
    facts,
    contacts,
    last_enriched_at: timestamp,
    log: { kind: "enrich_company", status, provider: "public_website", attempts: job.attempts, error_code: errorCode, run_id: job.id },
  });

  for (const lead of context.leads.slice(0, 20)) {
    await enqueueJob(env, store, config, {
      tenantId: job.tenant_id,
      kind: "score_lead",
      subjectId: lead.id,
      idempotencyKey: `rescore:${lead.id}:${job.id}`,
      payload: { rescore: true },
    }, nowMs);
  }
}

export async function runCollection(deps: PipelineDeps, tenantId = deps.config.bootstrapTenantId): Promise<{ fetched: number; new_leads: number; errors: string[] }> {
  const { env, store, config } = deps;
  const nowMs = deps.nowMs ?? Date.now();
  const { leads, errors } = await collectAll(config);
  const result = await store.insertRawLeads(tenantId, leads);
  if (result.error) errors.push(result.error);
  for (const id of result.ids) {
    await enqueueJob(env, store, config, {
      tenantId,
      kind: "score_lead",
      subjectId: id,
      idempotencyKey: `score:${id}:v2`,
    }, nowMs);
  }
  return { fetched: leads.length, new_leads: result.ids.length, errors };
}

