import assert from "node:assert/strict";
import test from "node:test";
import { enqueueJob, processQueueBatch, rescheduleDueJobs, type QueueBatch } from "../src/jobs";
import type { JobHandler } from "../src/jobs";
import type { QueueMessage } from "../src/config";
import type { JobKind } from "../src/types";
import { fakeQueue, MemoryStore, testConfig, testEnv } from "./helpers";
import type { FakeQueue } from "./helpers";

const nowMs = Date.parse("2026-01-31T12:00:00Z");
const tenantId = "00000000-0000-0000-0000-000000000001";
const leadId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";

const noopHandlers = (overrides: Partial<Record<JobKind, JobHandler>> = {}): Record<JobKind, JobHandler> => ({
  score_lead: async () => {},
  enrich_company: async () => {},
  collect: async () => {},
  ...overrides,
});

function makeBatch(body: unknown) {
  const counts = { ack: 0, retry: 0, retryAll: 0 };
  const batch: QueueBatch = {
    messages: [{ body, ack: () => { counts.ack += 1; }, retry: () => { counts.retry += 1; } }],
    retryAll: () => { counts.retryAll += 1; },
  };
  return { batch, counts };
}

test("enqueue is idempotent and sends one queue message", async () => {
  const env = testEnv();
  const queue = env.LEAD_QUEUE as unknown as FakeQueue;
  const store = new MemoryStore();
  const config = testConfig(env);
  const input = { tenantId, kind: "score_lead" as const, subjectId: leadId, idempotencyKey: "score:lead-1" };
  const first = await enqueueJob(env, store, config, input, nowMs);
  const second = await enqueueJob(env, store, config, input, nowMs);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.jobId, second.jobId);
  assert.equal(queue.sent.length, 1);
  assert.equal(store.jobs.size, 1);
});

test("successful handler completes job and acknowledges message", async () => {
  const env = testEnv();
  const store = new MemoryStore();
  const config = testConfig(env);
  const enqueued = await enqueueJob(env, store, config, { tenantId, kind: "score_lead", subjectId: leadId, idempotencyKey: "one" }, nowMs);
  const { batch, counts } = makeBatch({ jobId: enqueued.jobId, kind: "score_lead", tenantId, subjectId: leadId, attempt: 0 });
  await processQueueBatch(batch, env, store, config, noopHandlers(), nowMs);
  assert.equal(counts.ack, 1);
  assert.equal(store.jobs.get(enqueued.jobId)!.status, "completed");
  assert.ok(store.jobs.get(enqueued.jobId)!.completed_at);
});

test("handler failure schedules retry with backoff", async () => {
  const env = testEnv();
  const queue = env.LEAD_QUEUE as unknown as FakeQueue;
  const store = new MemoryStore();
  const config = testConfig(env);
  const enqueued = await enqueueJob(env, store, config, { tenantId, kind: "score_lead", subjectId: leadId, idempotencyKey: "retry" }, nowMs);
  queue.sent.length = 0;
  const { batch, counts } = makeBatch({ jobId: enqueued.jobId, kind: "score_lead", tenantId, subjectId: leadId, attempt: 0 });
  await processQueueBatch(batch, env, store, config, noopHandlers({
    score_lead: async () => { throw new Error("temporary failure"); },
  }), nowMs);
  const job = store.jobs.get(enqueued.jobId)!;
  assert.equal(job.status, "retry_scheduled");
  assert.equal(job.attempts, 1);
  assert.equal(job.next_run_at, new Date(nowMs + 60_000).toISOString());
  assert.match(job.last_error!, /temporary failure/);
  assert.equal(counts.ack, 1);
  assert.equal(queue.sent.length, 1);
  assert.equal(queue.sent[0]!.options?.delaySeconds, 60);
});

test("exhausted attempts move job to dead letter queue", async () => {
  const env = testEnv();
  const dlq = fakeQueue();
  env.DLQ_QUEUE = dlq as unknown as Queue<QueueMessage>;
  const store = new MemoryStore();
  const config = testConfig(env);
  const enqueued = await enqueueJob(env, store, config, { tenantId, kind: "enrich_company", subjectId: companyId, idempotencyKey: "dlq" }, nowMs);
  store.jobs.get(enqueued.jobId)!.attempts = config.maxRetryAttempts - 1;
  const { batch } = makeBatch({ jobId: enqueued.jobId, kind: "enrich_company", tenantId, subjectId: companyId, attempt: config.maxRetryAttempts - 1 });
  await processQueueBatch(batch, env, store, config, noopHandlers({
    enrich_company: async () => { throw new Error("permanent failure"); },
  }), nowMs);
  const job = store.jobs.get(enqueued.jobId)!;
  assert.equal(job.status, "dead_letter");
  assert.equal(job.next_run_at, null);
  assert.equal(dlq.sent.length, 1);
  assert.equal(dlq.sent[0]!.message.attempt, config.maxRetryAttempts);
});

test("invalid queue messages are acknowledged without state changes", async () => {
  const env = testEnv();
  const store = new MemoryStore();
  const config = testConfig(env);
  const { batch, counts } = makeBatch({ kind: "score_lead" });
  await processQueueBatch(batch, env, store, config, noopHandlers(), nowMs);
  assert.equal(counts.ack, 1);
  assert.equal(store.jobs.size, 0);
});

test("job/body mismatch is acknowledged without running handler", async () => {
  const env = testEnv();
  const store = new MemoryStore();
  const config = testConfig(env);
  const enqueued = await enqueueJob(env, store, config, { tenantId, kind: "score_lead", subjectId: leadId, idempotencyKey: "mismatch" }, nowMs);
  let handled = false;
  const { batch, counts } = makeBatch({ jobId: enqueued.jobId, kind: "score_lead", tenantId, subjectId: "33333333-3333-4333-8333-333333333333", attempt: 0 });
  await processQueueBatch(batch, env, store, config, noopHandlers({ score_lead: async () => { handled = true; } }), nowMs);
  assert.equal(handled, false);
  assert.equal(counts.ack, 1);
  assert.equal(store.jobs.get(enqueued.jobId)!.status, "pending");
});

test("only due retry jobs are rescheduled", () => {
  const due = {
    id: "due", tenant_id: tenantId, kind: "score_lead" as const, subject_id: leadId, status: "retry_scheduled" as const,
    attempts: 1, max_attempts: 3, idempotency_key: "due", next_run_at: new Date(nowMs - 1000).toISOString(),
    locked_until: null, last_error: null, payload: {}, created_at: "", updated_at: null, completed_at: null,
  };
  const future = { ...due, id: "future", next_run_at: new Date(nowMs + 60_000).toISOString() };
  const completed = { ...due, id: "completed", status: "completed" as const };
  const pending = { ...due, id: "pending", status: "pending" as const, next_run_at: null };
  const result = rescheduleDueJobs([due, future, completed, pending], nowMs);
  assert.deepEqual(result.map((job) => job.id), ["due", "pending"]);
});
