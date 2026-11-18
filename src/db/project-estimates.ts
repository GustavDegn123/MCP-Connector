import { getCustomers } from "./customers.js";
import { DEFAULT_SPLIT, listPricingRules, type PricingRule } from "./pricing-rules.js";
import { COMPLETED_STATUS, getProjects, normalizeProjectType } from "./projects.js";
import { quoteActuals, round } from "./project-stats.js";
import { estimatedLineTotal } from "./quote-items.js";
import { getQuotesWithItemsForProjects, quotedPrice, representativeQuote, type QuoteWithItems } from "./quotes.js";
import { formatDKK } from "../lib/format.js";

// Prisestimat for en ny sag: lignende afsluttede sager (find_similar_projects) og organisationens prisregler
// (calculate_estimate). Alt filtrerer på org_id via db-laget. Alle beløb i DKK ekskl. moms.

// --- Fuzzy match på projekttype ---
// "tagudskiftning", "tagarbejde", "nyt tag" og "tag" er samme slags arbejde: typerne deles i ord, fyldord fjernes,
// og hvert ord føres tilbage til en kendt rod ("tagudskiftning" → "tag"). To typer matcher, hvis et ord fra hver
// har samme rod, eller det ene ord er begyndelsen af det andet (mindst 3 bogstaver).

const ROOTS = [
  "tag", "bad", "køkken", "mal", "gulv", "vindue", "dør", "facade", "kloak", "vvs", "el", "tømrer", "murer", "flise",
  "isoler", "tilbyg", "fraflyt", "carport", "terrasse", "hegn", "trappe", "loft", "kælder", "fundament", "dræn",
  "skorsten", "tapet", "puds", "beton", "asfalt", "belægning", "anneks", "garage", "altan", "vådrum", "toilet",
];
const FILLER = new Set([
  "nyt", "ny", "nye", "af", "og", "i", "på", "til", "med", "arbejde", "arbejder", "renovering", "udskiftning", "reparation",
  "istandsættelse", "total", "komplet", "projekt", "opgave", "sag", "mindre", "større", "hele", "det", "den", "en", "et",
]);

export function rootsOf(type: string): string[] {
  return normalizeProjectType(type)
    .split(/[^a-zæøå0-9]+/)
    .filter((word) => word && !FILLER.has(word))
    .map((word) => ROOTS.filter((r) => (r.length < 3 ? word === r : word.startsWith(r))).sort((a, b) => b.length - a.length)[0] ?? word);
}

export function projectTypesMatch(a: string, b: string): boolean {
  const left = rootsOf(a);
  const right = rootsOf(b);
  return left.some((x) => right.some((y) => x === y || (Math.min(x.length, y.length) >= 3 && (x.startsWith(y) || y.startsWith(x)))));
}

// --- Lignende afsluttede sager ---

export interface SimilarProject {
  project_id: string;
  title: string;
  customer_name: string | null;
  project_type: string;
  area_m2: number | null;
  quote_total: number;
  price_per_m2: number | null;
  completed_at: string | null;
  estimated_hours: number | null;
  // Fra registrerede faktiske timer; null, hvis der ikke er registreret noget.
  actual_hours: number | null;
  items_summary: string[];
}

export interface SimilarProjectsResult {
  project_type: string;
  matches: SimilarProject[];
  // Statistikken er over de viste sager med areal.
  statistics: { avg_price_per_m2: number | null; min_price_per_m2: number | null; max_price_per_m2: number | null; sample_size: number };
  total_matches: number;
  note?: string;
}

export interface SimilarProjectsQuery {
  projectType: string;
  areaM2?: number;
  maxResults?: number;
}

const MAX_ITEMS_IN_SUMMARY = 10;

function itemsSummary(quote: QuoteWithItems): string[] {
  const lines = quote.items.map((item) => `${item.description}: ${formatDKK(round(estimatedLineTotal(item)))}`);
  return lines.length > MAX_ITEMS_IN_SUMMARY ? [...lines.slice(0, MAX_ITEMS_IN_SUMMARY), `… og ${lines.length - MAX_ITEMS_IN_SUMMARY} linjer mere`] : lines;
}

export async function findSimilarProjects(orgId: string, { projectType, areaM2, maxResults = 5 }: SimilarProjectsQuery): Promise<SimilarProjectsResult> {
  const completed = await getProjects(orgId, { status: COMPLETED_STATUS });
  const candidates = completed.filter((p) => projectTypesMatch(projectType, p.type ?? p.title));
  const [quotes, customers] = candidates.length
    ? await Promise.all([getQuotesWithItemsForProjects(orgId, candidates.map((p) => p.id)), getCustomers(orgId)])
    : [[], []];

  const quotesByProject = new Map<string, QuoteWithItems[]>();
  for (const q of quotes) quotesByProject.set(q.quote.projectId, [...(quotesByProject.get(q.quote.projectId) ?? []), q]);
  const customerNames = new Map(customers.map((c) => [c.id, c.name]));

  const all = candidates.flatMap((project): SimilarProject[] => {
    const quote = representativeQuote(quotesByProject.get(project.id) ?? []);
    const total = quote ? quotedPrice(quote) : 0;
    if (!quote || total <= 0) return [];
    const area = project.squareMeters && project.squareMeters > 0 ? project.squareMeters : null;
    const actual = quoteActuals(quote);
    return [
      {
        project_id: project.id,
        title: project.title,
        customer_name: project.customerId ? (customerNames.get(project.customerId) ?? null) : null,
        project_type: project.type ?? project.title,
        area_m2: area,
        quote_total: round(total),
        price_per_m2: area ? round(total / area) : null,
        completed_at: project.completedAt,
        estimated_hours: quote.totals.estimatedHours > 0 ? round(quote.totals.estimatedHours) : null,
        actual_hours: actual && actual.hours > 0 ? round(actual.hours) : null,
        items_summary: itemsSummary(quote),
      },
    ];
  });

  // Med areal: tættest på først (sager uden areal sidst). Ellers nyeste først.
  const sorted =
    areaM2 && areaM2 > 0
      ? [...all].sort((a, b) => (a.area_m2 === null ? Infinity : Math.abs(a.area_m2 - areaM2)) - (b.area_m2 === null ? Infinity : Math.abs(b.area_m2 - areaM2)))
      : [...all].sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""));
  const matches = sorted.slice(0, maxResults);
  const prices = matches.map((m) => m.price_per_m2).filter((p): p is number => p !== null);

  return {
    project_type: normalizeProjectType(projectType),
    matches,
    statistics: {
      avg_price_per_m2: prices.length ? round(prices.reduce((sum, p) => sum + p, 0) / prices.length) : null,
      min_price_per_m2: prices.length ? Math.min(...prices) : null,
      max_price_per_m2: prices.length ? Math.max(...prices) : null,
      sample_size: prices.length,
    },
    total_matches: all.length,
    note: all.length
      ? undefined
      : `Der er ingen afsluttede sager med tilbud, der ligner "${projectType}". Kendte typer: ${[...new Set(completed.map((p) => p.type).filter(Boolean))].sort().join(", ") || "ingen"}.`,
  };
}

// --- Prisregel for en type: præcis match først, ellers den første regel, hvis type ligner ---

export async function findPricingRule(orgId: string, projectType: string): Promise<PricingRule | null> {
  const rules = await listPricingRules(orgId);
  const wanted = normalizeProjectType(projectType);
  return rules.find((r) => r.projectType === wanted) ?? rules.find((r) => projectTypesMatch(wanted, r.projectType)) ?? null;
}

// --- Kalkulation ---

export const MODIFIERS = {
  asbest: { pct: 0.15, description: "Tillæg for asbest (sanering og bortskaffelse)" },
  stillads: { pct: 0.1, description: "Tillæg for stillads" },
  lang_kørsel: { pct: 0.05, description: "Tillæg for lang kørsel (over 30 km)" },
} as const;
type ModifierKey = keyof typeof MODIFIERS;

// "Lang kørsel", "lang-korsel" og "LANG_KØRSEL" er samme modifier.
function modifierKey(raw: string): ModifierKey | null {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/korsel$/, "kørsel");
  return Object.hasOwn(MODIFIERS, key) ? (key as ModifierKey) : null;
}

export interface EstimateInput {
  projectType: string;
  areaM2: number;
  modifiers?: string[];
}

export interface Estimate {
  total: number | null;
  price_per_m2: number | null;
  breakdown: { description: string; amount: number }[];
  based_on: {
    pricing_rule: boolean;
    pricing_rule_type: string | null;
    // Til prisgrundlaget på tilbudslinjer (db/price-sources.ts).
    pricing_rule_id: string | null;
    historical_projects: number;
    avg_historical_price_per_m2: number | null;
  };
  confidence: "high" | "medium" | "low";
  modifiers_applied: string[];
  modifiers_ignored: string[];
  message?: string;
  notes: string[];
}

export const NO_ESTIMATE_DATA = "Ingen data til estimering — angiv pris manuelt";

export async function calculateEstimate(orgId: string, { projectType, areaM2, modifiers = [] }: EstimateInput): Promise<Estimate> {
  const [rule, history] = await Promise.all([findPricingRule(orgId, projectType), findSimilarProjects(orgId, { projectType, areaM2, maxResults: 10 })]);
  const historyAvg = history.statistics.avg_price_per_m2;
  const notes: string[] = [];

  const rulePrice =
    rule?.defaultPricePerUnit ?? (rule?.minPricePerUnit != null && rule?.maxPricePerUnit != null ? (rule.minPricePerUnit + rule.maxPricePerUnit) / 2 : null);
  const hasRule = rulePrice !== null;
  const hasHistory = historyAvg !== null;
  const pricePerUnit = rulePrice ?? historyAvg;

  const applied: ModifierKey[] = [];
  const ignored: string[] = [];
  for (const raw of modifiers) {
    const key = modifierKey(raw);
    if (key && !applied.includes(key)) applied.push(key);
    else if (!key) ignored.push(raw);
  }
  if (ignored.length) console.info(`calculate_estimate: ukendte modifiers ignoreret: ${ignored.join(", ")}`);

  const basedOn = {
    pricing_rule: hasRule,
    pricing_rule_type: hasRule ? rule!.projectType : null,
    pricing_rule_id: hasRule ? rule!.id : null,
    historical_projects: history.statistics.sample_size,
    avg_historical_price_per_m2: historyAvg,
  };

  if (pricePerUnit === null || !(areaM2 > 0)) {
    return {
      total: null,
      price_per_m2: null,
      breakdown: [],
      based_on: basedOn,
      confidence: "low",
      modifiers_applied: [],
      modifiers_ignored: ignored,
      message: areaM2 > 0 ? NO_ESTIMATE_DATA : "Arealet mangler — angiv m² for at beregne et estimat",
      notes,
    };
  }

  if (hasRule && rule!.defaultPricePerUnit === null) notes.push("Prisreglen har ingen standardpris; midten af minimum og maksimum er brugt.");
  if (hasRule && hasHistory && Math.abs(historyAvg! - rulePrice!) / rulePrice! > 0.25) {
    notes.push(`Historikken (${formatDKK(historyAvg!)}/m²) afviger mere end 25 % fra prisreglen (${formatDKK(rulePrice!)}/m²).`);
  }
  if (rule && (rule.unit ?? "m2") !== "m2") notes.push(`Prisreglen er pr. ${rule.unit}, men er ganget med arealet i m².`);

  // Basis fordeles på materialer, arbejdsløn og dækningsbidrag; rest efter afrunding lægges på dækningsbidraget, så posterne summer.
  const split = rule ?? DEFAULT_SPLIT;
  const base = Math.round(areaM2 * pricePerUnit);
  const materials = Math.round(base * split.materialPct);
  const labor = Math.round(base * split.laborPct);
  const breakdown = [
    { description: `Materialer (${Math.round(split.materialPct * 100)} %)`, amount: materials },
    { description: `Arbejdsløn (${Math.round(split.laborPct * 100)} %)`, amount: labor },
    { description: `Dækningsbidrag (${Math.round(split.marginPct * 100)} %)`, amount: base - materials - labor },
    ...applied.map((key) => ({ description: `${MODIFIERS[key].description} +${Math.round(MODIFIERS[key].pct * 100)} %`, amount: Math.round(base * MODIFIERS[key].pct) })),
  ];
  const total = breakdown.reduce((sum, line) => sum + line.amount, 0);

  return {
    total,
    price_per_m2: round(total / areaM2),
    breakdown,
    based_on: basedOn,
    confidence: hasRule && hasHistory ? "high" : "medium",
    modifiers_applied: applied,
    modifiers_ignored: ignored,
    notes,
  };
}
