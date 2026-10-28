import { BOOTSTRAP_TENANT_ID, BOOTSTRAP_USER_ID, type AppConfig, type Env } from "./config";
import type { Principal } from "./types";
import { AuthError } from "./validation";

interface SessionPayload {
  v: 1;
  sub: string;
  tid: string;
  role: "admin" | "member";
  iat: number;
  exp: number;
  jti: string;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const base64UrlToBytes = (text: string): Uint8Array => {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const uuidLike = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);

export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
};

const hmacKey = async (env: Env): Promise<CryptoKey> => {
  const secret = env.SESSION_SECRET || env.ADMIN_TOKEN;
  if (!secret) throw new Error("missing session secret");
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
};

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export async function issueSession(
  env: Env,
  principal: Pick<Principal, "userId" | "tenantId" | "role">,
  nowMs = Date.now()
): Promise<string> {
  const payload: SessionPayload = {
    v: 1,
    sub: principal.userId,
    tid: principal.tenantId,
    role: principal.role,
    iat: nowMs,
    exp: nowMs + SESSION_TTL_MS,
    jti: crypto.randomUUID(),
  };
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(`v1.${encoded}`));
  return `v1.${encoded}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

export async function verifySession(env: Env, token: string, nowMs = Date.now()): Promise<Principal> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) throw new AuthError();
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(env),
    base64UrlToBytes(parts[2]),
    new TextEncoder().encode(`v1.${parts[1]}`)
  );
  if (!valid) throw new AuthError();
  let payload: SessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]))) as SessionPayload;
  } catch {
    throw new AuthError();
  }
  if (
    payload?.v !== 1 ||
    !uuidLike(payload.sub) ||
    !uuidLike(payload.tid) ||
    (payload.role !== "admin" && payload.role !== "member") ||
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    payload.exp <= nowMs ||
    payload.iat > nowMs + 60_000
  ) {
    throw new AuthError();
  }
  return { userId: payload.sub, tenantId: payload.tid, role: payload.role, legacy: false };
}

export function legacyPrincipal(config: AppConfig): Principal {
  return { userId: config.bootstrapUserId, tenantId: config.bootstrapTenantId, role: "admin", legacy: true };
}

export async function authenticate(req: Request, env: Env, config: AppConfig, nowMs = Date.now()): Promise<Principal> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match?.[1]) throw new AuthError();
  const token = match[1].trim();
  if (constantTimeEqual(token, env.ADMIN_TOKEN)) return legacyPrincipal(config);
  return verifySession(env, token, nowMs);
}

export interface UserLookup {
  findUserByTokenHash(hash: string): Promise<{ userId: string; tenantId: string; role: "admin" | "member" } | null>;
}

export async function loginWithToken(
  env: Env,
  config: AppConfig,
  token: string,
  users: UserLookup,
  nowMs = Date.now()
): Promise<{ token: string; principal: Principal } | null> {
  if (!token) return null;
  if (constantTimeEqual(token, env.ADMIN_TOKEN)) {
    const principal = legacyPrincipal(config);
    return { token: await issueSession(env, principal, nowMs), principal: { ...principal, legacy: false } };
  }
  const hash = await sha256Hex(token);
  const user = await users.findUserByTokenHash(hash);
  if (!user) return null;
  const principal: Principal = { ...user, legacy: false };
  return { token: await issueSession(env, principal, nowMs), principal };
}
