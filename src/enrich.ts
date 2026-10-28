const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
const dec1 = (s: string) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => {
    if (d || h) { try { return String.fromCodePoint(d ? +d : parseInt(h, 16)); } catch { return m; } }
    return NAMED[n.toLowerCase()] ?? m;
  });
// twice, because some feeds double-encode (&amp;#x2F;)
export const decode = (s: string) => dec1(dec1(s ?? ""));

export function findEmail(t: string): string | null {
  const x = t.replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, ".");
  const m = x.match(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i);
  return m && !/\.(png|jpe?g|gif|svg|webp)$/i.test(m[0]) ? m[0].toLowerCase() : null;
}

// Rough conversion to USD per year, so budgets can be compared and filtered.
const CUR: Record<string, number> = { $: 1, "us$": 1, usd: 1, "€": 1.1, eur: 1.1, "£": 1.25, gbp: 1.25, "₹": 0.012, inr: 0.012 };
const C = "us\\$|\\$|usd|eur|gbp|inr|€|£|₹";
const N = "(\\d[\\d,]*(?:\\.\\d+)?)\\s?(k|lpa|lakhs?)?";
const RE = new RegExp(`(${C})\\s?${N}(?:\\s?(?:-|–|—|to)\\s?(?:${C})?\\s?${N})?(?:\\s?(?:/|per|a|an)\\s?(hr|hour|month|mo|year|yr|annum))?`, "gi");
const mult = (u?: string) => (!u ? 1 : /^k$/i.test(u) ? 1e3 : 1e5);

export function findBudget(t: string): { text: string; usd: number } | null {
  for (const m of t.matchAll(RE)) {
    const idx = m.index ?? 0;
    if (/rais|fund|series|valuation|revenue|arr\b|seed/i.test(t.slice(Math.max(0, idx - 30), idx))) continue;
    let a = parseFloat(m[2].replace(/,/g, "")) * mult(m[3]);
    const b = m[4] ? parseFloat(m[4].replace(/,/g, "")) * mult(m[5] ?? m[3]) : a;
    if (m[4] && !m[3] && m[5]) a *= mult(m[5]);
    const per = (m[6] ?? "").toLowerCase();
    const hourly = per === "hr" || per === "hour";
    const factor = hourly ? 2000 : per === "month" || per === "mo" ? 12 : 1;
    const top = Math.max(a, b);
    const usd = top * (CUR[m[1].toLowerCase()] ?? 1) * factor;
    if ((hourly ? top < 10 : usd < 1000) || usd > 2e6) continue;
    return { text: m[0].trim(), usd };
  }
  return null;
}
