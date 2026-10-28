import type { Env } from "./config";
import { AppError } from "./validation";

export class DbError extends AppError {
  constructor(status: number, operation: string) {
    super(`database ${operation} failed`, status >= 500 ? 502 : 400, "database_error");
  }
}

export const enc = (value: string | number | boolean | null): string =>
  encodeURIComponent(String(value ?? ""));

export const tenantFilter = (tenantId: string): string => `tenant_id=eq.${enc(tenantId)}`;

export function withParams(path: string, params: Array<[string, string | number | null | undefined]>): string {
  const query = params
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== null && entry[1] !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${enc(value)}`);
  return query.length ? `${path}?${query.join("&")}` : path;
}

export async function dbRequest(
  env: Env,
  path: string,
  init: RequestInit & { prefer?: string } = {}
): Promise<Response> {
  const { prefer, headers, ...rest } = init;
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path.replace(/^\//, "")}`, {
    ...rest,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
      ...(headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(12_000),
  });
}

export async function dbJson<T>(env: Env, path: string, operation: string, init?: RequestInit & { prefer?: string }): Promise<T> {
  const response = await dbRequest(env, path, init);
  if (!response.ok) throw new DbError(response.status, operation);
  if (response.status === 204) return [] as T;
  return (await response.json()) as T;
}

export async function dbRpc<T>(env: Env, name: string, payload: Record<string, unknown>, operation = "call"): Promise<T> {
  return dbJson<T>(env, `rpc/${encodeURIComponent(name)}`, operation, { method: "POST", body: JSON.stringify(payload) });
}

export async function dbEmpty(env: Env, path: string, operation: string, init: RequestInit & { prefer?: string }): Promise<void> {
  const response = await dbRequest(env, path, init);
  if (!response.ok) throw new DbError(response.status, operation);
}
