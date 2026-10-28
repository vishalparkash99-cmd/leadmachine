import assert from "node:assert/strict";
import test from "node:test";
import { authenticate, issueSession, legacyPrincipal, loginWithToken, sha256Hex, verifySession } from "../src/auth";
import { testConfig, testEnv, MemoryStore } from "./helpers";

const nowMs = Date.parse("2026-01-31T12:00:00Z");
const principal = { userId: "00000000-0000-0000-0000-000000000002", tenantId: "00000000-0000-0000-0000-000000000001", role: "admin" as const };

test("issued session verifies with the original principal", async () => {
  const env = testEnv();
  const token = await issueSession(env, principal, nowMs);
  const verified = await verifySession(env, token, nowMs);
  assert.equal(verified.userId, principal.userId);
  assert.equal(verified.tenantId, principal.tenantId);
  assert.equal(verified.role, "admin");
  assert.equal(verified.legacy, false);
});

test("tampered session is rejected", async () => {
  const env = testEnv();
  const token = await issueSession(env, principal, nowMs);
  const parts = token.split(".");
  const payload = JSON.parse(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  payload.role = "member";
  const changed = btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await assert.rejects(() => verifySession(env, `${parts[0]}.${changed}.${parts[2]}`, nowMs));
});

test("expired session is rejected", async () => {
  const env = testEnv();
  const token = await issueSession(env, principal, nowMs - 13 * 60 * 60_000);
  await assert.rejects(() => verifySession(env, token, nowMs));
});

test("legacy admin token maps to bootstrap tenant", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const request = new Request("https://example.com/api/stats", { headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` } });
  const authenticated = await authenticate(request, env, config, nowMs);
  assert.deepEqual(authenticated, { ...legacyPrincipal(config), legacy: true });
});

test("login exchanges legacy token for a signed session", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const result = await loginWithToken(env, config, env.ADMIN_TOKEN, new MemoryStore(), nowMs);
  assert.ok(result);
  assert.equal(result!.principal.legacy, false);
  assert.equal((await verifySession(env, result!.token, nowMs)).tenantId, principal.tenantId);
});

test("db-backed token resolves to its own tenant", async () => {
  const env = testEnv();
  const config = testConfig(env);
  const store = new MemoryStore();
  const hash = await sha256Hex("user-token");
  store.users.set(hash, { userId: "33333333-3333-4333-8333-333333333333", tenantId: "44444444-4444-4444-8444-444444444444", role: "member" });
  const result = await loginWithToken(env, config, "user-token", store, nowMs);
  assert.ok(result);
  assert.equal(result!.principal.tenantId, "44444444-4444-4444-8444-444444444444");
  assert.equal(result!.principal.role, "member");
});

test("unknown token does not log in", async () => {
  const env = testEnv();
  assert.equal(await loginWithToken(env, testConfig(env), "unknown", new MemoryStore(), nowMs), null);
});
