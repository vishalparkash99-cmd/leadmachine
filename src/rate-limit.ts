import type { Env } from "./config";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
}

export interface RateLimiter {
  check(key: string, limit: number, windowMs: number, nowMs?: number): Promise<RateLimitResult>;
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  async check(key: string, limit: number, windowMs: number, nowMs = Date.now()): Promise<RateLimitResult> {
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= nowMs) {
      this.buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
      return { allowed: true, remaining: limit - 1, retryAfter: 0 };
    }
    current.count += 1;
    const allowed = current.count <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - current.count),
      retryAfter: allowed ? 0 : Math.ceil((current.resetAt - nowMs) / 1000),
    };
  }
}

export class KvRateLimiter implements RateLimiter {
  constructor(private readonly kv: KVNamespace) {}

  async check(key: string, limit: number, windowMs: number, nowMs = Date.now()): Promise<RateLimitResult> {
    const bucket = Math.floor(nowMs / windowMs);
    const resetAt = (bucket + 1) * windowMs;
    const kvKey = `rl:${key}:${bucket}`;
    const current = Number((await this.kv.get(kvKey)) ?? 0) + 1;
    await this.kv.put(kvKey, String(current), { expirationTtl: Math.ceil(windowMs / 1000) + 60 });
    const allowed = current <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - current),
      retryAfter: allowed ? 0 : Math.ceil((resetAt - nowMs) / 1000),
    };
  }
}

export function getRateLimiter(env: Env): RateLimiter {
  return env.RATE_LIMIT_KV ? new KvRateLimiter(env.RATE_LIMIT_KV) : new MemoryRateLimiter();
}

export function clientKey(req: Request): string {
  return req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}
