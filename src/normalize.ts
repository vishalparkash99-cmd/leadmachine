export type MatchMethod = "domain" | "verified_identifier" | "name" | "fuzzy" | "none";

export interface CompanyMatchCandidate {
  id: string;
  name: string;
  normalized_name: string;
  canonical_domain: string | null;
  official_website: string | null;
  industry?: string | null;
}

export interface CompanyMatch {
  matched: boolean;
  method: MatchMethod;
  confidence: number;
  rationale: string;
  companyId: string | null;
}

const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation", "gmbh", "bv", "ag", "sa", "srl", "pty", "plc", "co",
]);

const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "hotmail.com", "outlook.com", "live.com", "icloud.com", "me.com",
  "aol.com", "protonmail.com", "proton.me", "mail.com", "gmx.com", "zoho.com", "yandex.com", "qq.com", "163.com",
]);

const SOURCE_HOSTS = new Set([
  "remotive.com", "www.remotive.com", "remoteok.com", "www.remoteok.com", "arbeitnow.com", "www.arbeitnow.com",
  "jobicy.com", "www.jobicy.com", "news.ycombinator.com", "hn.algolia.com", "linkedin.com", "www.linkedin.com",
  "indeed.com", "www.indeed.com", "glassdoor.com", "www.glassdoor.com",
]);

const normalizeHost = (host: string): string => {
  const trimmed = host.trim().toLowerCase().replace(/\.$/, "");
  return trimmed.startsWith("www.") ? trimmed.slice(4) : trimmed;
};

export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input || typeof input !== "string") return null;
  let host = input.trim().toLowerCase();
  if (!host) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  host = normalizeHost(host.replace(/^[^/]*@/, ""));
  if (host.includes("/") || host.includes(" ") || host.includes("@") || !host.includes(".")) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) return null;
  if (host.split(".").some((label) => label.startsWith("-") || label.endsWith("-"))) return null;
  return host;
}

export function isPersonalEmailDomain(domain: string | null): boolean {
  return !!domain && PERSONAL_EMAIL_DOMAINS.has(domain);
}

export function isSourceHost(domain: string | null): boolean {
  return !!domain && (SOURCE_HOSTS.has(domain) || [...SOURCE_HOSTS].some((h) => domain.endsWith(`.${h}`)));
}

export function normalizeCompanyName(input: string | null | undefined): string | null {
  if (!input || typeof input !== "string") return null;
  const stripped = input.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const tokens = stripped
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((token) => token && !LEGAL_SUFFIXES.has(token));
  const normalized = tokens.join(" ").trim();
  return normalized || null;
}

export function domainFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const domain = normalizeDomain(parsed.hostname);
    return isSourceHost(domain) ? null : domain;
  } catch {
    return null;
  }
}

export function domainFromEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes("@")) return null;
  const domain = normalizeDomain(email.split("@").pop());
  return isPersonalEmailDomain(domain) ? null : domain;
}

const tokenSet = (value: string): Set<string> => new Set(value.split(" ").filter(Boolean));

const sameTokenSet = (a: string, b: string): boolean => {
  const left = tokenSet(a);
  const right = tokenSet(b);
  return left.size === right.size && [...left].every((token) => right.has(token));
};

export function matchCompany(incoming: {
  normalized_name: string | null;
  canonical_domain: string | null;
  official_website?: string | null;
}, candidate: CompanyMatchCandidate): CompanyMatch {
  const none = (rationale: string): CompanyMatch => ({ matched: false, method: "none", confidence: 0, rationale, companyId: null });
  const hit = (method: MatchMethod, confidence: number, rationale: string): CompanyMatch => ({
    matched: true, method, confidence, rationale, companyId: candidate.id,
  });

  const incomingDomain = normalizeDomain(incoming.canonical_domain ?? incoming.official_website);
  const candidateDomain = normalizeDomain(candidate.canonical_domain ?? candidate.official_website);

  if (incomingDomain && candidateDomain) {
    if (incomingDomain === candidateDomain) return hit("domain", 0.98, "Normalized canonical domains match");
    return none("Both companies have different canonical domains");
  }
  if (incomingDomain && !candidateDomain && candidate.official_website) {
    const websiteDomain = normalizeDomain(candidate.official_website);
    if (websiteDomain === incomingDomain) return hit("verified_identifier", 0.95, "Incoming domain matches the existing official website");
  }
  if (!incoming.normalized_name || !candidate.normalized_name) return none("Company name could not be normalized");
  if (incoming.normalized_name === candidate.normalized_name) {
    return hit("name", 0.85, "Normalized company names match and no conflicting domain is known");
  }
  if (sameTokenSet(incoming.normalized_name, candidate.normalized_name)) {
    return hit("fuzzy", 0.75, "Identical normalized name tokens in a different order with no conflicting domain");
  }
  return none("Names are not an exact or token-equivalent match");
}

export function chooseCanonicalFields<T extends {
  canonical_domain: string | null;
  official_website: string | null;
  description?: string | null;
  created_at?: string;
}>(existing: T, incoming: T): Partial<T> {
  const patch: Partial<T> = {};
  if (!existing.canonical_domain && incoming.canonical_domain) patch.canonical_domain = incoming.canonical_domain;
  if (!existing.official_website && incoming.official_website) patch.official_website = incoming.official_website;
  const existingDescription = existing.description ?? "";
  const incomingDescription = incoming.description ?? "";
  if (incomingDescription.length > existingDescription.length) patch.description = incoming.description;
  return patch;
}
