import type { AppConfig, Env, QueueMessage } from "./config";
import { log, parseQueueMessage } from "./validation";
import type { Job, JobKind, JobStatus } from "./types";
import type { Store } from "./store";

export interface QueueBatch {
  messages: Array<{
    id?: number;
    body: unknown;
    ack(): void;
    retry(): void;
  }>;
  retryAll(): void;
}

export type JobHandler = (job: Job, context: { env: Env; store: Store; config: AppConfig }) => Promise<void>;

export async function enqueueJob(
  env: Env,
  store: Store,
  config: AppConfig,
  input: { tenantId: string; kind: JobKind; subjectId: string; idempotencyKey: string; payload?: Record<string, unknown> },
  nowMs = Date.now()
): Promise<{ jobId: string; created: boolean }> {
  const job: Omit<Job, "created_at" | "updated_at" | "completed_at"> = {
    id: crypto.randomUUID(),
    tenant_id: input.tenantId,
    kind: input.kind,
    subject_id: input.subjectId,
    status: "pending",
    attempts: 0,
    max_attempts: config.maxRetryAttempts,
    idempotency_key: input.idempotencyKey.slice(0, 240),
    next_run_at: null,
    locked_until: null,
    last_error: null,
    payload: input.payload ?? {},
  };
  const { job: storedJob, created } = await store.insertJob(input.tenantId, job);
  const effectiveJobId = storedJob.id;
  const message: QueueMessage = {
    jobId: effectiveJobId,
    kind: input.kind,
    tenantId: input.tenantId,
    subjectId: input.subjectId,
    attempt: 0,
  };
  if (!created) return { jobId: effectiveJobId, created: false };
  try {
    await env.LEAD_QUEUE.send(message);
  } catch (error) {
    await store.updateJob(input.tenantId, effectiveJobId, {
      status: "queue_failed",
      publish_status: "queue_failed",
      publish_error: error instanceof Error ? error.message.slice(0, 300) : "queue_send_failed",
      last_error: error instanceof Error ? error.name : "queue_send_failed",
    });
    throw error;
  }
  await store.updateJob(input.tenantId, effectiveJobId, {
    publish_status: "queue_sent",
    published_at: new Date(nowMs).toISOString(),
  });
  log("info", "job_enqueued", { jobId: effectiveJobId, kind: input.kind, created, tenant: input.tenantId });
  return { jobId: effectiveJobId, created };
}

const statusAfterFailure = (attempts: number, maxAttempts: number): JobStatus =>
  attempts >= maxAttempts ? "dead_letter" : "retry_scheduled";

export async function processQueueBatch(
  batch: QueueBatch,
  env: Env,
  store: Store,
  config: AppConfig,
  handlers: Record<JobKind, JobHandler>,
  nowMs = Date.now()
): Promise<void> {
  for (const message of batch.messages) {
    let parsed: QueueMessage;
    try {
      parsed = parseQueueMessage(message.body);
    } catch {
      message.ack();
      log("warn", "queue_message_rejected", { reason: "invalid shape" });
      continue;
    }
    const job = await store.getJob(parsed.tenantId, parsed.jobId);
    if (!job || job.kind !== parsed.kind || job.subject_id !== parsed.subjectId || job.tenant_id !== parsed.tenantId) {
      message.ack();
      log("warn", "queue_job_missing", { jobId: parsed.jobId });
      continue;
    }
    if (job.status === "completed" || job.status === "dead_letter") {
      message.ack();
      continue;
    }
    const nowIso = new Date(nowMs).toISOString();
    const lockUntil = new Date(nowMs + 120_000).toISOString();
    const claimed = await store.claimJob(parsed.tenantId, job.id, nowIso, lockUntil);
    if (!claimed) {
      message.ack();
      continue;
    }
    try {
      await handlers[job.kind](claimed, { env, store, config });
      await store.updateJob(claimed.tenant_id, claimed.id, {
        status: "completed",
        completed_at: new Date().toISOString(),
        locked_until: null,
        last_error: null,
      });
      message.ack();
      log("info", "job_completed", { jobId: job.id, kind: job.kind });
    } catch (error) {
      const attempts = claimed.attempts + 1;
      const status = statusAfterFailure(attempts, claimed.max_attempts);
      const retrySeconds = config.backoffSeconds[Math.min(attempts - 1, config.backoffSeconds.length - 1)] ?? 1800;
      const nextRunAt = status === "retry_scheduled" ? new Date(nowMs + retrySeconds * 1000).toISOString() : null;
      try {
        await store.updateJob(claimed.tenant_id, claimed.id, {
          status,
          attempts,
          next_run_at: nextRunAt,
          locked_until: null,
          last_error: error instanceof Error ? error.message.slice(0, 300) : "handler_failed",
        });
        message.ack();
        log("warn", "job_failed", { jobId: job.id, attempts, status, kind: job.kind });
        if (status === "dead_letter" && env.DLQ_QUEUE) {
          await env.DLQ_QUEUE.send({ ...parsed, attempt: attempts });
        } else if (status === "retry_scheduled") {
          await env.LEAD_QUEUE.send({ ...parsed, attempt: attempts }, { delaySeconds: retrySeconds });
        }
      } catch (updateError) {
        message.retry();
        log("error", "job_state_update_failed", { jobId: job.id, reason: updateError instanceof Error ? updateError.name : "unknown" });
      }
    }
  }
}

export function rescheduleDueJobs(jobs: Job[], nowMs: number): Job[] {
  return jobs.filter((job) => {
    if (job.status === "pending" || job.status === "queue_failed") return true;
    if (job.status !== "retry_scheduled" || !job.next_run_at) return false;
    return Date.parse(job.next_run_at) <= nowMs && (!job.locked_until || Date.parse(job.locked_until) <= nowMs);
  });
}
