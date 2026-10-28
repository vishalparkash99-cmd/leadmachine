export interface QueueMessage {
  jobId: string;
  kind: "score_lead" | "enrich_company" | "collect";
  tenantId: string;
  subjectId: string;
  attempt: number;
}

export interface Env {
  LEAD_QUEUE: Queue<QueueMessage>;
  DLQ_QUEUE?: Queue<QueueMessage>;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  ADMIN_TOKEN: string;
  SESSION_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  SCORING_CONFIG?: string;
  TARGET_SERVICES?: string;
  TARGET_INDUSTRIES?: string;
  ENRICHMENT_CONFIG?: string;
  AI_CONFIG?: string;
  RETENTION_DAYS?: string;
  RATE_LIMIT_KV?: KVNamespace;
  AI_CACHE_KV?: KVNamespace;
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  PRIMARY_QUEUE_NAME?: string;
  DEAD_LETTER_QUEUE_NAME?: string;
}

export type WeightKey =
  | "buyingIntent"
  | "serviceRelevance"
  | "budgetIndicators"
  | "urgency"
  | "companyFit"
  | "contactAvailability"
  | "signalFreshness";

export interface ScoringConfig {
  weights: Record<WeightKey, number>;
  thresholds: { hot: number; warm: number };
  freshnessHalfLifeDays: number;
}

export interface ServiceDefinition {
  name: string;
  patterns: string[];
  industries: string[];
}

export interface EnrichmentConfig {
  enabled: boolean;
  maxFetchBytes: number;
  timeoutMs: number;
  allowedHosts: string[];
}

export interface AiConfig {
  enabled: boolean;
  provider: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  maxTokens: number;
}

export interface AppConfig {
  corsOrigins: string[];
  scoring: ScoringConfig;
  services: ServiceDefinition[];
  targetIndustries: string[];
  enrichment: EnrichmentConfig;
  ai: AiConfig;
  retentionDays: number;
  maxBodyBytes: number;
  maxRetryAttempts: number;
  backoffSeconds: number[];
  bootstrapTenantId: string;
  bootstrapUserId: string;
}

export const BOOTSTRAP_TENANT_ID = "00000000-0000-0000-0000-000000000001";
export const BOOTSTRAP_USER_ID = "00000000-0000-0000-0000-000000000002";

const DEFAULT_SCORING: ScoringConfig = {
  weights: {
    buyingIntent: 30,
    serviceRelevance: 20,
    budgetIndicators: 15,
    urgency: 10,
    companyFit: 10,
    contactAvailability: 5,
    signalFreshness: 10,
  },
  thresholds: { hot: 75, warm: 45 },
  freshnessHalfLifeDays: 14,
};

const DEFAULT_SERVICES: ServiceDefinition[] = [
  {
    name: "AI engineering",
    patterns: ["\\bai\\b", "\\bllm\\b", "machine learning", "generative ai", "\\brag\\b"],
    industries: ["technology", "software", "fintech"],
  },
  {
    name: "blockchain engineering",
    patterns: ["blockchain", "web3", "smart contracts?", "solidity", "\\bdefi\\b"],
    industries: ["technology", "software", "fintech"],
  },
  {
    name: "automation",
    patterns: ["automation", "integration", "chatbot", "workflow"],
    industries: [],
  },
];

const DEFAULT_ENRICHMENT: EnrichmentConfig = {
  enabled: false,
  maxFetchBytes: 200_000,
  timeoutMs: 8000,
  allowedHosts: [],
};

const DEFAULT_AI: AiConfig = {
  enabled: false,
  provider: "workers-ai",
  model: "@cf/meta/llama-3.1-8b-instruct",
  timeoutMs: 8000,
  maxRetries: 1,
  maxTokens: 512,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (raw: string | undefined): unknown => {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

const boundedInt = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;

function parseScoring(raw: string | undefined): ScoringConfig {
  const parsed = parseJson(raw);
  if (!isRecord(parsed) || !isRecord(parsed.weights) || !isRecord(parsed.thresholds)) return DEFAULT_SCORING;
  const weights = { ...DEFAULT_SCORING.weights };
  let total = 0;
  for (const key of Object.keys(weights) as WeightKey[]) {
    const value = parsed.weights[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return DEFAULT_SCORING;
    weights[key] = value;
    total += value;
  }
  if (total !== 100) return DEFAULT_SCORING;
  const hot = parsed.thresholds.hot;
  const warm = parsed.thresholds.warm;
  if (typeof hot !== "number" || typeof warm !== "number" || !(hot > warm && warm > 0 && hot <= 100)) {
    return DEFAULT_SCORING;
  }
  return {
    weights,
    thresholds: { hot, warm },
    freshnessHalfLifeDays: boundedInt(parsed.freshnessHalfLifeDays, 14, 1, 365),
  };
}

function parseServices(raw: string | undefined): ServiceDefinition[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_SERVICES;
  const result: ServiceDefinition[] = [];
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.name !== "string" || !Array.isArray(item.patterns)) continue;
    const patterns = item.patterns.filter((p): p is string => typeof p === "string").slice(0, 20);
    if (!item.name.trim() || patterns.length === 0) continue;
    try {
      for (const p of patterns) new RegExp(p, "i");
    } catch {
      continue;
    }
    const industries = Array.isArray(item.industries)
      ? item.industries.filter((i): i is string => typeof i === "string")
      : [];
    result.push({ name: item.name.slice(0, 80), patterns, industries });
  }
  return result.length ? result.slice(0, 20) : DEFAULT_SERVICES;
}

function parseEnrichment(raw: string | undefined): EnrichmentConfig {
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) return DEFAULT_ENRICHMENT;
  const allowedHosts = Array.isArray(parsed.allowedHosts)
    ? parsed.allowedHosts.filter((h): h is string => typeof h === "string" && /^[a-z0-9.-]+$/i.test(h)).slice(0, 100)
    : [];
  return {
    enabled: parsed.enabled === true,
    maxFetchBytes: boundedInt(parsed.maxFetchBytes, 200_000, 1000, 2_000_000),
    timeoutMs: boundedInt(parsed.timeoutMs, 8000, 500, 30_000),
    allowedHosts,
  };
}

function parseAi(raw: string | undefined): AiConfig {
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) return DEFAULT_AI;
  return {
    enabled: parsed.enabled === true,
    provider: typeof parsed.provider === "string" ? parsed.provider.slice(0, 40) : DEFAULT_AI.provider,
    model: typeof parsed.model === "string" ? parsed.model.slice(0, 120) : DEFAULT_AI.model,
    timeoutMs: boundedInt(parsed.timeoutMs, 8000, 500, 30_000),
    maxRetries: boundedInt(parsed.maxRetries, 1, 0, 3),
    maxTokens: boundedInt(parsed.maxTokens, 512, 64, 4096),
  };
}

function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter((s) => {
      try {
        const u = new URL(s);
        return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
      } catch {
        return false;
      }
    })
    .slice(0, 20);
}

export function loadConfig(env: Env): AppConfig {
  return {
    corsOrigins: parseOrigins(env.ALLOWED_ORIGINS),
    scoring: parseScoring(env.SCORING_CONFIG),
    services: parseServices(env.TARGET_SERVICES),
    targetIndustries: (env.TARGET_INDUSTRIES ?? "technology,software,fintech")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 30),
    enrichment: parseEnrichment(env.ENRICHMENT_CONFIG),
    ai: parseAi(env.AI_CONFIG),
    retentionDays: boundedInt(Number(env.RETENTION_DAYS), 365, 30, 3650),
    maxBodyBytes: 64_000,
    maxRetryAttempts: 3,
    backoffSeconds: [60, 300, 1800],
    bootstrapTenantId: BOOTSTRAP_TENANT_ID,
    bootstrapUserId: BOOTSTRAP_USER_ID,
  };
}
