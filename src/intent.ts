import type { IntentCategory, IntentLevel, VerificationStatus } from "./types";

export interface IntentEvidence {
  snippet: string;
  matchedText: string;
  source: "title" | "description" | "ai";
  confidence: number;
  verificationStatus: VerificationStatus;
}

export interface IntentResult {
  level: IntentLevel;
  category: IntentCategory;
  confidence: number;
  rationale: string;
  evidence: IntentEvidence[];
}

export interface AiIntentSuggestion {
  level?: unknown;
  category?: unknown;
  rationale?: unknown;
  evidence?: unknown;
}

interface IntentRule {
  category: IntentCategory;
  level: IntentLevel;
  pattern: RegExp;
  confidence: number;
  rationale: string;
}

const RULES: IntentRule[] = [
  {
    category: "rfp_or_project_requirement",
    level: "high",
    pattern: /\bRFP\b|request for (?:proposal|quot(?:e|es)|tender)s?|invitation to tender/i,
    confidence: 0.92,
    rationale: "Source explicitly references a formal procurement request",
  },
  {
    category: "external_service_provider",
    level: "high",
    pattern: /(?:looking for|seeking|need|searching for|hiring|want to engage)\b[^.!?]{0,80}\b(?:agency|vendor|external (?:team|partner|provider|developer|development)|development partner|service provider|implementation partner|outsourc\w+|contract development)/i,
    confidence: 0.9,
    rationale: "Source explicitly states a search for an external service provider",
  },
  {
    category: "implementation_partner",
    level: "high",
    pattern: /\b(?:partner|partnering|collaborat\w+)\s+(?:with\s+)?(?:an?\s+)?(?:agency|vendor|development (?:company|partner|team)|implementation partner)/i,
    confidence: 0.85,
    rationale: "Source explicitly mentions an implementation partner",
  },
  {
    category: "recently_funded",
    level: "medium",
    pattern: /\b(?:rais(?:ed|ing)|secur(?:ed|ing)|closed)\b[^.!?]{0,70}\b(?:series\s+[a-e]\b|seed(?:\s+round|\s+funding)?|funding round|venture capital|\$\d+(?:\.\d+)?\s?[mb]\b)/i,
    confidence: 0.72,
    rationale: "Source reports recent funding, which may indicate expansion",
  },
  {
    category: "product_launch",
    level: "medium",
    pattern: /\b(?:launching|launch(?:ed|es)?|announc\w+)\b[^.!?]{0,70}\b(?:new|our|the)\b[^.!?]{0,40}\b(?:product|platform|application|app|service|protocol|network|solution)\b/i,
    confidence: 0.7,
    rationale: "Source announces a product or platform launch",
  },
  {
    category: "team_expansion",
    level: "medium",
    pattern: /\b(?:expanding|scaling|growing|building out)\b[^.!?]{0,50}\b(?:engineering|technical|development|data|ai|blockchain)\b[^.!?]{0,30}\bteam\b/i,
    confidence: 0.68,
    rationale: "Source describes an expansion of a technical team",
  },
  {
    category: "technical_hiring",
    level: "medium",
    pattern: /\b(?:we are hiring|multiple (?:positions|roles)|several (?:roles|positions)|hiring for (?:multiple|several))\b/i,
    confidence: 0.6,
    rationale: "Source reports multiple open positions",
  },
  {
    category: "technical_hiring",
    level: "low",
    pattern: /\b(?:engineer|developer|architect|devops|sre|data scientist|machine learning|blockchain|smart contract|frontend|backend|full stack)\b/i,
    confidence: 0.45,
    rationale: "Source contains a relevant technical role or technology reference",
  },
  {
    category: "general_industry_relevance",
    level: "low",
    pattern: /\b(?:ai|llm|generative|automation|fintech|payments?|web3|defi|chatbot|integration|rag)\b/i,
    confidence: 0.35,
    rationale: "Source contains general service-relevant terminology",
  },
];

const LEVEL_ORDER: IntentLevel[] = ["unknown", "low", "medium", "high"];

const snippetAround = (text: string, start: number, length: number): string => {
  const from = Math.max(0, start - 90);
  const to = Math.min(text.length, start + length + 90);
  return text.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 260);
};

const normalizeText = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function classifyIntent(input: {
  title: string;
  description: string;
  sourceKind?: string;
}): IntentResult {
  const title = input.title ?? "";
  const description = input.description ?? "";
  const evidence: IntentEvidence[] = [];
  let best: { rule: IntentRule; confidence: number } | null = null;

  for (const field of ["title", "description"] as const) {
    const text = field === "title" ? title : description;
    for (const rule of RULES) {
      const match = rule.pattern.exec(text);
      if (!match || !match[0]) continue;
      const confidence = field === "title" ? Math.min(1, rule.confidence + 0.03) : rule.confidence;
      evidence.push({
        snippet: snippetAround(text, match.index ?? 0, match[0].length),
        matchedText: match[0],
        source: field,
        confidence,
        verificationStatus: "publicly_listed",
      });
      if (!best || LEVEL_ORDER.indexOf(rule.level) > LEVEL_ORDER.indexOf(best.rule.level) ||
        (rule.level === best.rule.level && confidence > best.confidence)) {
        best = { rule, confidence };
      }
    }
  }

  if (!best) {
    return {
      level: "unknown",
      category: "general_industry_relevance",
      confidence: 0,
      rationale: "No evidence of buying intent or technical relevance was found",
      evidence: [],
    };
  }

  return {
    level: best.rule.level,
    category: best.rule.category,
    confidence: best.confidence,
    rationale: best.rule.rationale,
    evidence: evidence.slice(0, 6),
  };
}

export function mergeAiIntent(
  deterministic: IntentResult,
  suggestion: AiIntentSuggestion | null,
  sourceText: string
): { result: IntentResult; used: boolean } {
  if (!suggestion || !["unknown", "low", "medium", "high"].includes(String(suggestion.level))) {
    return { result: deterministic, used: false };
  }
  const allowedCategories: IntentCategory[] = [
    "external_service_provider", "rfp_or_project_requirement", "implementation_partner", "team_expansion",
    "product_launch", "recently_funded", "technical_hiring", "general_industry_relevance",
  ];
  const level = suggestion.level as IntentLevel;
  const category = allowedCategories.includes(suggestion.category as IntentCategory)
    ? (suggestion.category as IntentCategory)
    : "general_industry_relevance";
  const candidateSnippets = Array.isArray(suggestion.evidence)
    ? suggestion.evidence.filter((s): s is string => typeof s === "string").slice(0, 5)
    : [];
  const haystack = normalizeText(sourceText);
  const validated = candidateSnippets
    .map((snippet) => snippet.trim().slice(0, 260))
    .filter((snippet) => snippet.length >= 12 && haystack.includes(normalizeText(snippet)));
  if (!validated.length && level !== "unknown") return { result: deterministic, used: false };
  const currentIndex = LEVEL_ORDER.indexOf(deterministic.level);
  const suggestedIndex = LEVEL_ORDER.indexOf(level);
  if (suggestedIndex <= currentIndex) return { result: deterministic, used: false };
  if (suggestedIndex > currentIndex + 1) return { result: deterministic, used: false };
  const highRule = RULES.find((rule) => rule.level === "high" && rule.pattern.test(validated.join(" ")));
  const finalLevel: IntentLevel = highRule ? "high" : level;
  return {
    used: true,
    result: {
      level: finalLevel,
      category: highRule ? highRule.category : category,
      confidence: Math.min(0.75, Math.max(deterministic.confidence, 0.55)),
      rationale: typeof suggestion.rationale === "string" ? suggestion.rationale.slice(0, 240) : "AI-assisted classification validated against source text",
      evidence: [
        ...deterministic.evidence,
        ...validated.map((snippet) => ({
          snippet,
          matchedText: snippet,
          source: "ai" as const,
          confidence: 0.55,
          verificationStatus: "ai_generated" as VerificationStatus,
        })),
      ].slice(0, 8),
    },
  };
}
