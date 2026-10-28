import type { ScoringConfig, ServiceDefinition } from "./config";
import type { EmailStatus, IntentCategory, IntentLevel, ScoreDimension, ScoreReason, VerificationStatus } from "./types";

export interface ScoringSignal {
  source: string;
  sourceUrl?: string | null;
  snippet?: string | null;
  title?: string | null;
  category: IntentCategory;
  intentLevel: IntentLevel;
  confidence: number;
  verificationStatus: VerificationStatus;
  publishedAt?: string | null;
  discoveredAt: string;
  kind: "hiring" | "funding" | "product_launch" | "rfp" | "external_service" | "budget" | "urgency" | "general";
  extractedBudgetUsd?: number | null;
  isCompensation?: boolean;
}

export interface ScoreInput {
  signals: ScoringSignal[];
  company?: {
    industry?: string | null;
    companySize?: string | null;
    technologyFocus?: string[];
    canonicalDomain?: string | null;
    verificationStatus?: VerificationStatus;
  };
  contact?: { email?: string | null; emailStatus?: EmailStatus | null } | null;
  services: ServiceDefinition[];
  targetIndustries: string[];
  targetCompanySizes?: string[];
  config: ScoringConfig;
  nowMs?: number;
}

export interface ScoreResult {
  score: number;
  label: string;
  breakdown: ScoreDimension[];
  conflicts: string[];
  confidence: string;
}

interface EvidenceRef {
  source?: string;
  sourceUrl?: string | null;
  snippet?: string | null;
}

class DimensionBuilder {
  private readonly reasons: ScoreReason[] = [];
  private remaining: number;

  constructor(readonly dimension: string, readonly weight: number) {
    this.remaining = weight;
  }

  add(label: string, desired: number, detail?: string, ref?: EvidenceRef): void {
    const requested = Math.max(0, Math.round(desired));
    const points = Math.min(this.remaining, requested);
    if (points === 0 && requested === 0 && !detail) return;
    const reason: ScoreReason = { label, points };
    if (detail) reason.detail = detail;
    if (ref?.source) reason.source = ref.source;
    if (ref?.sourceUrl) reason.sourceUrl = ref.sourceUrl;
    if (ref?.snippet) reason.snippet = ref.snippet.slice(0, 240);
    this.reasons.push(reason);
    this.remaining -= points;
  }

  build(): ScoreDimension {
    const awarded = this.reasons.reduce((sum, reason) => sum + reason.points, 0);
    return { dimension: this.dimension, weight: this.weight, awarded, reasons: this.reasons };
  }
}

const trustOf = (status: VerificationStatus | undefined): number => {
  switch (status) {
    case "verified": return 1;
    case "publicly_listed": return 0.85;
    case "inferred": return 0.5;
    case "ai_generated": return 0.4;
    default: return 0.2;
  }
};

const signalRef = (signal: ScoringSignal): EvidenceRef => ({
  source: signal.source,
  sourceUrl: signal.sourceUrl,
  snippet: signal.snippet ?? signal.title,
});

const signalText = (signal: ScoringSignal): string => `${signal.title ?? ""} ${signal.snippet ?? ""}`;

const confidenceFactor = (confidence: number): number => Math.min(1, Math.max(0.4, 0.6 + 0.4 * Math.min(1, Math.max(0, confidence))));

const daysSince = (iso: string | undefined | null, nowMs: number): number | null => {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time) || time > nowMs) return null;
  return (nowMs - time) / 86_400_000;
};

export function labelForScore(score: number, thresholds: ScoringConfig["thresholds"]): string {
  if (score >= thresholds.hot) return "hot";
  if (score >= thresholds.warm) return "warm";
  return "cold";
}

export function scoreOpportunity(input: ScoreInput): ScoreResult {
  const { weights, thresholds, freshnessHalfLifeDays } = input.config;
  const signals = input.signals ?? [];
  const nowMs = input.nowMs ?? Date.now();
  const conflicts: string[] = [];
  const dimensions: ScoreDimension[] = [];

  const intent = new DimensionBuilder("buyingIntent", weights.buyingIntent);
  const levels = new Set(signals.map((s) => s.intentLevel));
  const priority: IntentLevel[] = ["unknown", "low", "medium", "high"];
  const highest = [...levels].sort((a, b) => priority.indexOf(b) - priority.indexOf(a))[0] ?? "unknown";
  let effectiveLevel = highest;
  if (levels.has("high") && levels.has("low")) {
    effectiveLevel = "medium";
    conflicts.push("High and low intent signals conflict; intent score capped at medium pending corroboration");
  }
  const best = signals
    .slice()
    .sort((a, b) =>
      priority.indexOf(b.intentLevel) - priority.indexOf(a.intentLevel) ||
      b.confidence * trustOf(b.verificationStatus) - a.confidence * trustOf(a.verificationStatus))[0];
  const intentFactor: Record<IntentLevel, number> = { high: 1, medium: 0.6, low: 0.2, unknown: 0 };
  if (best) {
    const raw = weights.buyingIntent * intentFactor[effectiveLevel] * trustOf(best.verificationStatus) * confidenceFactor(best.confidence);
    intent.add(`Intent level ${effectiveLevel} from ${best.source}`, raw, `${best.category} (${Math.round(best.confidence * 100)}% signal confidence)`, signalRef(best));
  } else {
    intent.add("No intent evidence", 0, "Missing information is not scored positively");
  }
  dimensions.push(intent.build());

  const relevance = new DimensionBuilder("serviceRelevance", weights.serviceRelevance);
  let relevanceMatches = 0;
  for (const service of input.services) {
    const matched = signals
      .filter((s) => {
        const text = signalText(s);
        return service.patterns.some((pattern) => new RegExp(pattern, "i").test(text));
      })
      .sort((a, b) => b.confidence - a.confidence)[0];
    if (!matched) continue;
    relevanceMatches += 1;
    relevance.add(`Service match: ${service.name}`, weights.serviceRelevance * 0.5 * trustOf(matched.verificationStatus), undefined, signalRef(matched));
  }
  if (!relevanceMatches && input.company?.technologyFocus?.length) {
    const focus = input.company.technologyFocus.join(", ").toLowerCase();
    const matchedService = input.services.find((service) => service.patterns.some((pattern) => new RegExp(pattern, "i").test(focus)));
    if (matchedService) {
      const factor = trustOf(input.company.verificationStatus ?? "unknown") * 0.5;
      relevance.add(`Company profile technology focus matches ${matchedService.name}`, weights.serviceRelevance * 0.25 * factor, "Company attribute, not a published opportunity signal");
    }
  }
  if (!relevanceMatches && !input.company?.technologyFocus?.length) relevance.add("No service relevance evidence", 0, "Missing information is not scored positively");
  dimensions.push(relevance.build());

  const budget = new DimensionBuilder("budgetIndicators", weights.budgetIndicators);
  const budgetSignals = signals.filter((s) => s.kind === "budget" && !s.isCompensation);
  const fundingSignals = signals.filter((s) => s.kind === "funding");
  const direct = budgetSignals.sort((a, b) => b.confidence - a.confidence)[0];
  const funding = fundingSignals.sort((a, b) => b.confidence - a.confidence)[0];
  const candidates = [
    direct ? { signal: direct, points: weights.budgetIndicators * trustOf(direct.verificationStatus) * confidenceFactor(direct.confidence), label: "Explicit project budget" } : null,
    funding ? { signal: funding, points: weights.budgetIndicators * 0.6 * trustOf(funding.verificationStatus) * confidenceFactor(funding.confidence), label: "Recent funding announcement" } : null,
  ].filter((c): c is { signal: ScoringSignal; points: number; label: string } => c !== null);
  const bestBudget = candidates.sort((a, b) => b.points - a.points)[0];
  if (bestBudget) {
    const amount = bestBudget.signal.extractedBudgetUsd;
    budget.add(bestBudget.label, bestBudget.points, amount ? `Stated amount approximately $${Math.round(amount).toLocaleString("en-US")}` : undefined, signalRef(bestBudget.signal));
  } else {
    budget.add("No project budget evidence", 0, "Compensation and salary figures are excluded from budget scoring");
  }
  if (signals.some((s) => s.isCompensation)) {
    conflicts.push("Compensation data found; it is not treated as a project budget");
  }
  dimensions.push(budget.build());

  const urgency = new DimensionBuilder("urgency", weights.urgency);
  const urgentSignal = signals
    .filter((s) => /\b(urgent|asap|immediately|deadline|closing date|time[- ]sensitive|by \w+ \d{1,2})\b/i.test(signalText(s)))
    .sort((a, b) => b.confidence - a.confidence)[0];
  if (urgentSignal) {
    urgency.add("Explicit urgency or deadline", weights.urgency * 0.6 * trustOf(urgentSignal.verificationStatus), undefined, signalRef(urgentSignal));
  }
  const freshest = signals
    .map((s) => ({ signal: s, days: daysSince(s.publishedAt ?? s.discoveredAt, nowMs), published: !!s.publishedAt }))
    .filter((s): s is { signal: ScoringSignal; days: number; published: boolean } => s.days !== null)
    .sort((a, b) => a.days - b.days)[0];
  if (freshest) {
    if (freshest.days <= 7) urgency.add(freshest.published ? "Signal published within 7 days" : "Signal discovered within 7 days", freshest.published ? weights.urgency * 0.4 : weights.urgency * 0.2, undefined, signalRef(freshest.signal));
    else if (freshest.days <= 30) urgency.add("Signal published within 30 days", weights.urgency * 0.2, undefined, signalRef(freshest.signal));
    else urgency.add("No recent urgency signal", 0, `Newest signal is ${Math.floor(freshest.days)} days old`);
  } else {
    urgency.add("No usable signal date", 0, "Missing information is not scored positively");
  }
  dimensions.push(urgency.build());

  const fit = new DimensionBuilder("companyFit", weights.companyFit);
  const company = input.company;
  const companyFactor = trustOf(company?.verificationStatus ?? "unknown");
  const industry = (company?.industry ?? "").toLowerCase();
  const industryMatch = industry && input.targetIndustries.some((target) => target.toLowerCase() === industry);
  if (industryMatch) fit.add("Company industry matches a target industry", weights.companyFit * 0.5 * companyFactor, company?.industry ?? undefined);
  const sizeMatch = company?.companySize && input.targetCompanySizes?.some((size) => size.toLowerCase() === company.companySize?.toLowerCase());
  if (sizeMatch) fit.add("Company size matches target range", weights.companyFit * 0.3 * companyFactor, company?.companySize ?? undefined);
  const focus = (company?.technologyFocus ?? []).join(" ").toLowerCase();
  const focusMatch = focus && input.services.some((service) => service.patterns.some((pattern) => new RegExp(pattern, "i").test(focus)));
  if (focusMatch) fit.add("Company technology focus matches a service", weights.companyFit * 0.2 * companyFactor);
  if (!industryMatch && !sizeMatch && !focusMatch) fit.add("No verified company fit evidence", 0, "Missing information is not scored positively");
  dimensions.push(fit.build());

  const contact = new DimensionBuilder("contactAvailability", weights.contactAvailability);
  const contactPoints: Record<EmailStatus, number> = {
    verified: 5, publicly_listed: 4, inferred: 1, unverified: 1, invalid: 0, unknown: 0,
  };
  const emailStatus = input.contact?.emailStatus ?? "unknown";
  if (input.contact?.email) {
    contact.add(`Business email status: ${emailStatus}`, (weights.contactAvailability / 5) * contactPoints[emailStatus], "Email address presence alone does not imply verification");
  } else {
    contact.add("No contact email", 0, "Missing information is not scored positively");
  }
  dimensions.push(contact.build());

  const freshness = new DimensionBuilder("signalFreshness", weights.signalFreshness);
  if (freshest) {
    const decay = Math.exp((-Math.LN2 * Math.max(0, freshest.days)) / Math.max(1, freshnessHalfLifeDays));
    const factor = freshest.published ? 1 : 0.6;
    freshness.add(
      freshest.published ? "Signal freshness decayed from publication date" : "Signal freshness decayed from discovery date",
      weights.signalFreshness * decay * factor,
      `${Math.floor(freshest.days)} days old, ${Math.round(factor * 100)}% date confidence`
    );
  } else {
    freshness.add("No dated signal", 0, "Missing information is not scored positively");
  }
  dimensions.push(freshness.build());

  const score = Math.min(100, Math.max(0, dimensions.reduce((sum, dimension) => sum + dimension.awarded, 0)));
  const ranked = signals
    .map((s) => s.confidence * trustOf(s.verificationStatus))
    .sort((a, b) => b - a)[0] ?? 0;
  const confidence = ranked >= 0.8 ? "high" : ranked >= 0.5 ? "medium" : ranked > 0 ? "low" : "unknown";

  return { score, label: labelForScore(score, thresholds), breakdown: dimensions, conflicts, confidence };
}
