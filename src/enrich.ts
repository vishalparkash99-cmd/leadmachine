import type { AppConfig } from "./config";
import type { Contact, EmailStatus, VerificationStatus } from "./types";
import { normalizeCompanyName, domainFromUrl, isPersonalEmailDomain, isSourceHost } from "./normalize";
import { safeExternalUrl } from "./validation";

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
const dec1 = (s: string) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => {
    if (d || h) { try { return String.fromCodePoint(d ? +d : parseInt(h, 16)); } catch { return m; } }
    return NAMED[n.toLowerCase()] ?? m;
  });

export const decode = (s: string) => dec1(dec1(s ?? ""));

export const stripHtml = (html: string): string => decode(html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;

export interface EmailFinding {
  email: string;
  status: EmailStatus;
  business: boolean;
  snippet: string;
  sourceUrl: string | null;
}

export function findEmails(text: string, sourceUrl: string | null = null): EmailFinding[] {
  const normalized = text.replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, ".");
  const found = new Map<string, EmailFinding>();
  for (const match of normalized.matchAll(EMAIL_RE)) {
    const email = match[0].toLowerCase();
    if (/\.(png|jpe?g|gif|svg|webp)$/i.test(email)) continue;
    if (found.has(email)) continue;
    const domain = email.split("@").pop() ?? "";
    found.set(email, {
      email,
      status: "publicly_listed",
      business: !isPersonalEmailDomain(domain),
      snippet: normalized.slice(Math.max(0, match.index - 80), Math.min(normalized.length, match.index + email.length + 80)).replace(/\s+/g, " ").trim(),
      sourceUrl,
    });
  }
  return [...found.values()].slice(0, 20);
}

export function findEmail(text: string): string | null {
  return findEmails(text)[0]?.email ?? null;
}

const CUR: Record<string, number> = { $: 1, "us$": 1, usd: 1, "€": 1.1, eur: 1.1, "£": 1.25, gbp: 1.25, "₹": 0.012, inr: 0.012 };
const C = "us\\$|\\$|usd|eur|gbp|inr|€|£|₹";
const N = "(\\d[\\d,]*(?:\\.\\d+)?)\\s?(k|lpa|lakhs?)?";
const RE = new RegExp(`(${C})\\s?${N}(?:\\s?(?:-|–|—|to)\\s?(?:${C})?\\s?${N})?(?:\\s?(?:/|per|a|an)\\s?(hr|hour|month|mo|year|yr|annum))?`, "gi");
const mult = (u?: string) => (!u ? 1 : /^k$/i.test(u) ? 1e3 : 1e5);

export type MonetaryKind = "project_budget" | "compensation";

export interface MonetarySignal {
  text: string;
  usd: number;
  kind: MonetaryKind;
  snippet: string;
  confidence: number;
}

export function extractMonetarySignals(text: string): MonetarySignal[] {
  const results: MonetarySignal[] = [];
  for (const match of text.matchAll(RE)) {
    const idx = match.index ?? 0;
    const context = text.slice(Math.max(0, idx - 90), Math.min(text.length, idx + match[0].length + 90));
    const sentenceStart = Math.max(text.lastIndexOf(".", Math.max(0, idx - 1)), text.lastIndexOf("\n", Math.max(0, idx - 1))) + 1;
    const local = text.slice(sentenceStart, idx + match[0].length);
    if (/rais|fund|series|valuation|revenue|arr\b|seed|investment/i.test(context)) continue;
    let a = parseFloat((match[2] ?? "0").replace(/,/g, "")) * mult(match[3]);
    const b = match[4] ? parseFloat(match[4].replace(/,/g, "")) * mult(match[5] ?? match[3]) : a;
    if (match[4] && !match[3] && match[5]) a *= mult(match[5]);
    const per = (match[6] ?? "").toLowerCase();
    const hourly = per === "hr" || per === "hour";
    const factor = hourly ? 2000 : per === "month" || per === "mo" ? 12 : 1;
    const top = Math.max(a, b);
    const usd = top * (CUR[(match[1] ?? "$").toLowerCase()] ?? 1) * factor;
    if ((hourly ? top < 10 : usd < 1000) || usd > 2e6) continue;
    const compensation = /\b(salary|compensation|pay range|per year|per hour|\/year|\/hr|annum|lpa|month|hiring at|paying)\b/i.test(local);
    const explicitBudget = /\b(budget|allocated|contract value|project cost|engagement fee|spend|procurement)\b/i.test(local);
    const kind: MonetaryKind = explicitBudget && !compensation ? "project_budget" : compensation || hourly || per ? "compensation" : "compensation";
    results.push({
      text: match[0].trim(),
      usd: Math.round(usd),
      kind,
      snippet: context.replace(/\s+/g, " ").trim().slice(0, 240),
      confidence: explicitBudget ? 0.85 : 0.6,
    });
  }
  return results.slice(0, 10);
}

export function findBudget(text: string): { text: string; usd: number } | null {
  const budget = extractMonetarySignals(text).find((signal) => signal.kind === "project_budget");
  return budget ? { text: budget.text, usd: budget.usd } : null;
}

export function findCompensation(text: string): { text: string; usd: number } | null {
  const salary = extractMonetarySignals(text).find((signal) => signal.kind === "compensation");
  return salary ? { text: salary.text, usd: salary.usd } : null;
}

export interface WebsiteFinding {
  url: string;
  domain: string;
  snippet: string;
  verificationStatus: VerificationStatus;
}

export function extractWebsiteSignals(text: string, companyName: string, config: AppConfig): WebsiteFinding[] {
  const normalizedName = normalizeCompanyName(companyName);
  const results = new Map<string, WebsiteFinding>();
  const candidates = [
    ...[...text.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1] ?? ""),
    ...[...text.matchAll(/https?:\/\/[^\s<>"']+/gi)].map((m) => m[0]),
  ];
  for (const candidate of candidates) {
    let safe: string;
    try {
      safe = safeExternalUrl(candidate, config);
    } catch {
      continue;
    }
    const domain = domainFromUrl(safe);
    if (!domain || isSourceHost(domain) || isPersonalEmailDomain(domain)) continue;
    const hostTokens = normalizeCompanyName(domain.split(".")[0] ?? "");
    const related = normalizedName && hostTokens && (normalizedName.includes(hostTokens) || hostTokens.includes(normalizedName.split(" ")[0] ?? ""));
    if (!related) continue;
    if (!results.has(domain)) {
      results.set(domain, { url: `https://${domain}`, domain, snippet: candidate.slice(0, 240), verificationStatus: "publicly_listed" });
    }
  }
  return [...results.values()].slice(0, 5);
}

const DESIGNATIONS: Array<{ type: string; pattern: RegExp }> = [
  { type: "founder", pattern: /\b(founder|co-founder)\b/i },
  { type: "ceo", pattern: /\b(ceo|chief executive officer)\b/i },
  { type: "cto", pattern: /\b(cto|chief technology officer)\b/i },
  { type: "vp_engineering", pattern: /\b(vp (?:of )?engineering|vice president of engineering)\b/i },
  { type: "head_of_technology", pattern: /\b(head of (?:technology|engineering)|engineering director)\b/i },
  { type: "product_director", pattern: /\b(product director|director of product)\b/i },
  { type: "sales_contact", pattern: /\b(sales (?:manager|director|lead|contact)|head of sales)\b/i },
  { type: "careers_contact", pattern: /\b(careers?|recruit(?:er|ing)|talent acquisition|hr contact)\b/i },
  { type: "general_contact", pattern: /\b(contact|info|hello|support|team)\b/i },
];

export function extractPublicContacts(
  text: string,
  tenantId: string,
  companyId: string,
  sourceUrl: string | null,
  config: AppConfig,
  now = new Date().toISOString()
): Contact[] {
  const emails = findEmails(text, sourceUrl);
  const contacts: Contact[] = [];
  for (const finding of emails.filter((e) => e.business).slice(0, 10)) {
    const local = finding.email.split("@")[0] ?? "";
    let contactType = "general_contact";
    for (const designation of DESIGNATIONS) {
      if (designation.pattern.test(finding.snippet) || designation.pattern.test(local)) {
        contactType = designation.type;
        break;
      }
    }
    const nameMatch = /([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\s*(?:\(|,|–|-|\||\b)/.exec(finding.snippet);
    contacts.push({
      tenant_id: tenantId,
      company_id: companyId,
      name: nameMatch?.[1] ?? null,
      designation: contactType === "general_contact" ? null : contactType.replace(/_/g, " "),
      contact_type: contactType,
      email: finding.email,
      email_status: finding.status,
      profile_url: null,
      source_url: sourceUrl,
      confidence: finding.status === "publicly_listed" ? 0.7 : 0.3,
      last_verified_at: now,
    });
  }
  return contacts;
}

export function extractPageFacts(html: string, config: AppConfig): {
  title: string | null;
  description: string | null;
  canonical: string | null;
  emails: EmailFinding[];
} {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ? stripHtml(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").slice(0, 300) : null;
  const descriptionMatch = /<meta[^>]+(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]+content\s*=\s*["']([^"']+)["']/i.exec(html)
    ?? /<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:name|property)\s*=\s*["'](?:description|og:description)["']/i.exec(html);
  const description = descriptionMatch ? stripHtml(descriptionMatch[1] ?? "").slice(0, 1000) : null;
  const canonical = /<link[^>]+rel\s*=\s*["']canonical["'][^>]+href\s*=\s*["']([^"']+)["']/i.exec(html)?.[1] ?? null;
  let safeCanonical: string | null = null;
  if (canonical) {
    try { safeCanonical = safeExternalUrl(canonical, config); } catch { safeCanonical = null; }
  }
  return { title, description, canonical: safeCanonical, emails: findEmails(stripHtml(html)) };
}
