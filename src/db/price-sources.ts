import * as z from "zod/v4";
import { formatDKK } from "../lib/format.js";
import { getIntelligenceItem } from "./intelligence.js";
import { getPricingRule, listPricingRules } from "./pricing-rules.js";
import type { Estimate } from "./project-estimates.js";
import { getProject } from "./projects.js";

// Prisgrundlag pr. tilbudslinje (construction.quote_items.source_*, supabase/033_quote_item_price_sources.sql): hvorfra prisen
// kommer, en kort begrundelse og hvor sikker den er. Vises kun internt på tilbudssiden; PDF og tilbudsmail bruger det aldrig.

export const PRICE_SOURCE_TYPES = ["pricelist", "historical", "ai_estimate", "manual"] as const;
export type PriceSourceType = (typeof PRICE_SOURCE_TYPES)[number];
export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export const SOURCE_REFERENCE_KINDS = ["pricing_rule", "intelligence_item", "project"] as const;
export interface SourceReference {
  kind: (typeof SOURCE_REFERENCE_KINDS)[number];
  id: string;
  label: string;
}

export interface PriceSource {
  type: PriceSourceType;
  reference: SourceReference | null;
  reasoning: string | null;
  // null for manuelle priser: de er sat af en person, ikke estimeret.
  confidence: Confidence | null;
}

export const REASONING_MAX = 1000;

// Det, AI'en angiver pr. linje i create_quote og update_quote_item. reference er et navn eller id, som serveren slår op og
// gemmer som en reference til organisationens eget element (resolvePriceSource).
export const priceSourceInputSchema = z
  .object({
    type: z
      .enum(PRICE_SOURCE_TYPES)
      .describe(
        "pricelist: prisen kommer fra en prisregel (calculate_estimate/manage_pricing_rules) eller en prisliste i Intelligens; " +
          "historical: fra en eller flere tidligere sager (find_similar_projects/get_project_type_stats); " +
          "ai_estimate: dit eget skøn uden organisationens data; manual: brugeren har sagt prisen",
      ),
    reference: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "pricelist: prisreglens projekttype (fx 'malerarbejde') eller Intelligens-elementets id; " +
          "historical: id på den sag, prisen bygger på (fra find_similar_projects), eller udelad, hvis det er et gennemsnit af flere sager; " +
          "ai_estimate og manual: udelad",
      ),
    reasoning: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe(
        "Kort, konkret begrundelse med tallene, fx 'Prisregel malerarbejde: 180 kr/m² × 85 m²', 'Som sag Vestergade 12 (2024): 42 timer for 70 m²' " +
          "eller ved ai_estimate grundlaget, fx 'Typisk pris for malerarbejde i København er 150-200 kr/m²; 85 m² × 175 kr'",
      ),
    confidence: z
      .enum(CONFIDENCE_LEVELS)
      .describe("high: organisationens egen prisregel eller flere sammenlignelige sager; medium: én sag eller en prisregel, der kun passer delvist; low: skøn"),
  })
  .describe("Hvorfra linjens pris kommer. Vises internt på tilbudssiden, aldrig for kunden");
export type PriceSourceInput = z.output<typeof priceSourceInputSchema>;

// Forventelig fejl ved en ugyldig reference; beskeden går direkte til AI'en, så den kan rette input.
export class PriceSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceSourceError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Slår referencen op i organisationens egne data og gemmer id og visningsnavn. Kaster PriceSourceError, når en reference
// til en prisliste eller sag ikke findes, så AI'en ikke kan henvise til en kilde, der ikke findes.
export async function resolvePriceSource(orgId: string, input: PriceSourceInput): Promise<PriceSource> {
  const base = { type: input.type, reasoning: input.reasoning, reference: null };
  const ref = input.reference?.trim();

  if (input.type === "manual") return { ...base, confidence: null };
  if (input.type === "ai_estimate" || !ref) {
    if (input.type === "pricelist") throw new PriceSourceError("En pris fra en prisliste skal have reference: prisreglens projekttype eller Intelligens-elementets id.");
    return { ...base, confidence: input.confidence };
  }

  if (input.type === "pricelist") {
    if (UUID.test(ref)) {
      const item = await getIntelligenceItem(orgId, ref);
      if (item) return { ...base, confidence: input.confidence, reference: { kind: "intelligence_item", id: item.id, label: item.name } };
    }
    const rule = await getPricingRule(orgId, ref);
    if (!rule) {
      const known = (await listPricingRules(orgId)).map((r) => r.projectType);
      throw new PriceSourceError(
        `Prislisten '${ref}' findes ikke. ${known.length ? `Organisationens prisregler: ${known.join(", ")}.` : "Organisationen har ingen prisregler."} Brug type 'ai_estimate' eller 'historical', hvis prisen ikke kommer fra en prisregel.`,
      );
    }
    return { ...base, confidence: input.confidence, reference: { kind: "pricing_rule", id: rule.id, label: `Prisregel: ${rule.projectType}` } };
  }

  // historical
  const project = UUID.test(ref) ? await getProject(orgId, ref) : null;
  if (!project) throw new PriceSourceError(`Sagen '${ref}' findes ikke. Angiv sagens id fra find_similar_projects, eller udelad reference ved et gennemsnit af flere sager.`);
  return { ...base, confidence: input.confidence, reference: { kind: "project", id: project.id, label: project.title } };
}

// Når en bruger (eller AI'en på brugerens vegne) retter en pris uden at angive grundlaget.
export function manualPriceSource(reasoning = "Prisen er rettet af en bruger."): PriceSource {
  return { type: "manual", reference: null, reasoning, confidence: null };
}

// Grundlaget for en pris beregnet af calculate_estimate (salgsagenten og "Nyt tilbud"): prisregel, ellers historikkens gennemsnit.
// share: linjens andel af estimatets total, når totalen er fordelt på flere linjer. null uden estimat.
export function priceSourceFromEstimate(estimate: Estimate | null, areaM2: number | null, share = 1): PriceSource | null {
  if (!estimate?.total || !estimate.price_per_m2) return null;
  const { based_on: basis } = estimate;
  const area = areaM2 ? `${new Intl.NumberFormat("da-DK", { maximumFractionDigits: 1 }).format(areaM2)} m²` : null;
  const part = share < 1 ? ` Linjen er ${Math.round(share * 100)} % af det samlede estimat.` : "";
  const modifiers = estimate.modifiers_applied.length ? ` Inkl. tillæg: ${estimate.modifiers_applied.join(", ")}.` : "";
  const history = basis.historical_projects
    ? ` ${basis.historical_projects} tidligere ${basis.historical_projects === 1 ? "sag" : "sager"} af typen ligger i snit på ${formatDKK(basis.avg_historical_price_per_m2 ?? 0)}/m².`
    : "";

  if (basis.pricing_rule && basis.pricing_rule_type) {
    const reasoning = `Prisregel ${basis.pricing_rule_type}: ${formatDKK(estimate.price_per_m2)}/m²${area ? ` × ${area}` : ""} (inkl. materialer, arbejdsløn og dækningsbidrag).${modifiers}${history}${part}`;
    return {
      type: "pricelist",
      reference: basis.pricing_rule_id ? { kind: "pricing_rule", id: basis.pricing_rule_id, label: `Prisregel: ${basis.pricing_rule_type}` } : null,
      reasoning: reasoning.slice(0, REASONING_MAX),
      confidence: estimate.confidence,
    };
  }
  const reasoning = `Gennemsnit af ${basis.historical_projects} afsluttede ${basis.historical_projects === 1 ? "sag" : "sager"} af samme type: ${formatDKK(basis.avg_historical_price_per_m2 ?? estimate.price_per_m2)}/m²${area ? ` × ${area}` : ""}.${modifiers}${part}`;
  return { type: "historical", reference: null, reasoning: reasoning.slice(0, REASONING_MAX), confidence: estimate.confidence };
}

// Claudes eget skøn i salgsagenten (estimated_total uden prisregel eller historik).
export function aiEstimatePriceSource(reasoning: string | null | undefined, share = 1): PriceSource {
  const base = reasoning?.trim() || "AI'ens skøn ud fra henvendelsen og danske markedspriser; ingen prisregel eller tidligere sager at bygge på.";
  const part = share < 1 ? ` Linjen er ${Math.round(share * 100)} % af det samlede skøn.` : "";
  return { type: "ai_estimate", reference: null, reasoning: `${base}${part}`.slice(0, REASONING_MAX), confidence: "low" };
}

// --- Databasekolonner ---

export const PRICE_SOURCE_COLUMNS = "source_type, source_reference, reasoning, confidence";

const isType = (value: unknown): value is PriceSourceType => PRICE_SOURCE_TYPES.includes(value as PriceSourceType);
const isConfidence = (value: unknown): value is Confidence => CONFIDENCE_LEVELS.includes(value as Confidence);

function toReference(value: unknown): SourceReference | null {
  if (!value || typeof value !== "object") return null;
  const { kind, id, label } = value as Record<string, unknown>;
  if (!SOURCE_REFERENCE_KINDS.includes(kind as SourceReference["kind"]) || typeof id !== "string" || typeof label !== "string") return null;
  return { kind: kind as SourceReference["kind"], id, label };
}

// null når linjen ikke har et registreret grundlag (fx linjer fra før migration 033).
export function priceSourceFromRow(row: Record<string, unknown>): PriceSource | null {
  if (!isType(row.source_type)) return null;
  return {
    type: row.source_type,
    reference: toReference(row.source_reference),
    reasoning: typeof row.reasoning === "string" ? row.reasoning : null,
    confidence: isConfidence(row.confidence) ? row.confidence : null,
  };
}

// null rydder grundlaget.
export function priceSourceToRow(source: PriceSource | null): Record<string, unknown> {
  return {
    source_type: source?.type ?? null,
    source_reference: source?.reference ?? null,
    reasoning: source?.reasoning?.slice(0, REASONING_MAX) ?? null,
    confidence: source?.confidence ?? null,
  };
}
