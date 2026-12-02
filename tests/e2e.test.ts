import assert from "node:assert/strict";
import test from "node:test";
import { NullAiClient } from "../src/ai";
import { enrichCompanyJob, scoreLeadJob } from "../src/pipeline";
import type { Job } from "../src/types";
import { fakeQueue, makeLead, MemoryStore, testConfig, testEnv } from "./helpers";
import type { FakeQueue } from "./helpers";

const nowMs = Date.parse("2026-01-31T12:00:00Z");
const tenantId = "00000000-0000-0000-0000-000000000001";

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    tenant_id: tenantId,
    kind: "score_lead",
    subject_id: "11111111-1111-4111-8111-111111111111",
    status: "processing",
    attempts: 0,
    max_attempts: 3,
    idempotency_key: "test-job",
    next_run_at: null,
    locked_until: null,
    last_error: null,
    payload: {},
    created_at: new Date(nowMs).toISOString(),
    updated_at: null,
    completed_at: null,
    ...overrides,
  };
}

test("scoring a lead creates company, evidence, verified contact and explainable score", async () => {
  const env = testEnv();
  const store = new MemoryStore([
    makeLead({
      description: "We are looking for an external development agency to build our AI platform. Project budget: $50,000 for the engagement. CTO Jane Doe (jane@acme.example) is the contact. Salary: $150,000/year.",
      posted_at: "2026-01-30T12:00:00Z",
    }),
  ]);
  const deps = { env, store, config: testConfig(env), ai: new NullAiClient(), nowMs };
  await scoreLeadJob(makeJob(), deps);

  const lead = store.leads.get("11111111-1111-4111-8111-111111111111")!;
  assert.equal(store.companies.size, 1);
  assert.equal([...store.companies.values()][0]!.canonical_domain, "acme.example");
  assert.equal(lead.company_id, [...store.companies.values()][0]!.id);
  assert.equal(lead.email, "jane@acme.example");
  assert.equal(lead.budget_usd, 50_000);
  assert.match(lead.budget_text!, /50,000/);
  assert.equal(lead.intent_level, "high");
  assert.equal(lead.intent_category, "external_service_provider");
  assert.ok(lead.score > 0);
  assert.ok(lead.score_breakdown!.some((dimension) => dimension.reasons.some((reason) => /Explicit project budget/.test(reason.label))));

  const budget = lead.score_breakdown!.find((dimension) => dimension.dimension === "budgetIndicators")!;
  assert.ok(budget.reasons.every((reason) => !/Compensation/i.test(reason.label)));
  assert.ok(store.signals.size >= 1);
  assert.equal([...store.signals.values()][0]!.source_url, "https://remotive.com/jobs/1");
  assert.equal(store.contacts.length, 1);
  assert.equal(store.contacts[0]!.contact_type, "cto");
  assert.equal(store.contacts[0]!.email_status, "publicly_listed");
});

test("related leads dedupe to one company and trigger sibling rescore", async () => {
  const env = testEnv();
  const firstId = "11111111-1111-4111-8111-111111111111";
  const secondId = "22222222-2222-4222-8222-222222222222";
  const store = new MemoryStore([
    makeLead({ id: firstId, external_id: "ext-1", email: "jane@acme.example", description: "External agency needed.", posted_at: "2026-01-30T12:00:00Z" }),
    makeLead({ id: secondId, external_id: "ext-2", title: "Blockchain Engineer", description: "We need a blockchain implementation partner. Contact dev@acme.example.", posted_at: "2026-01-29T12:00:00Z" }),
  ]);
  const deps = { env, store, config: testConfig(env), ai: new NullAiClient(), nowMs };
  await scoreLeadJob(makeJob({ subject_id: firstId }), deps);
  await scoreLeadJob(makeJob({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", subject_id: secondId }), deps);

  assert.equal(store.companies.size, 1);
  assert.equal([...store.companies.values()][0]!.canonical_domain, "acme.example");
  assert.equal(store.signals.size, 2);
  const queue = env.LEAD_QUEUE as unknown as FakeQueue;
  assert.equal(queue.sent.length, 1);
  assert.equal(queue.sent[0]!.message.kind, "score_lead");
  assert.equal(queue.sent[0]!.message.subjectId, firstId);
});

test("company enrichment uses only public website evidence", async () => {
  const env = testEnv({
    ENRICHMENT_CONFIG: JSON.stringify({ enabled: true, maxFetchBytes: 200_000, timeoutMs: 8000, allowedHosts: [] }),
  });
  const store = new MemoryStore();
  await store.applyLeadAnalysis(tenantId, {
    lead_id: "11111111-1111-4111-8111-111111111111",
    company_id: null,
    company: { name: "Acme Labs", normalized_name: "acme labs", canonical_domain: "acme.example", official_website: "https://acme.example" },
    signal: {
      lead_id: "11111111-1111-4111-8111-111111111111", company_id: null, source_code: "remotive", source_name: "Remotive",
      source_url: "https://remotive.com/jobs/1", source_external_id: "ext-1", signal_category: "technical_hiring",
      intent_level: "low", title: "Engineer", summary: "Hiring", evidence_text: "We are hiring", published_at: "2026-01-30T12:00:00Z",
      discovered_at: "2026-01-30T12:00:00Z", confidence: 0.5, raw: {},
    },
    score: {
      lead_id: "11111111-1111-4111-8111-111111111111", company_id: null, score: 10, label: "cold", breakdown: [],
      intent_level: "low", confidence: "low", conflicts: [], model_version: "test",
    },
    contacts: [], facts: [], email: null, budget_text: null, budget_usd: null,
    intent_level: "low", intent_category: "technical_hiring", confidence: "low", score_breakdown: [],
    log: { kind: "score_lead", status: "completed", provider: "deterministic", attempts: 0, error_code: null },
  });
  const companyId = [...store.companies.values()][0]!.id;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    '<html><head><meta name="description" content="Acme Labs builds fintech automation."></head><body>Contact ops@acme.example</body></html>',
    { status: 200, headers: { "Content-Type": "text/html" } }
  )) as typeof fetch;
  try {
    await enrichCompanyJob(makeJob({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", kind: "enrich_company", subject_id: companyId }), {
      env, store, config: testConfig(env), ai: new NullAiClient(), nowMs,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(store.enrichCalls, 1);
  assert.ok(store.facts.some((fact) => fact.field === "description" && /fintech automation/.test(fact.value)));
  assert.ok(store.contacts.some((contact) => contact.email === "ops@acme.example"));
  assert.equal([...store.companies.values()][0]!.last_enriched_at, new Date(nowMs).toISOString());
});

test("the same external lead can exist independently in two tenants", async () => {
  const store = new MemoryStore();
  const raw = { source: "remotive", external_id: "shared-1", company: "Acme", title: "Engineer", url: null, description: "We are hiring", posted_at: null };
  const tenantA = await store.insertRawLeads("00000000-0000-0000-0000-000000000001", [raw]);
  const tenantB = await store.insertRawLeads("00000000-0000-0000-0000-000000000002", [raw]);
  assert.equal(tenantA.ids.length, 1);
  assert.equal(tenantB.ids.length, 1);
  assert.notEqual(tenantA.ids[0], tenantB.ids[0]);
});

test("negative feedback lowers a re-score and remains explainable", async () => {
  const env = testEnv();
  const store = new MemoryStore([makeLead({ description: "Looking for an external development agency. Project budget: $50,000." })]);
  await store.insertFeedback(tenantId, { tenant_id: tenantId, lead_id: "11111111-1111-4111-8111-111111111111", company_id: null, user_id: "33333333-3333-4333-8333-333333333333", feedback_type: "irrelevant", note: null });
  await scoreLeadJob(makeJob({ payload: { rescore: true } }), { env, store, config: testConfig(env), ai: new NullAiClient(), nowMs });
  const lead = store.leads.get("11111111-1111-4111-8111-111111111111")!;
  assert.ok(lead.score_breakdown!.some((dimension) => dimension.reasons.some((reason) => /Negative feedback/.test(reason.label))));
});
