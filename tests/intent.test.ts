import assert from "node:assert/strict";
import test from "node:test";
import { classifyIntent, mergeAiIntent } from "../src/intent";

test("explicit agency request is high intent with supporting snippet", () => {
  const result = classifyIntent({ title: "Partnerships", description: "We are looking for an external development agency to build our platform." });
  assert.equal(result.level, "high");
  assert.equal(result.category, "external_service_provider");
  assert.ok(result.evidence.length > 0);
  assert.match(result.evidence[0]!.snippet, /external development agency/);
});

test("RFP language is high intent", () => {
  const result = classifyIntent({ title: "Vendor required", description: "We issued an RFP for a blockchain implementation partner." });
  assert.equal(result.level, "high");
  assert.equal(result.category, "rfp_or_project_requirement");
});

test("hiring alone is never high intent", () => {
  const hiring = classifyIntent({ title: "Senior AI Engineer", description: "We are hiring senior AI engineers in Berlin." });
  assert.notEqual(hiring.level, "high");
  assert.equal(hiring.category, "technical_hiring");
  const multiple = classifyIntent({ title: "Engineers", description: "We are hiring for multiple roles across engineering and data." });
  assert.equal(multiple.level, "medium");
});

test("funding and product launch are medium intent", () => {
  const funding = classifyIntent({ title: "News", description: "The company raised a $12M Series A to expand its platform." });
  assert.equal(funding.level, "medium");
  assert.equal(funding.category, "recently_funded");
  const launch = classifyIntent({ title: "News", description: "Today we are launching a new AI product for fintech teams." });
  assert.equal(launch.level, "medium");
  assert.equal(launch.category, "product_launch");
});

test("general keyword relevance is low intent", () => {
  const result = classifyIntent({ title: "Business update", description: "We use automation and fintech tooling internally." });
  assert.equal(result.level, "low");
  assert.equal(result.category, "general_industry_relevance");
});

test("no evidence is unknown with zero confidence", () => {
  const result = classifyIntent({ title: "Lunch", description: "Team lunch on Friday." });
  assert.equal(result.level, "unknown");
  assert.equal(result.confidence, 0);
  assert.deepEqual(result.evidence, []);
});

test("AI suggestion is rejected when snippet is not in source text", () => {
  const base = classifyIntent({ title: "Engineer", description: "We are hiring one engineer." });
  const merged = mergeAiIntent(base, {
    level: "medium", category: "team_expansion", rationale: "expanding", evidence: ["we plan to expand the engineering team to 50"],
  }, "We are hiring one engineer.");
  assert.equal(merged.used, false);
  assert.equal(merged.result.level, base.level);
});

test("AI suggestion can only upgrade one level with validated evidence", () => {
  const base = classifyIntent({ title: "Engineer", description: "We are hiring one engineer." });
  const merged = mergeAiIntent(base, {
    level: "high", category: "implementation_partner", rationale: "partner", evidence: ["we are looking for an implementation partner"],
  }, "We are hiring one engineer. We are looking for an implementation partner.");
  assert.equal(merged.used, true);
  assert.equal(merged.result.level, "high");
  assert.ok(merged.result.evidence.some((item) => item.verificationStatus === "ai_generated"));
});
