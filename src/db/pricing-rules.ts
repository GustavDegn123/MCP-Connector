import { toNumber } from "../lib/parse.js";
import { normalizeProjectType } from "./projects.js";
import { constructionDb } from "./supabase.js";

// Prisregler (construction.pricing_rules): organisationens egne priser pr. projekttype, som calculate_estimate bygger på.
// Én regel pr. (org_id, project_type); typen gemmes normaliseret som på sager. Andelene er brøker (0.40 = 40 %) og skal summe til 1.

export interface PricingRule {
  id: string;
  orgId: string;
  projectType: string;
  unit: string;
  minPricePerUnit: number | null;
  maxPricePerUnit: number | null;
  defaultPricePerUnit: number | null;
  materialPct: number;
  laborPct: number;
  marginPct: number;
  notes: string | null;
  updatedAt: string | null;
}

export interface PricingRuleInput {
  projectType: string;
  defaultPricePerUnit?: number | null;
  minPricePerUnit?: number | null;
  maxPricePerUnit?: number | null;
  materialPct?: number;
  laborPct?: number;
  marginPct?: number;
  notes?: string | null;
}

export const DEFAULT_SPLIT = { materialPct: 0.4, laborPct: 0.5, marginPct: 0.1 } as const;

const COLUMNS =
  "id, org_id, project_type, unit, min_price_per_unit, max_price_per_unit, default_price_per_unit, material_pct, labor_pct, margin_pct, notes, updated_at";

function toRule(row: any): PricingRule {
  return {
    id: row.id,
    orgId: row.org_id,
    projectType: row.project_type,
    unit: row.unit ?? "m2",
    minPricePerUnit: toNumber(row.min_price_per_unit),
    maxPricePerUnit: toNumber(row.max_price_per_unit),
    defaultPricePerUnit: toNumber(row.default_price_per_unit),
    materialPct: toNumber(row.material_pct) ?? DEFAULT_SPLIT.materialPct,
    laborPct: toNumber(row.labor_pct) ?? DEFAULT_SPLIT.laborPct,
    marginPct: toNumber(row.margin_pct) ?? DEFAULT_SPLIT.marginPct,
    notes: row.notes ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

// Forventelige stop ved oprettelse (fx andele der ikke summer til 100 %); beskeden går direkte til AI'en.
export class PricingRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PricingRuleError";
  }
}

export async function listPricingRules(orgId: string): Promise<PricingRule[]> {
  const { data, error } = await constructionDb().from("pricing_rules").select(COLUMNS).eq("org_id", orgId).order("project_type");
  if (error) throw new Error(`Kunne ikke hente prisregler: ${error.message}`);
  return (data ?? []).map(toRule);
}

export async function getPricingRule(orgId: string, projectType: string): Promise<PricingRule | null> {
  const { data, error } = await constructionDb()
    .from("pricing_rules")
    .select(COLUMNS)
    .eq("org_id", orgId)
    .eq("project_type", normalizeProjectType(projectType))
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente prisregel: ${error.message}`);
  return data ? toRule(data) : null;
}

// Opretter reglen eller opdaterer den eksisterende for typen; felter, der ikke angives, beholder deres værdi.
export async function setPricingRule(orgId: string, input: PricingRuleInput): Promise<{ rule: PricingRule; created: boolean }> {
  const projectType = normalizeProjectType(input.projectType);
  if (!projectType) throw new PricingRuleError("Angiv en projekttype.");
  const current = await getPricingRule(orgId, projectType);
  const pick = <T>(value: T | undefined, fallback: T) => (value === undefined ? fallback : value);

  const merged = {
    defaultPricePerUnit: pick(input.defaultPricePerUnit, current?.defaultPricePerUnit ?? null),
    minPricePerUnit: pick(input.minPricePerUnit, current?.minPricePerUnit ?? null),
    maxPricePerUnit: pick(input.maxPricePerUnit, current?.maxPricePerUnit ?? null),
    materialPct: pick(input.materialPct, current?.materialPct ?? DEFAULT_SPLIT.materialPct),
    laborPct: pick(input.laborPct, current?.laborPct ?? DEFAULT_SPLIT.laborPct),
    marginPct: pick(input.marginPct, current?.marginPct ?? DEFAULT_SPLIT.marginPct),
    notes: pick(input.notes, current?.notes ?? null),
  };

  const sum = merged.materialPct + merged.laborPct + merged.marginPct;
  if (Math.abs(sum - 1) > 0.001) {
    throw new PricingRuleError(
      `Materialer (${pct(merged.materialPct)}), arbejdsløn (${pct(merged.laborPct)}) og dækningsbidrag (${pct(merged.marginPct)}) skal tilsammen give 100 %, men giver ${pct(sum)}. Angiv alle tre andele.`,
    );
  }
  const { minPricePerUnit: min, maxPricePerUnit: max, defaultPricePerUnit: def } = merged;
  if (min !== null && max !== null && min > max) throw new PricingRuleError("Minimumsprisen er højere end maksimumsprisen.");
  if (def !== null && ((min !== null && def < min) || (max !== null && def > max))) {
    throw new PricingRuleError("Standardprisen ligger uden for minimum og maksimum.");
  }
  if (def === null && min === null && max === null) throw new PricingRuleError("Angiv mindst en standardpris (default_price_per_unit).");

  const row = {
    org_id: orgId,
    project_type: projectType,
    default_price_per_unit: merged.defaultPricePerUnit,
    min_price_per_unit: merged.minPricePerUnit,
    max_price_per_unit: merged.maxPricePerUnit,
    material_pct: merged.materialPct,
    labor_pct: merged.laborPct,
    margin_pct: merged.marginPct,
    notes: merged.notes,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await constructionDb().from("pricing_rules").upsert(row, { onConflict: "org_id,project_type" }).select(COLUMNS).single();
  if (error) throw new Error(`Kunne ikke gemme prisregel: ${error.message}`);
  return { rule: toRule(data), created: !current };
}

const pct = (value: number) => `${Math.round(value * 1000) / 10} %`;
