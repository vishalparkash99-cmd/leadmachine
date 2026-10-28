import assert from "node:assert/strict";
import test from "node:test";
import {
  boundedInt, boundedString, enumValue, isoDate, parseQueueMessage, readJson,
  safeErrorMessage, safeExternalUrl, ValidationError,
} from "../src/validation";
import { testConfig, testEnv } from "./helpers";

const config = testConfig();
const uuid = "11111111-1111-4111-8111-111111111111";

test("safeExternalUrl permits public http(s) URLs", () => {
  assert.equal(safeExternalUrl("https://acme.example/jobs/1?utm=1#section", config), "https://acme.example/jobs/1?utm=1");
  assert.equal(safeExternalUrl("http://acme.example", config), "http://acme.example/");
});

test("safeExternalUrl blocks non-http schemes, credentials and odd ports", () => {
  assert.throws(() => safeExternalUrl("javascript:alert(1)", config), ValidationError);
  assert.throws(() => safeExternalUrl("file:///etc/passwd", config), ValidationError);
  assert.throws(() => safeExternalUrl("https://user:pass@acme.example", config), ValidationError);
  assert.throws(() => safeExternalUrl("https://acme.example:8443", config), ValidationError);
});

test("safeExternalUrl blocks localhost, private and metadata hosts", () => {
  for (const url of [
    "http://localhost:8787", "http://service.internal", "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal", "http://127.0.0.1", "http://10.0.0.5", "http://192.168.1.1",
    "http://172.16.0.1", "http://100.64.0.1", "http://[::1]", "http://[::ffff:127.0.0.1]",
  ]) {
    assert.throws(() => safeExternalUrl(url, config), ValidationError, url);
  }
});

test("enrichment host allowlist is enforced", () => {
  const restricted = testConfig(testEnv({ ENRICHMENT_CONFIG: JSON.stringify({ enabled: true, allowedHosts: ["acme.example"] }) }));
  assert.ok(safeExternalUrl("https://jobs.acme.example/page", restricted));
  assert.throws(() => safeExternalUrl("https://other.example/page", restricted), ValidationError);
});

test("bounded inputs reject malformed values", () => {
  assert.equal(boundedString("  hi  ", "field", 10), "hi");
  assert.throws(() => boundedString(5, "field", 10), ValidationError);
  assert.throws(() => boundedString("toolong", "field", 3), ValidationError);
  assert.equal(boundedInt("42", "limit", 1, 100, 50), 42);
  assert.equal(boundedInt(null, "limit", 1, 100, 50), 50);
  assert.throws(() => boundedInt("4.2", "limit", 1, 100, 50), ValidationError);
  assert.throws(() => boundedInt("101", "limit", 1, 100, 50), ValidationError);
  assert.equal(enumValue("hot", "label", ["hot", "warm"] as const), "hot");
  assert.throws(() => enumValue("bad", "label", ["hot", "warm"] as const), ValidationError);
  assert.equal(isoDate("2026-01-31", "date"), "2026-01-31");
  assert.throws(() => isoDate("2026-02-30", "date"), ValidationError);
});

test("readJson enforces object body and size limit", async () => {
  const body = JSON.stringify({ token: "abc" });
  const request = new Request("https://example.com/login", { method: "POST", body });
  assert.deepEqual(await readJson(request, 1000), { token: "abc" });

  const huge = "x".repeat(101);
  const tooLarge = new Request("https://example.com/login", { method: "POST", body: huge });
  await assert.rejects(() => readJson(tooLarge, 100), ValidationError);

  const arrayBody = new Request("https://example.com/login", { method: "POST", body: "[]" });
  await assert.rejects(() => readJson(arrayBody, 100), ValidationError);
});

test("queue messages require complete validated identity", () => {
  const valid = parseQueueMessage({ jobId: uuid, tenantId: uuid, subjectId: uuid, kind: "score_lead", attempt: 0 });
  assert.deepEqual(valid, { jobId: uuid, tenantId: uuid, subjectId: uuid, kind: "score_lead", attempt: 0 });
  assert.throws(() => parseQueueMessage({ jobId: "bad", tenantId: uuid, subjectId: uuid, kind: "score_lead" }), ValidationError);
  assert.throws(() => parseQueueMessage({ jobId: uuid, tenantId: uuid, subjectId: uuid, kind: "unknown" }), ValidationError);
  assert.throws(() => parseQueueMessage({ jobId: uuid, tenantId: uuid, subjectId: uuid, kind: "score_lead", attempt: 99 }), ValidationError);
});

test("unexpected errors are not leaked to clients", () => {
  assert.deepEqual(safeErrorMessage(new Error("secret database password")), { status: 500, code: "internal_error", message: "internal server error" });
  assert.deepEqual(safeErrorMessage(new ValidationError("bad input")), { status: 400, code: "invalid_request", message: "bad input" });
});
