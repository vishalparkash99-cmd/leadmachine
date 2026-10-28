import type { AppConfig } from "./config";
import { decode } from "./enrich";
import { safeExternalUrl } from "./validation";
import type { RawLead } from "./types";

const UA = { "User-Agent": "leadmachine-internal/0.2" };
const KW = /\b(ai|llm|machine learning|blockchain|web3|smart contracts?|solidity|defi|fintech|automation|chatbot|generative|rag)\b/i;
const strip = (html: string) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, 100) : []);
const asString = (value: unknown, max = 4000): string => (typeof value === "string" ? value.slice(0, max) : "");
const asIso = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

async function getJson(url: string, config: AppConfig): Promise<unknown> {
  const trusted = safeExternalUrl(url, { ...config, enrichment: { ...config.enrichment, allowedHosts: [] } });
  const response = await fetch(trusted, { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 2_000_000) throw new Error("response too large");
  return JSON.parse(text) as unknown;
}

const per = (p: string) => (/year|annual|annum/i.test(p) ? "year" : /month/i.test(p) ? "month" : /hour/i.test(p) ? "hour" : "year");

async function remotive(search: string, config: AppConfig): Promise<RawLead[]> {
  const data = object(await getJson(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(search)}&limit=40`, config));
  return asArray(data.jobs).slice(0, 40).map((item) => {
    const job = object(item);
    return {
      source: "remotive",
      external_id: String(job.id ?? "").slice(0, 80),
      company: asString(job.company_name, 120) || "Unknown",
      title: asString(job.title, 200),
      url: typeof job.url === "string" ? job.url.slice(0, 2000) : null,
      description: ((job.salary ? `Salary: ${asString(job.salary, 120)}. ` : "") + strip(asString(job.description, 8000))).slice(0, 4000),
      posted_at: asIso(job.publication_date),
    };
  }).filter((lead) => lead.external_id);
}

async function remoteok(tag: string, config: AppConfig): Promise<RawLead[]> {
  const data = await getJson(`https://remoteok.com/api?tag=${encodeURIComponent(tag)}`, config);
  return asArray(data).filter((item) => {
    const job = object(item);
    return !!job.id && !!job.position;
  }).slice(0, 40).map((item) => {
    const job = object(item);
    return {
      source: "remoteok",
      external_id: String(job.id).slice(0, 80),
      company: asString(job.company, 120) || "Unknown",
      title: asString(job.position, 200),
      url: typeof job.url === "string" ? job.url.slice(0, 2000) : null,
      description: ((job.salary_min ? `Salary: $${asString(job.salary_min, 20)}-${asString(job.salary_max, 20)}/year. ` : "") + strip(asString(job.description, 8000))).slice(0, 4000),
      posted_at: asIso(job.date),
    };
  });
}

async function arbeitnow(config: AppConfig): Promise<RawLead[]> {
  const data = object(await getJson("https://www.arbeitnow.com/api/job-board-api", config));
  return asArray(data.data).filter((item) => {
    const job = object(item);
    return KW.test(`${asString(job.title, 200)} ${asString(job.description, 3000)}`);
  }).slice(0, 40).map((item) => {
    const job = object(item);
    return {
      source: "arbeitnow",
      external_id: String(job.slug ?? "").slice(0, 120),
      company: asString(job.company_name, 120) || "Unknown",
      title: asString(job.title, 200),
      url: typeof job.url === "string" ? job.url.slice(0, 2000) : null,
      description: strip(asString(job.description, 8000)).slice(0, 4000),
      posted_at: asIso(job.created_at),
    };
  }).filter((lead) => lead.external_id);
}

async function jobicy(tag: string, config: AppConfig): Promise<RawLead[]> {
  const data = object(await getJson(`https://jobicy.com/api/v2/remote-jobs?count=30&tag=${encodeURIComponent(tag)}`, config));
  return asArray(data.jobs).slice(0, 40).map((item) => {
    const job = object(item);
    const salary = job.salaryMin
      ? `Salary: ${asString(job.salaryCurrency, 10) || "USD"} ${asString(job.salaryMin, 20)}-${asString(job.salaryMax, 20)}/${per(asString(job.salaryPeriod, 20))}. `
      : "";
    return {
      source: "jobicy",
      external_id: String(job.id ?? "").slice(0, 80),
      company: asString(job.companyName, 120) || "Unknown",
      title: asString(job.jobTitle, 200),
      url: typeof job.url === "string" ? job.url.slice(0, 2000) : null,
      description: (salary + strip(asString(job.jobDescription, 8000) || asString(job.jobExcerpt, 8000))).slice(0, 4000),
      posted_at: asIso(job.pubDate),
    };
  }).filter((lead) => lead.external_id);
}

async function hnHiring(query: string, threadId: string, config: AppConfig): Promise<RawLead[]> {
  const url = `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${encodeURIComponent(threadId)}&query=${encodeURIComponent(query)}&hitsPerPage=40`;
  const data = object(await getJson(url, config));
  return asArray(data.hits).filter((item) => !!object(item).comment_text).map((item) => {
    const hit = object(item);
    const text = strip(asString(hit.comment_text, 8000)).slice(0, 4000);
    const parts = text.split("|").map((part) => part.trim());
    return {
      source: "hn_hiring",
      external_id: String(hit.objectID ?? "").slice(0, 80),
      company: (parts[0] || "Unknown").slice(0, 80),
      title: (parts[1] || text).slice(0, 140),
      url: `https://news.ycombinator.com/item?id=${encodeURIComponent(String(hit.objectID ?? ""))}`,
      description: text,
      posted_at: asIso(hit.created_at),
    };
  }).filter((lead) => lead.external_id);
}

async function latestHnThread(config: AppConfig): Promise<string | null> {
  const data = object(await getJson("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=%22who%20is%20hiring%22&hitsPerPage=1", config));
  const hit = object(asArray(data.hits)[0]);
  return hit.objectID ? String(hit.objectID).slice(0, 40) : null;
}

export async function collectAll(config: AppConfig): Promise<{ leads: RawLead[]; errors: string[] }> {
  const jobs: Promise<RawLead[]>[] = [
    remotive("AI", config), remotive("blockchain", config), remotive("fintech", config),
    remoteok("ai", config), remoteok("blockchain", config),
    arbeitnow(config), jobicy("ai", config), jobicy("blockchain", config),
    latestHnThread(config).then(async (id) => {
      if (!id) return [];
      const results = await Promise.all([hnHiring("AI", id, config), hnHiring("blockchain", id, config)]);
      return results.flat();
    }),
  ];
  const errors: string[] = [];
  const map = new Map<string, RawLead>();
  for (const result of await Promise.allSettled(jobs)) {
    if (result.status === "fulfilled") {
      for (const lead of result.value) map.set(`${lead.source}:${lead.external_id}`, lead);
    } else {
      errors.push(result.reason instanceof Error ? result.reason.message.slice(0, 200) : "source failed");
    }
  }
  return { leads: [...map.values()], errors };
}
