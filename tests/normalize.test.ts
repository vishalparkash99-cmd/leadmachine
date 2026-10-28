import assert from "node:assert/strict";
import test from "node:test";
import { chooseCanonicalFields, domainFromEmail, domainFromUrl, isPersonalEmailDomain, isSourceHost, matchCompany, normalizeCompanyName, normalizeDomain } from "../src/normalize";
import type { CompanyMatchCandidate } from "../src/normalize";

const candidate = (overrides: Partial<CompanyMatchCandidate> = {}): CompanyMatchCandidate => ({
  id: "22222222-2222-4222-8222-222222222222",
  name: "Acme Labs Inc",
  normalized_name: "acme labs",
  canonical_domain: "acme.example",
  official_website: "https://acme.example",
  ...overrides,
});

test("domains normalize consistently", () => {
  assert.equal(normalizeDomain("HTTPS://WWW.Acme.Example/path?q=1"), "acme.example");
  assert.equal(normalizeDomain("acme.example."), "acme.example");
  assert.equal(normalizeDomain("not a domain"), null);
  assert.equal(normalizeDomain("localhost"), null);
});

test("source hosts and personal email domains are excluded", () => {
  assert.equal(isSourceHost(normalizeDomain("https://remotive.com/jobs/1")), true);
  assert.equal(domainFromUrl("https://remotive.com/jobs/1"), null);
  assert.equal(domainFromUrl("https://acme.example/jobs/1"), "acme.example");
  assert.equal(domainFromEmail("cto@gmail.com"), null);
  assert.equal(isPersonalEmailDomain(normalizeDomain("gmail.com")), true);
  assert.equal(domainFromEmail("cto@acme.example"), "acme.example");
});

test("company names normalize legal suffixes and punctuation", () => {
  assert.equal(normalizeCompanyName("Acme Labs, Inc."), "acme labs");
  assert.equal(normalizeCompanyName("ACME—Labs GmbH"), "acme labs");
  assert.equal(normalizeCompanyName(""), null);
});

test("matching canonical domains is preferred", () => {
  const result = matchCompany({ normalized_name: "other corp", canonical_domain: "ACME.EXAMPLE" }, candidate());
  assert.equal(result.matched, true);
  assert.equal(result.method, "domain");
  assert.ok(result.confidence >= 0.95);
});

test("different domains prevent name-based merge", () => {
  const result = matchCompany({ normalized_name: "acme labs", canonical_domain: "different.example" }, candidate());
  assert.equal(result.matched, false);
  assert.match(result.rationale, /different canonical domains/);
});

test("name match requires no conflicting domain", () => {
  const result = matchCompany({ normalized_name: "acme labs", canonical_domain: null }, candidate({ canonical_domain: null, official_website: null }));
  assert.equal(result.matched, true);
  assert.equal(result.method, "name");
});

test("fuzzy match only handles token order with no domains", () => {
  const result = matchCompany({ normalized_name: "labs acme", canonical_domain: null }, candidate({ canonical_domain: null, official_website: null }));
  assert.equal(result.matched, true);
  assert.equal(result.method, "fuzzy");
  const similar = matchCompany({ normalized_name: "acme labs two", canonical_domain: null }, candidate({ canonical_domain: null, official_website: null }));
  assert.equal(similar.matched, false);
});

test("canonical field selection never loses information", () => {
  const existing: { canonical_domain: string | null; official_website: string | null; description: string } = { canonical_domain: null, official_website: null, description: "short" };
  const incoming = { canonical_domain: "acme.example", official_website: "https://acme.example", description: "A longer verified description" };
  assert.deepEqual(chooseCanonicalFields(existing, incoming), incoming);
});
