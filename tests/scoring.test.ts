import assert from "node:assert/strict";
import test from "node:test";
import { labelForScore, scoreOpportunity, type ScoringSignal } from "../src/scoring";
import { testConfig } from "./helpers";

const config = testConfig();
const nowMs = Date.parse("2026-01-31T12:00:00Z");

const signal = (overrides: Partial<ScoringSignal> = {}): ScoringSignal => ({
  source: "Remotive",
  sourceUrl: "https://remotive.com/jobs/1",
  snippet: "We are looking for an agency to build our platform",
  title: "Senior AI Engineer",
  category: "external_service_provider",
  intentLevel: "high",
  confidence: 0.9,
  verificationStatus: "publicly_listed",
  publishedAt: "2026-01-30T12:00:00Z",
  discoveredAt: "2026-01-30T12:00:00Z",
  kind: "external_service",
  ...overrides,
});

const score = (signals: ScoringSignal[], overrides = {}) => scoreOpportunity({
  signals,
  services: config.services,
  targetIndustries: config.targetIndustries,
  config: config.scoring,
  nowMs,
  ...overrides,
});

test("no evidence produces zero score and cold label", () => {
  const result = score([]);
  assert.equal(result.score, 0);
  assert.equal(result.label, "cold");
  assert.equal(result.confidence, "unknown");
  assert.equal(result.breakdown.reduce((sum, item) => sum + item.awarded, 0), 0);
});

test("weights sum to 100 and every dimension stays within its weight", () => {
  const result = score([signal()], {
    company: { industry: "fintech", technologyFocus: ["AI"], verificationStatus: "verified" },
    contact: { email: "cto@acme.example", emailStatus: "verified" },
  });
  const weights = result.breakdown.reduce((sum, item) => sum + item.weight, 0);
  assert.equal(weights, 100);
  for (const dimension of result.breakdown) assert.ok(dimension.awarded <= dimension.weight);
  assert.equal(result.breakdown.reduce((sum, item) => sum + item.awarded, 0), result.score);
  for (const dimension of result.breakdown) {
    assert.equal(dimension.reasons.reduce((sum, reason) => sum + reason.points, 0), dimension.awarded);
  }
});

test("buying intent separates high, medium and low evidence", () => {
  const high = score([signal()]);
  const medium = score([signal({ intentLevel: "medium", category: "recently_funded", kind: "funding" })]);
  const low = score([signal({ intentLevel: "low", category: "technical_hiring", kind: "hiring" })]);
  const dimension = (result: typeof high, name: string) => result.breakdown.find((item) => item.dimension === name)!.awarded;
  assert.ok(dimension(high, "buyingIntent") >= 20);
  assert.ok(dimension(medium, "buyingIntent") < dimension(high, "buyingIntent"));
  assert.ok(dimension(low, "buyingIntent") < dimension(medium, "buyingIntent"));
  assert.match(high.breakdown[0]!.reasons[0]!.label, /Intent level high/);
});

test("salary is not counted as project budget", () => {
  const withBudget = score([signal({
    kind: "budget", intentLevel: "unknown", extractedBudgetUsd: 50000, snippet: "Project budget: $50,000 for the engagement",
  })]);
  const withSalary = score([signal({
    kind: "hiring", intentLevel: "unknown", isCompensation: true, snippet: "Salary: $150,000/year",
  })]);
  const dimension = (result: typeof withBudget) => result.breakdown.find((item) => item.dimension === "budgetIndicators")!.awarded;
  assert.ok(dimension(withBudget) > 0);
  assert.equal(dimension(withSalary), 0);
  assert.ok(withSalary.conflicts.some((entry) => entry.includes("Compensation")));
});

test("old signals lose freshness and urgency value", () => {
  const fresh = score([signal()]);
  const old = score([signal({ publishedAt: "2024-01-01T00:00:00Z", discoveredAt: "2024-01-01T00:00:00Z" })]);
  const value = (result: typeof fresh, name: string) => result.breakdown.find((item) => item.dimension === name)!.awarded;
  assert.ok(value(fresh, "signalFreshness") > value(old, "signalFreshness"));
  assert.ok(value(fresh, "urgency") >= value(old, "urgency"));
});

test("conflicting intent levels are recorded and capped at medium", () => {
  const result = score([
    signal(),
    signal({ intentLevel: "low", category: "general_industry_relevance", kind: "general", source: "Jobicy" }),
  ]);
  assert.ok(result.conflicts.some((entry) => entry.includes("conflict")));
  assert.match(result.breakdown[0]!.reasons[0]!.label, /Intent level medium/);
});

test("missing information never awards points", () => {
  const result = score([signal({ publishedAt: null, discoveredAt: "2026-01-30T12:00:00Z" })]);
  const contact = result.breakdown.find((item) => item.dimension === "contactAvailability")!;
  const fit = result.breakdown.find((item) => item.dimension === "companyFit")!;
  assert.equal(contact.awarded, 0);
  assert.equal(fit.awarded, 0);
});

test("unverified AI evidence is weighted below public source evidence", () => {
  const publicSignal = score([signal({ snippet: "AI engineering", category: "technical_hiring", intentLevel: "low", kind: "hiring" })]);
  const aiSignal = score([signal({ snippet: "AI engineering", category: "technical_hiring", intentLevel: "low", kind: "hiring", verificationStatus: "ai_generated" })]);
  const value = (result: typeof publicSignal) => result.breakdown.find((item) => item.dimension === "buyingIntent")!.awarded;
  assert.ok(value(publicSignal) > value(aiSignal));
});

test("score labels follow configurable thresholds", () => {
  assert.equal(labelForScore(75, config.scoring.thresholds), "hot");
  assert.equal(labelForScore(74, config.scoring.thresholds), "warm");
  assert.equal(labelForScore(45, config.scoring.thresholds), "warm");
  assert.equal(labelForScore(44, config.scoring.thresholds), "cold");
});
