const RULES: [RegExp, number][] = [
  [/\b(ai|llm|gen(erative)? ?ai|machine learning|rag|agents?)\b/i, 25],
  [/\b(blockchain|web3|smart contracts?|solidity|defi|tokeni[sz]ation|stablecoins?)\b/i, 20],
  [/\b(fintech|payments?|banking|insurance)\b/i, 15],
  [/\b(automation|chatbot|integration|modernization|migration)\b/i, 10],
  [/\b(contract|freelance|agency|outsourc\w*|consultan\w*|part[- ]time)\b/i, 15],
  [/\b(urgent|asap|immediately)\b/i, 5],
];

export function scoreLead(title: string, description: string, postedAt: string | null, hasEmail = false, hasBudget = false) {
  const text = `${title} ${description}`;
  let score = 0;
  for (const [re, pts] of RULES) if (re.test(text)) score += pts;
  if (description.length > 300) score += 5;
  if (hasEmail) score += 10;   // we can actually reach them
  if (hasBudget) score += 10;  // they stated money
  if (postedAt) {
    const days = (Date.now() - new Date(postedAt).getTime()) / 86_400_000;
    if (days <= 7) score += 10;
    else if (days <= 30) score += 5;
  }
  score = Math.min(100, score);
  const label = score >= 55 ? "hot" : score >= 30 ? "warm" : "cold";
  return { score, label };
}
