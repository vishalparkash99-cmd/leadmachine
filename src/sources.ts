import { decode } from "./enrich";

export type RawLead = {
  source: string; external_id: string; company: string; title: string;
  url: string | null; description: string; posted_at: string | null;
};

const UA = { "User-Agent": "leadmachine-internal/0.1" };
const KW = /\b(ai|llm|machine learning|blockchain|web3|smart contracts?|solidity|defi|fintech|automation|chatbot|generative|rag)\b/i;
const strip = (html: string) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const getJson = async (url: string) => {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json() as Promise<any>;
};
const per = (p: string) => (/year|annual/i.test(p) ? "year" : /month/i.test(p) ? "month" : /hour/i.test(p) ? "hour" : "year");

async function remotive(search: string): Promise<RawLead[]> {
  const d = await getJson(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(search)}&limit=40`);
  return d.jobs.map((j: any) => ({
    source: "remotive", external_id: String(j.id), company: j.company_name ?? "Unknown", title: j.title ?? "",
    url: j.url ?? null,
    description: ((j.salary ? `Salary: ${j.salary}. ` : "") + strip((j.description ?? "").slice(0, 8000))).slice(0, 4000),
    posted_at: j.publication_date ?? null,
  }));
}

async function remoteok(tag: string): Promise<RawLead[]> {
  const arr = (await getJson(`https://remoteok.com/api?tag=${tag}`)) as any[];
  return arr.filter((j) => j?.id && j.position).slice(0, 40).map((j) => ({
    source: "remoteok", external_id: String(j.id), company: j.company ?? "Unknown", title: j.position,
    url: j.url ?? null,
    description: ((j.salary_min ? `Salary: $${j.salary_min}-$${j.salary_max}/year. ` : "") + strip((j.description ?? "").slice(0, 8000))).slice(0, 4000),
    posted_at: j.date ?? null,
  }));
}

async function arbeitnow(): Promise<RawLead[]> {
  const d = await getJson("https://www.arbeitnow.com/api/job-board-api");
  return (d.data as any[])
    .filter((j) => KW.test(`${j.title} ${(j.description ?? "").slice(0, 3000)}`))
    .slice(0, 40)
    .map((j) => ({
      source: "arbeitnow", external_id: String(j.slug), company: j.company_name ?? "Unknown", title: j.title ?? "",
      url: j.url ?? null, description: strip((j.description ?? "").slice(0, 8000)).slice(0, 4000),
      posted_at: j.created_at ? new Date(j.created_at * 1000).toISOString() : null,
    }));
}

async function jobicy(tag: string): Promise<RawLead[]> {
  const d = await getJson(`https://jobicy.com/api/v2/remote-jobs?count=30&tag=${tag}`);
  return ((d.jobs ?? []) as any[]).map((j) => ({
    source: "jobicy", external_id: String(j.id), company: j.companyName ?? "Unknown", title: j.jobTitle ?? "",
    url: j.url ?? null,
    description: ((j.salaryMin ? `Salary: ${j.salaryCurrency ?? "USD"} ${j.salaryMin}-${j.salaryMax}/${per(String(j.salaryPeriod ?? ""))}. ` : "") +
      strip((j.jobDescription ?? j.jobExcerpt ?? "").slice(0, 8000))).slice(0, 4000),
    posted_at: j.pubDate ? new Date(j.pubDate).toISOString() : null,
  }));
}

async function hnHiring(query: string, threadId: string): Promise<RawLead[]> {
  const d = await getJson(`https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${threadId}&query=${encodeURIComponent(query)}&hitsPerPage=40`);
  return (d.hits as any[]).filter((h) => h.comment_text).map((h) => {
    const text = strip(h.comment_text);
    const parts = text.split("|").map((s) => s.trim());
    return {
      source: "hn_hiring", external_id: String(h.objectID), company: (parts[0] || "Unknown").slice(0, 80),
      title: (parts[1] || text).slice(0, 140), url: `https://news.ycombinator.com/item?id=${h.objectID}`,
      description: text.slice(0, 4000), posted_at: h.created_at ?? null,
    };
  });
}

async function latestHnThread(): Promise<string | null> {
  const d = await getJson("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=%22who%20is%20hiring%22&hitsPerPage=1");
  return d.hits[0]?.objectID ?? null;
}

export async function collectAll(): Promise<{ leads: RawLead[]; errors: string[] }> {
  const jobs: Promise<RawLead[]>[] = [
    remotive("AI"), remotive("blockchain"), remotive("fintech"),
    remoteok("ai"), remoteok("blockchain"),
    arbeitnow(), jobicy("ai"), jobicy("blockchain"),
    latestHnThread().then((id) => (id ? Promise.all([hnHiring("AI", id), hnHiring("blockchain", id)]).then((a) => a.flat()) : [])),
  ];
  const errors: string[] = [];
  const map = new Map<string, RawLead>();
  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === "fulfilled") for (const l of r.value) map.set(`${l.source}:${l.external_id}`, l);
    else errors.push(String(r.reason));
  }
  return { leads: [...map.values()], errors };
}
