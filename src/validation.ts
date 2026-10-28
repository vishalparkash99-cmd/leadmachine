import type { AppConfig, QueueMessage } from "./config";

export class AppError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 400, "invalid_request", details);
  }
}

export class AuthError extends AppError {
  constructor(message = "unauthorized") {
    super(message, 401, "unauthorized");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "forbidden") {
    super(message, 403, "forbidden");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "not found") {
    super(message, 404, "not_found");
  }
}

export class UpstreamError extends AppError {
  constructor(message = "upstream unavailable") {
    super(message, 502, "upstream_error");
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_RE.test(value);

export function requireUuid(value: unknown, field: string): string {
  if (!isUuid(value)) throw new ValidationError(`${field} must be a UUID`);
  return value;
}

export function boundedString(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new ValidationError(`${field} is required`);
    return null;
  }
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  if (value.length > max) throw new ValidationError(`${field} is too long`);
  return value.trim();
}

export function boundedInt(value: unknown, field: string, min: number, max: number, fallback: number): number;
export function boundedInt(value: unknown, field: string, min: number, max: number, fallback?: number | null): number | null;
export function boundedInt(value: unknown, field: string, min: number, max: number, fallback?: number | null): number | null {
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    throw new ValidationError(`${field} is required`);
  }
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  if (!/^-?\d+$/.test(text)) throw new ValidationError(`${field} must be an integer`);
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < min || num > max) throw new ValidationError(`${field} is out of range`);
  return num;
}

export function enumValue<T extends string>(value: unknown, field: string, allowed: readonly T[], required = false): T | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new ValidationError(`${field} is required`);
    return null;
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new ValidationError(`${field} is invalid`);
  return value as T;
}

export function isoDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ValidationError(`${field} must be YYYY-MM-DD`);
  const time = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw new ValidationError(`${field} is not a valid date`);
  }
  return value;
}

export async function readJson(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new ValidationError("request body too large");
  const body = req.body;
  if (!body) return {};
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ValidationError("request body too large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(merged)) as unknown;
  } catch {
    throw new ValidationError("invalid JSON body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function blockedIpv4(host: string): boolean {
  const parts = host.split(".").map((p) => Number(p));
  if (parts.some((p) => p > 255)) return true;
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 168 || b === 0)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function blockedIpv6(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
  const decimalMapped = h.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (decimalMapped) return blockedIpv4(decimalMapped[1] ?? "");
  const hexMapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const high = parseInt(hexMapped[1] ?? "0", 16);
    const low = parseInt(hexMapped[2] ?? "0", 16);
    return blockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return false;
}

export function safeExternalUrl(raw: unknown, config: AppConfig): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ValidationError("url is required");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ValidationError("url is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError("url scheme is not allowed");
  if (url.username || url.password) throw new ValidationError("url credentials are not allowed");
  if (url.port && url.port !== "80" && url.port !== "443") throw new ValidationError("url port is not allowed");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) throw new ValidationError("url host is invalid");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ValidationError("url host is not allowed");
  }
  if (/metadata\.google\.internal|metadata\.goog|instance-data/i.test(host)) throw new ValidationError("url host is not allowed");
  if (isIpv4(host) ? blockedIpv4(host) : blockedIpv6(host)) throw new ValidationError("url host is not allowed");
  if (config.enrichment.allowedHosts.length) {
    const allowed = config.enrichment.allowedHosts.some((h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`));
    if (!allowed) throw new ValidationError("url host is not in the allowlist");
  }
  url.hash = "";
  return url.toString();
}

export async function fetchExternalText(rawUrl: string, config: AppConfig): Promise<{ url: string; text: string }> {
  const url = safeExternalUrl(rawUrl, config);
  const response = await fetch(url, {
    redirect: "manual",
    headers: { "User-Agent": "leadmachine-public-research/0.2", Accept: "text/html,application/json" },
    signal: AbortSignal.timeout(config.enrichment.timeoutMs),
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) throw new UpstreamError("redirect without location");
    safeExternalUrl(new URL(location, url).toString(), config);
    throw new UpstreamError("redirects are not followed");
  }
  if (!response.ok) throw new UpstreamError(`source returned ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html|application\/json|text\/plain/i.test(contentType)) throw new UpstreamError("unsupported content type");
  const reader = response.body?.getReader();
  if (!reader) throw new UpstreamError("empty response");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > config.enrichment.maxFetchBytes) {
      await reader.cancel();
      throw new UpstreamError("response too large");
    }
    text += decoder.decode(value, { stream: true });
  }
  return { url, text };
}

export function parseQueueMessage(body: unknown): QueueMessage {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ValidationError("queue message must be an object");
  const b = body as Record<string, unknown>;
  const kind = enumValue(b.kind, "kind", ["score_lead", "enrich_company", "collect"] as const, true)!;
  if (!isUuid(b.jobId)) throw new ValidationError("jobId must be a UUID");
  if (!isUuid(b.tenantId)) throw new ValidationError("tenantId must be a UUID");
  if (!isUuid(b.subjectId)) throw new ValidationError("subjectId must be a UUID");
  const attempt = boundedInt(b.attempt, "attempt", 0, 10, 0);
  return { jobId: b.jobId, tenantId: b.tenantId, subjectId: b.subjectId, kind, attempt };
}

function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (/token|secret|password|authorization|api[-_]?key|email/i.test(key)) continue;
    output[key] = value;
  }
  return output;
}

export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
  const entry = JSON.stringify({ ts: new Date().toISOString(), level, event, ...redact(fields) });
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}

export function safeErrorMessage(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof AppError) return { status: error.status, code: error.code, message: error.message };
  log("error", "unexpected_error", { name: error instanceof Error ? error.name : "unknown" });
  return { status: 500, code: "internal_error", message: "internal server error" };
}
