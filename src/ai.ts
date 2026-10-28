import type { AiConfig, Env } from "./config";
import type { AiIntentSuggestion } from "./intent";
import { log } from "./validation";

export interface AiUsage {
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  cacheHit: boolean;
}

export interface AiResult<T> {
  value: T;
  usage: AiUsage;
}

export interface AiClient {
  classifyIntent(text: string, config: AiConfig): Promise<AiResult<AiIntentSuggestion> | null>;
  summarize(evidence: string[], config: AiConfig): Promise<AiResult<{ summary: string; evidence: string[] }> | null>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const extractJson = (raw: string): unknown => {
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
};

const usageFrom = (config: AiConfig, response: unknown, cacheHit: boolean): AiUsage => {
  const raw = isObject(response) ? response.usage : undefined;
  const usage = isObject(raw) ? raw : {};
  const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const completionTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  return {
    provider: config.provider,
    model: config.model,
    promptTokens,
    completionTokens,
    estimatedCostUsd: Number(((promptTokens * 0.0000006) + (completionTokens * 0.0000024)).toFixed(6)),
    cacheHit,
  };
};

const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("ai_timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class WorkersAiClient implements AiClient {
  constructor(private readonly env: Env) {}

  private async run<T>(prompt: string, config: AiConfig, validate: (value: unknown) => T | null): Promise<AiResult<T> | null> {
    if (!config.enabled || !this.env.AI) return null;
    const cacheKey = `ai:${config.model}:${await this.hash(prompt)}`;
    const cache = this.env.AI_CACHE_KV;
    if (cache) {
      const cached = await cache.get(cacheKey);
      if (cached) {
        const parsed = validate(extractJson(cached));
        if (parsed) {
          log("info", "ai_cache_hit", { model: config.model });
          return { value: parsed, usage: usageFrom(config, null, true) };
        }
      }
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
      try {
        const response = await withTimeout(this.env.AI.run(config.model, {
          messages: [
            { role: "system", content: "Return only valid JSON matching the requested schema. Never invent facts. Evidence snippets must be copied verbatim from the supplied text." },
            { role: "user", content: prompt },
          ],
          max_tokens: config.maxTokens,
          temperature: 0,
        }), config.timeoutMs);
        const text = isObject(response) && typeof response.response === "string" ? response.response : JSON.stringify(response);
        const parsed = validate(extractJson(text));
        if (!parsed) {
          log("warn", "ai_schema_rejected", { model: config.model, attempt });
          return null;
        }
        const usage = usageFrom(config, response, false);
        log("info", "ai_usage", { provider: usage.provider, model: usage.model, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, estimatedCostUsd: usage.estimatedCostUsd });
        if (cache) await cache.put(cacheKey, JSON.stringify(parsed), { expirationTtl: 86_400 });
        return { value: parsed, usage };
      } catch (error) {
        lastError = error;
        if (attempt < config.maxRetries) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
    log("warn", "ai_unavailable", { model: config.model, reason: lastError instanceof Error ? lastError.name : "unknown" });
    return null;
  }

  private async hash(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async classifyIntent(text: string, config: AiConfig): Promise<AiResult<AiIntentSuggestion> | null> {
    const prompt = [
      "Classify buying intent from the public text below.",
      "Schema: {\"level\":\"high|medium|low|unknown\",\"category\":\"external_service_provider|rfp_or_project_requirement|implementation_partner|team_expansion|product_launch|recently_funded|technical_hiring|general_industry_relevance\",\"rationale\":\"short string\",\"evidence\":[\"verbatim snippets from the text\"]}",
      "Hiring alone is never high intent. Return unknown when evidence is insufficient.",
      "TEXT:",
      text.slice(0, 6000),
    ].join("\n");
    return this.run(prompt, config, (value) => {
      if (!isObject(value) || !Array.isArray(value.evidence)) return null;
      const suggestion: AiIntentSuggestion = {
        level: value.level,
        category: value.category,
        rationale: typeof value.rationale === "string" ? value.rationale.slice(0, 240) : undefined,
        evidence: value.evidence.filter((item): item is string => typeof item === "string").slice(0, 5),
      };
      return suggestion;
    });
  }

  async summarize(evidence: string[], config: AiConfig): Promise<AiResult<{ summary: string; evidence: string[] }> | null> {
    const prompt = [
      "Summarize the opportunity using only the supplied evidence.",
      "Schema: {\"summary\":\"2-3 sentences\",\"evidence\":[\"verbatim snippets from the supplied evidence\"]}",
      "Never add facts that are not present in the evidence.",
      "EVIDENCE:",
      evidence.slice(0, 20).map((item, index) => `${index + 1}. ${item}`).join("\n").slice(0, 8000),
    ].join("\n");
    return this.run(prompt, config, (value) => {
      if (!isObject(value) || typeof value.summary !== "string" || !Array.isArray(value.evidence)) return null;
      const snippets = value.evidence.filter((item): item is string => typeof item === "string" && evidence.some((source) => source.includes(item))).slice(0, 5);
      if (!snippets.length) return null;
      return { summary: value.summary.slice(0, 1000), evidence: snippets };
    });
  }
}

export class NullAiClient implements AiClient {
  async classifyIntent(): Promise<null> { return null; }
  async summarize(): Promise<null> { return null; }
}

export function getAiClient(env: Env): AiClient {
  return env.AI ? new WorkersAiClient(env) : new NullAiClient();
}
