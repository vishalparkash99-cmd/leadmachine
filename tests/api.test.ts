import assert from "node:assert/strict";
import test from "node:test";
import { NullAiClient } from "../src/ai";
import { handleRequest } from "../src/index";
import { MemoryRateLimiter } from "../src/rate-limit";
import { fakeQueue, makeLead, MemoryStore, testConfig, testEnv } from "./helpers";
import type { AppConfig, Env } from "../src/config";

const authHeaders = { Authorization: "Bearer test-admin-token" };

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

async function call(
  store: MemoryStore,
  env: Env,
  config: AppConfig,
  path: string,
  options: RequestOptions = {},
  limiter = new MemoryRateLimiter()
): Promise<{ response: Response; json: Record<string, unknown> }> {
  const response = await handleRequest(
    new Request(`https://leadmachine.example${path}`, {
      method: options.method ?? "GET",
      headers: {
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...authHeaders,
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
    env,
    { store, config, limiter, ai: new NullAiClient(), nowMs: Date.parse("2026-01-31T12:00:00Z") }
  );
  const text = await response.text();
  return { response, json: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

test("health endpoint is public and returns version", async () => {
  const env = testEnv();
  const { response, json } = await call(new MemoryStore(), env, testConfig(env), "/api/health", { headers: { Authorization: "" } });
  assert.equal(response.status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.version, "0.2.0");
});

test("protected endpoints require authentication", async () => {
  const env = testEnv();
  const { response, json } = await call(new MemoryStore(), env, testConfig(env), "/api/stats", { headers: { Authorization: "" } });
  assert.equal(response.status, 401);
  assert.equal(json.code, "unauthorized");
});

test("unexpected origins are rejected before authentication", async () => {
  const env = testEnv();
  const { response } = await call(new MemoryStore(), env, testConfig(env), "/api/stats", { headers: { Origin: "https://evil.example" } });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "null");
});

test("allowed origin receives permissive CORS headers", async () => {
  const env = testEnv({ ALLOWED_ORIGINS: "https://app.example" });
  const config = testConfig(env);
  const { response } = await call(new MemoryStore(), env, config, "/api/stats", { headers: { Origin: "https://app.example" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://app.example");
  assert.equal(response.headers.get("Vary"), "Origin");
});

test("login issues a working session and legacy header warns on old tokens", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore();
  const login = await call(store, env, config, "/api/auth/login", {
    method: "POST", body: { token: env.ADMIN_TOKEN }, headers: { Authorization: "" },
  });
  assert.equal(login.response.status, 200);
  const token = login.json.token as string;
  assert.ok(token.startsWith("v1."));

  const me = await call(store, env, config, "/api/auth/me", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(me.response.status, 200);
  assert.equal((me.json.principal as Record<string, unknown>).legacy, false);
  assert.equal(me.response.headers.get("X-Deprecated-Auth"), null);

  const legacy = await call(store, env, config, "/api/auth/me");
  assert.equal(legacy.response.status, 200);
  assert.match(legacy.response.headers.get("X-Deprecated-Auth") ?? "", /use \/api\/auth\/login/);
});

test("lead listing filters by intent and email, and rejects invalid limits", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore([
    makeLead({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", intent_level: "high", email: "cto@acme.example", score: 80, label: "hot" }),
    makeLead({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", intent_level: "low", email: null, score: 20, label: "cold" }),
  ]);
  const filtered = await call(store, env, config, "/api/leads?intent=high&has_email=1");
  assert.equal(filtered.response.status, 200);
  const rows = filtered.json as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

  const invalid = await call(store, env, config, "/api/leads?limit=999");
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.json.code, "invalid_request");
});

test("lead detail is evidence-first and does not confirm buying intent", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const store = new MemoryStore([
    makeLead({ id, intent_level: "high", intent_category: "external_service_provider" }),
  ]);
  const detail = await call(store, env, config, `/api/leads/${id}`);
  assert.equal(detail.response.status, 200);
  assert.equal((detail.json.opportunity as Record<string, unknown>).intent && ((detail.json.opportunity as Record<string, unknown>).intent as Record<string, unknown>).confirmed, false);
  assert.ok(Array.isArray(detail.json.evidence));
  assert.ok(Array.isArray(detail.json.scoreBreakdown));
});

test("another tenant's lead is not readable", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const store = new MemoryStore([
    makeLead({ id, tenant_id: "44444444-4444-4444-8444-444444444444" }),
  ]);
  const detail = await call(store, env, config, `/api/leads/${id}`);
  assert.equal(detail.response.status, 404);
  const patch = await call(store, env, config, `/api/leads/${id}`, { method: "PATCH", body: { status: "contacted" } });
  assert.equal(patch.response.status, 404);
});

test("lead patch validates status and records activity", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const id = "11111111-1111-4111-8111-111111111111";
  const store = new MemoryStore([makeLead({ id })]);
  const patched = await call(store, env, config, `/api/leads/${id}`, { method: "PATCH", body: { status: "contacted", notes: "called" } });
  assert.equal(patched.response.status, 200);
  assert.equal((patched.json as Record<string, unknown>).status, "contacted");
  assert.equal(store.activities.at(-1)!.type, "lead_updated");
  const invalid = await call(store, env, config, `/api/leads/${id}`, { method: "PATCH", body: { status: "bogus" } });
  assert.equal(invalid.response.status, 400);
});

test("negative feedback records outcome and queues a rescore", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const queue = env.LEAD_QUEUE as unknown as ReturnType<typeof fakeQueue>;
  const id = "11111111-1111-4111-8111-111111111111";
  const store = new MemoryStore([makeLead({ id })]);
  const feedback = await call(store, env, config, `/api/leads/${id}/feedback`, {
    method: "POST", body: { feedback_type: "irrelevant", note: "already have a vendor" },
  });
  assert.equal(feedback.response.status, 201);
  assert.equal(store.feedback.length, 1);
  assert.equal(queue.sent.length, 1);
  assert.equal(queue.sent[0]!.message.kind, "score_lead");
  const invalid = await call(store, env, config, `/api/leads/${id}/feedback`, { method: "POST", body: { feedback_type: "bogus" } });
  assert.equal(invalid.response.status, 400);
});

test("reprocess creates jobs and jobs endpoint lists them", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore([makeLead(), makeLead({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" })]);
  const limiter = new MemoryRateLimiter();
  const reprocess = await call(store, env, config, "/api/reprocess", { method: "POST" }, limiter);
  assert.equal(reprocess.response.status, 200);
  assert.equal(reprocess.json.queued, 2);
  const jobs = await call(store, env, config, "/api/jobs?limit=10");
  assert.equal(jobs.response.status, 200);
  assert.equal((jobs.json as unknown as unknown[]).length, 2);
});

test("privacy requests require an email or domain", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore();
  const invalid = await call(store, env, config, "/api/privacy/requests", { method: "POST", body: { reason: "remove me" } });
  assert.equal(invalid.response.status, 400);
  const valid = await call(store, env, config, "/api/privacy/requests", {
    method: "POST", body: { email: "person@example.com", reason: "remove me" },
  });
  assert.equal(valid.response.status, 201);
  assert.equal(store.privacyRequests.length, 1);
});

test("login is rate limited", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore();
  const limiter = new MemoryRateLimiter();
  for (let i = 0; i < 10; i += 1) {
    await call(store, env, config, "/api/auth/login", { method: "POST", body: { token: "bad" }, headers: { Authorization: "" } }, limiter);
  }
  const blocked = await call(store, env, config, "/api/auth/login", {
    method: "POST", body: { token: env.ADMIN_TOKEN }, headers: { Authorization: "" },
  }, limiter);
  assert.equal(blocked.response.status, 429);
  assert.equal(blocked.json.code, "rate_limited");
});
