import type { Company, CompanyFact, Contact, EvidenceItem, Lead, LeadSignal, OpportunityView, ScoreReason } from "./types";
import type { ScoreResult } from "./scoring";

const ageInDays = (iso: string | null | undefined, nowMs: number): number | null => {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time) || time > nowMs) return null;
  return Math.floor((nowMs - time) / 86_400_000);
};

export function buildEvidence(
  signals: LeadSignal[],
  facts: CompanyFact[],
  contacts: Contact[],
  nowMs = Date.now()
): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const signal of signals.slice(0, 30)) {
    const statement = signal.summary || signal.evidence_text.slice(0, 240) || signal.title || "Public signal collected";
    items.push({
      id: signal.id ?? `${signal.source_code}:${signal.source_external_id}`,
      statement: statement.slice(0, 300),
      kind: signal.signal_category,
      sourceName: signal.source_name,
      sourceUrl: signal.source_url,
      publishedAt: signal.published_at,
      discoveredAt: signal.discovered_at,
      snippet: signal.evidence_text.slice(0, 300) || null,
      confidence: signal.confidence,
      verificationStatus: "publicly_listed",
      freshnessDays: ageInDays(signal.published_at ?? signal.discovered_at, nowMs),
    });
  }
  for (const fact of facts.slice(0, 30)) {
    items.push({
      id: `fact:${fact.field}:${fact.id ?? fact.source_url ?? ""}`,
      statement: `${fact.field.replace(/_/g, " ")}: ${fact.value}`.slice(0, 300),
      kind: "company_fact",
      sourceName: fact.source_name,
      sourceUrl: fact.source_url,
      publishedAt: null,
      discoveredAt: fact.observed_at,
      snippet: null,
      confidence: fact.verification_status === "verified" ? 1 : fact.verification_status === "publicly_listed" ? 0.8 : 0.4,
      verificationStatus: fact.verification_status,
      freshnessDays: ageInDays(fact.observed_at, nowMs),
    });
  }
  for (const contact of contacts.slice(0, 10)) {
    if (!contact.email) continue;
    items.push({
      id: `contact:${contact.id ?? contact.email}`,
      statement: `Public business contact (${contact.email_status}): ${contact.email}`,
      kind: "contact",
      sourceName: "public company information",
      sourceUrl: contact.source_url,
      publishedAt: null,
      discoveredAt: contact.last_verified_at ?? contact.created_at ?? new Date(nowMs).toISOString(),
      snippet: null,
      confidence: contact.confidence,
      verificationStatus: contact.email_status === "verified" || contact.email_status === "publicly_listed" ? contact.email_status : "unknown",
      freshnessDays: ageInDays(contact.last_verified_at ?? contact.created_at, nowMs),
    });
  }
  return items;
}

export function recommendAction(input: {
  intentLevel: string;
  contactCount: number;
  evidenceCount: number;
  conflicts: string[];
}): string {
  const actions: string[] = [];
  if (input.intentLevel === "high") {
    actions.push("Verify the published requirement and its deadline before contacting the named decision-maker.");
  } else if (input.intentLevel === "medium") {
    actions.push("Research the company's existing technology capabilities and confirm the business need before approaching technology leadership.");
  } else if (input.intentLevel === "low") {
    actions.push("Monitor for stronger intent evidence before starting outreach.");
  } else {
    actions.push("Collect additional evidence before deciding whether to approach this company.");
  }
  if (input.contactCount === 0) actions.push("No public decision-maker contact has been identified; identify one first.");
  if (input.evidenceCount < 2) actions.push("Only one source supports this opportunity; corroborate it before outreach.");
  if (input.conflicts.length) actions.push("Resolve conflicting signals before outreach.");
  return actions.join(" ");
}

const reasonSummary = (reasons: ScoreReason[]): string[] =>
  reasons.filter((reason) => reason.points > 0).map((reason) => `${reason.label}: +${reason.points}`);

export function buildOpportunityView(input: {
  lead: Lead;
  company: Company | null;
  signals: LeadSignal[];
  facts: CompanyFact[];
  contacts: Contact[];
  score: ScoreResult | null;
  nowMs?: number;
}): OpportunityView {
  const nowMs = input.nowMs ?? Date.now();
  const { lead, company } = input;
  const evidence = buildEvidence(input.signals, input.facts, input.contacts, nowMs);
  const level = input.score && lead.intent_level !== "unknown" ? lead.intent_level ?? "unknown" : "unknown";
  const breakdown = input.score?.breakdown ?? [];
  const explanation = breakdown.flatMap((dimension) => reasonSummary(dimension.reasons)).slice(0, 10);
  const statement = explanation.length
    ? explanation.join("; ")
    : "No scored evidence is available for this opportunity yet.";

  return {
    leadId: lead.id,
    company: {
      id: company?.id ?? lead.company_id ?? null,
      name: company?.name ?? lead.company ?? "Unknown",
      domain: company?.canonical_domain ?? null,
      website: company?.official_website ?? null,
      industry: company?.industry ?? null,
      description: company?.description ?? null,
      headquarters: company?.headquarters ?? null,
      companySize: company?.company_size ?? null,
      technologyFocus: company?.technology_focus ?? [],
      lastEnrichedAt: company?.last_enriched_at ?? null,
    },
    opportunity: {
      title: lead.title || statement,
      score: input.score?.score ?? lead.score,
      label: input.score?.label ?? lead.label,
      confidence: input.score?.confidence ?? lead.confidence ?? "unknown",
      intent: {
        level,
        category: lead.intent_category ?? "general_industry_relevance",
        confirmed: false,
        note: "Potential opportunity based on public signals. Buying intent is not confirmed.",
      },
      recommendedAction: recommendAction({
        intentLevel: level,
        contactCount: input.contacts.filter((c) => !!c.email).length,
        evidenceCount: input.signals.length + input.facts.length,
        conflicts: input.score?.conflicts ?? [],
      }),
      conflicts: input.score?.conflicts ?? [],
    },
    scoreBreakdown: breakdown,
    evidence,
    contacts: input.contacts,
    sourceUrl: lead.url,
  };
}
