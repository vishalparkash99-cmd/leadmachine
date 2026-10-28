import assert from "node:assert/strict";
import test from "node:test";
import { buildEvidence, buildOpportunityView, recommendAction } from "../src/evidence";
import type { CompanyFact, Contact, LeadSignal } from "../src/types";
import { makeLead } from "./helpers";

const nowMs = Date.parse("2026-01-31T12:00:00Z");

const signal = (overrides: Partial<LeadSignal> = {}): LeadSignal => ({
  id: "signal-1",
  tenant_id: "tenant-1",
  lead_id: "lead-1",
  company_id: "company-1",
  source_code: "remotive",
  source_name: "Remotive",
  source_url: "https://remotive.com/jobs/1",
  source_external_id: "1",
  signal_category: "external_service_provider",
  intent_level: "high",
  title: "AI Engineer",
  summary: "Looking for an external agency",
  evidence_text: "We are looking for an external agency to build our AI platform.",
  published_at: "2026-01-30T12:00:00Z",
  discovered_at: "2026-01-30T12:00:00Z",
  confidence: 0.9,
  raw: {},
  ...overrides,
});

const fact = (overrides: Partial<CompanyFact> = {}): CompanyFact => ({
  tenant_id: "tenant-1",
  company_id: "company-1",
  field: "industry",
  value: "fintech",
  source_name: "Company website",
  source_url: "https://acme.example/about",
  verification_status: "publicly_listed",
  observed_at: "2026-01-29T12:00:00Z",
  verified_at: null,
  ...overrides,
});

const contact = (overrides: Partial<Contact> = {}): Contact => ({
  tenant_id: "tenant-1",
  company_id: "company-1",
  name: "Jane Doe",
  designation: "chief technology officer",
  contact_type: "cto",
  email: "jane@acme.example",
  email_status: "publicly_listed",
  profile_url: null,
  source_url: "https://acme.example/team",
  confidence: 0.7,
  last_verified_at: "2026-01-28T12:00:00Z",
  ...overrides,
});

test("every evidence item carries source, timestamp and verification status", () => {
  const evidence = buildEvidence([signal()], [fact()], [contact()], nowMs);
  assert.equal(evidence.length, 3);
  for (const item of evidence) {
    assert.ok(item.statement);
    assert.ok(item.sourceName);
    assert.ok(item.discoveredAt);
    assert.ok(item.verificationStatus);
    assert.ok(item.freshnessDays !== null && item.freshnessDays >= 0);
  }
  assert.equal(evidence[0]!.sourceUrl, "https://remotive.com/jobs/1");
  assert.equal(evidence[1]!.verificationStatus, "publicly_listed");
  assert.equal(evidence[2]!.verificationStatus, "publicly_listed");
});

test("future-dated evidence is not assigned negative freshness", () => {
  const evidence = buildEvidence([signal({ published_at: "2030-01-01T00:00:00Z" })], [], [], nowMs);
  assert.equal(evidence[0]!.freshnessDays, null);
});

test("opportunity view keeps buying intent unconfirmed and explains the score", () => {
  const view = buildOpportunityView({
    lead: makeLead({ company_id: "company-1", intent_level: "high", intent_category: "external_service_provider" }),
    company: null,
    signals: [signal()],
    facts: [],
    contacts: [contact()],
    score: {
      score: 61,
      label: "warm",
      breakdown: [{ dimension: "buyingIntent", weight: 30, awarded: 24, reasons: [{ label: "Intent level high", points: 24 }] }],
      conflicts: [],
      confidence: "high",
    },
    nowMs,
  });
  assert.equal(view.opportunity.intent.confirmed, false);
  assert.match(view.opportunity.intent.note, /not confirmed/);
  assert.match(view.scoreBreakdown[0]!.reasons[0]!.label, /Intent level high/);
  assert.equal(view.evidence.length, 2);
  assert.equal(view.contacts.length, 1);
  assert.equal(view.company.name, "Acme Labs");
});

test("recommended action reflects weak evidence and missing contacts", () => {
  const action = recommendAction({ intentLevel: "low", contactCount: 0, evidenceCount: 1, conflicts: ["conflict"] });
  assert.match(action, /Monitor for stronger intent/);
  assert.match(action, /No public decision-maker/);
  assert.match(action, /corroborate/);
  assert.match(action, /Resolve conflicting signals/);
});

test("empty evidence produces an honest explanation", () => {
  const view = buildOpportunityView({ lead: makeLead({ title: "" }), company: null, signals: [], facts: [], contacts: [], score: null, nowMs });
  assert.equal(view.opportunity.score, 0);
  assert.match(view.opportunity.recommendedAction, /Collect additional evidence/);
  assert.match(view.opportunity.title, /No scored evidence/);
});
