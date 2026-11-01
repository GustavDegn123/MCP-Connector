import { COMPLETED_STATUS, getProjects, normalizeProjectType } from "./projects.js";
import { actualLineTotal, estimatedLineTotal } from "./quote-items.js";
import { getQuotesWithItemsForProjects, quotedPrice, representativeQuote, type QuoteWithItems } from "./quotes.js";

// Nøgletal på tværs af sager: faktiske tal for et tilbud og gennemsnit pr. projekttype over afsluttede sager.
// Bruges af get_project_type_stats (connectors/construction/tools.ts) og /api/projects/stats. Alle beløb i DKK.

export const round = (value: number, decimals = 2) => Math.round(value * 10 ** decimals) / 10 ** decimals;
const average = (values: number[]) => (values.length ? round(values.reduce((sum, v) => sum + v, 0) / values.length) : null);

export interface QuoteActuals {
  // Kun linjer med faktiske tal tæller, så en halvt registreret sag ikke ser ud til at ligge under budget.
  basedOnItems: number;
  hours: number;
  materials: number;
  estimatedCost: number;
  actualCost: number;
  // (faktisk − estimeret) / estimeret i procent; null med estimat på 0.
  deviationPct: number | null;
}

// Faktiske tal for tilbuddet; null, hvis ingen linjer har faktiske timer eller materialer.
export function quoteActuals(quote: QuoteWithItems): QuoteActuals | null {
  const items = quote.items.filter((item) => actualLineTotal(item) !== null);
  if (!items.length) return null;
  const estimatedCost = items.reduce((sum, i) => sum + estimatedLineTotal(i), 0);
  const actualCost = items.reduce((sum, i) => sum + (actualLineTotal(i) ?? 0), 0);
  return {
    basedOnItems: items.length,
    hours: items.reduce((sum, i) => sum + (i.actualHours ?? 0), 0),
    materials: items.reduce((sum, i) => sum + (i.actualMaterials ?? 0), 0),
    estimatedCost,
    actualCost,
    deviationPct: estimatedCost > 0 ? round(((actualCost - estimatedCost) / estimatedCost) * 100, 1) : null,
  };
}

// Gennemsnit over afsluttede sager af typen. Faktiske tal tæller kun for sager, hvor der er registreret faktiske timer
// eller materialer; antallet af sager bag hvert gennemsnit står ved siden af, så det er tydeligt, hvor solidt tallet er.
export async function getProjectTypeStats(orgId: string, type: string) {
  const normalized = normalizeProjectType(type);
  const projects = await getProjects(orgId, { status: COMPLETED_STATUS, type: normalized });
  if (!projects.length) {
    const knownTypes = [...new Set((await getProjects(orgId, { status: COMPLETED_STATUS })).map((p) => p.type).filter((t): t is string => Boolean(t)))].sort();
    return {
      type: normalized,
      completedProjects: 0,
      note: "Der er ingen afsluttede sager af denne type endnu, så der er ingen historik at basere priser på.",
      knownTypes,
    };
  }

  const quotesByProject = new Map<string, QuoteWithItems[]>();
  for (const q of await getQuotesWithItemsForProjects(orgId, projects.map((p) => p.id))) {
    quotesByProject.set(q.quote.projectId, [...(quotesByProject.get(q.quote.projectId) ?? []), q]);
  }

  const rows = projects.flatMap((project) => {
    const quote = representativeQuote(quotesByProject.get(project.id) ?? []);
    return quote ? [{ project, quote, actual: quoteActuals(quote) }] : [];
  });

  const m2 = (row: (typeof rows)[number]) => row.project.squareMeters ?? 0;
  const withArea = rows.filter((r) => m2(r) > 0);
  const withActual = rows.filter((r) => r.actual !== null);
  const withAreaAndActual = withActual.filter((r) => m2(r) > 0);

  return {
    type: normalized,
    currency: "DKK",
    completedProjects: projects.length,
    projectsWithQuote: rows.length,
    averages: {
      quotedPricePerSquareMeter: { value: average(withArea.map((r) => quotedPrice(r.quote) / m2(r))), basedOnProjects: withArea.length },
      actualCostPerSquareMeter: { value: average(withAreaAndActual.map((r) => r.actual!.actualCost / m2(r))), basedOnProjects: withAreaAndActual.length },
      quotedTotal: { value: average(rows.map((r) => quotedPrice(r.quote))), basedOnProjects: rows.length },
      estimatedHours: { value: average(rows.map((r) => r.quote.totals.estimatedHours)), basedOnProjects: rows.length },
      actualHours: { value: average(withActual.map((r) => r.actual!.hours)), basedOnProjects: withActual.length },
      estimatedMaterials: { value: average(rows.map((r) => r.quote.totals.estimatedMaterials)), basedOnProjects: rows.length },
      actualMaterials: { value: average(withActual.map((r) => r.actual!.materials)), basedOnProjects: withActual.length },
      squareMeters: { value: average(withArea.map(m2)), basedOnProjects: withArea.length },
      hoursPerSquareMeter: { value: average(withAreaAndActual.map((r) => r.actual!.hours / m2(r))), basedOnProjects: withAreaAndActual.length },
    },
    projects: rows.slice(0, 20).map(({ project, quote, actual }) => ({
      id: project.id,
      title: project.title,
      squareMeters: project.squareMeters,
      completedAt: project.completedAt,
      quotedTotal: round(quotedPrice(quote)),
      estimatedHours: round(quote.totals.estimatedHours),
      actualHours: actual ? round(actual.hours) : null,
      actualCost: actual ? round(actual.actualCost) : null,
    })),
  };
}
