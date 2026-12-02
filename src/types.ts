export type IntentLevel = "high" | "medium" | "low" | "unknown";

export type IntentCategory =
  | "external_service_provider"
  | "rfp_or_project_requirement"
  | "implementation_partner"
  | "team_expansion"
  | "product_launch"
  | "recently_funded"
  | "technical_hiring"
  | "general_industry_relevance";

export type VerificationStatus =
  | "verified"
  | "publicly_listed"
  | "ai_generated"
  | "inferred"
  | "unknown";

export type EmailStatus =
  | "verified"
  | "publicly_listed"
  | "inferred"
  | "unverified"
  | "invalid"
  | "unknown";

export type JobStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "queue_failed"
  | "retry_scheduled"
  | "dead_letter";

export type FeedbackType =
  | "relevant"
  | "irrelevant"
  | "contacted"
  | "responded"
  | "meeting"
  | "converted"
  | "not_interested"
  | "incorrect_information";

export type JobKind = "score_lead" | "enrich_company" | "collect";

export interface Principal {
  userId: string;
  tenantId: string;
  role: "admin" | "member";
  legacy: boolean;
}

export interface RawLead {
  source: string;
  external_id: string;
  company: string;
  title: string;
  url: string | null;
  description: string;
  posted_at: string | null;
}

export interface Lead {
  id: string;
  tenant_id: string;
  source: string;
  external_id: string;
  company: string;
  title: string;
  url: string | null;
  description: string;
  posted_at: string | null;
  score: number;
  label: string;
  status: string;
  notes: string;
  next_follow_up: string | null;
  created_at: string;
  email: string | null;
  budget_text: string | null;
  budget_usd: number | null;
  company_id: string | null;
  intent_level: IntentLevel | null;
  intent_category: IntentCategory | null;
  confidence: string | null;
  score_breakdown: ScoreDimension[] | null;
  last_scored_at: string | null;
  updated_at: string | null;
  industry?: string | null;
}

export interface Company {
  id: string;
  tenant_id: string;
  name: string;
  normalized_name: string;
  canonical_domain: string | null;
  official_website: string | null;
  industry: string | null;
  description: string | null;
  headquarters: string | null;
  company_size: string | null;
  technology_focus: string[];
  business_model: string | null;
  last_enriched_at: string | null;
  merged_into: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface CompanyFact {
  id?: string;
  tenant_id: string;
  company_id: string;
  field: string;
  value: string;
  source_name: string;
  source_url: string | null;
  verification_status: VerificationStatus;
  observed_at: string;
  verified_at: string | null;
}

export interface Contact {
  id?: string;
  tenant_id: string;
  company_id: string;
  name: string | null;
  designation: string | null;
  contact_type: string;
  email: string | null;
  email_status: EmailStatus;
  profile_url: string | null;
  source_url: string | null;
  confidence: number;
  last_verified_at: string | null;
  created_at?: string;
}

export interface LeadSignal {
  id?: string;
  tenant_id: string;
  lead_id: string;
  company_id: string | null;
  source_code: string;
  source_name: string;
  source_url: string | null;
  source_external_id: string;
  signal_category: IntentCategory;
  intent_level: IntentLevel;
  title: string | null;
  summary: string;
  evidence_text: string;
  published_at: string | null;
  discovered_at: string;
  confidence: number;
  raw: Record<string, unknown>;
  created_at?: string;
}

export interface ScoreReason {
  label: string;
  points: number;
  detail?: string;
  source?: string;
  sourceUrl?: string | null;
  snippet?: string | null;
}

export interface ScoreDimension {
  dimension: string;
  weight: number;
  awarded: number;
  reasons: ScoreReason[];
}

export interface ScoreRecord {
  id?: string;
  tenant_id: string;
  lead_id: string;
  company_id: string | null;
  score: number;
  label: string;
  breakdown: ScoreDimension[];
  intent_level: IntentLevel;
  confidence: string;
  conflicts: string[];
  model_version: string;
  run_id?: string;
  created_at?: string;
}

export interface Job {
  id: string;
  tenant_id: string;
  kind: JobKind;
  subject_id: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  idempotency_key: string;
  next_run_at: string | null;
  locked_until: string | null;
  last_error: string | null;
  payload: Record<string, unknown>;
  created_at: string;
  updated_at: string | null;
  completed_at: string | null;
  publish_status?: "queued" | "queue_failed" | "queue_sent" | "cancelled";
  publish_error?: string | null;
  published_at?: string | null;
}

export interface Feedback {
  id?: string;
  tenant_id: string;
  lead_id: string;
  company_id: string | null;
  user_id: string;
  feedback_type: FeedbackType;
  note: string | null;
  created_at?: string;
}

export interface EvidenceItem {
  id: string;
  statement: string;
  kind: string;
  sourceName: string;
  sourceUrl: string | null;
  publishedAt: string | null;
  discoveredAt: string;
  snippet: string | null;
  confidence: number;
  verificationStatus: VerificationStatus;
  freshnessDays: number | null;
}

export interface OpportunityView {
  leadId: string;
  company: {
    id: string | null;
    name: string;
    domain: string | null;
    website: string | null;
    industry: string | null;
    description: string | null;
    headquarters: string | null;
    companySize: string | null;
    technologyFocus: string[];
    lastEnrichedAt: string | null;
  };
  opportunity: {
    title: string;
    score: number;
    label: string;
    confidence: string;
    intent: {
      level: IntentLevel;
      category: IntentCategory;
      confirmed: false;
      note: string;
    };
    recommendedAction: string;
    conflicts: string[];
  };
  scoreBreakdown: ScoreDimension[];
  evidence: EvidenceItem[];
  contacts: Contact[];
  sourceUrl: string | null;
}
