import { rootsOf } from "../../db/project-estimates.js";
import { getUnbilledProjects } from "../../db/project-invoices.js";
import { round } from "../../db/project-stats.js";
import { addDays, daysBetween, today } from "../../lib/listing.js";
import { filterErpData, isFiltered, matchingProjectIds, NO_FILTER, type OverviewFilter } from "./filters.js";
import { type ErpData, type ErpInvoice, loadErpData, SOURCE_NAMES } from "./sources.js";

// Økonomi-fanen på Overblik (GET /api/overview/economy): omsætning, dækningsbidrag og -grad, forfaldne fordringer,
// omsætning pr. måned, dækningsgrad pr. opgavetype, fordringer efter alder og udført arbejde, der ikke er faktureret.
//
// Omsætning og fordringer tages fra regnskabssystemet (e-conomic, Dinero), når det er tilkoblet; ellers fra sagssystemet
// (Ordrestyring.dk, Minuba). Begge tælles aldrig med samtidig, da sagssystemets fakturaer typisk også er bogført i regnskabet.
// Dækningsbidrag kræver omkostninger; den eneste kilde, der leverer dem, er Minubas leverandørfakturaer, så DB er omsætning
// minus leverandørfakturaer (egen løn indgår ikke). Uden omkostninger er DB og DG null med en forklaring.
// Beløb i DKK; omsætning ekskl. moms, når kilden oplyser det, fordringer inkl. moms (det, kunden skylder).

export const PERIODS = {
  week: { days: 7, label: "Uge" },
  month: { days: 30, label: "Måned" },
  quarter: { days: 91, label: "Kvartal" },
  "6m": { days: 182, label: "6 måneder" },
  "12m": { days: 365, label: "12 måneder" },
} as const;
export type PeriodKey = keyof typeof PERIODS;
export const PERIOD_KEYS = Object.keys(PERIODS) as PeriodKey[];
export const DEFAULT_PERIOD: PeriodKey = "12m";

export interface PeriodRange {
  key: PeriodKey;
  label: string;
  // YYYY-MM-DD, begge inklusive.
  from: string;
  to: string;
  // Den lige så lange periode før, til udviklingen.
  previousFrom: string;
  previousTo: string;
}

export function periodRange(key: PeriodKey, now = today()): PeriodRange {
  const { days, label } = PERIODS[key];
  const from = addDays(now, -(days - 1));
  const previousTo = addDays(from, -1);
  return { key, label, from, to: now, previousFrom: addDays(previousTo, -(days - 1)), previousTo };
}

const within = (day: string | null, from: string, to: string): day is string => Boolean(day && day >= from && day <= to);

export interface Kpi {
  value: number | null;
  previous: number | null;
  // Ændring i procent (for DG: procentpoint) mod forrige periode; null uden sammenligning.
  change: number | null;
  sources: string[];
  note?: string;
}

const change = (value: number | null, previous: number | null, points = false): number | null => {
  if (value === null || previous === null) return null;
  if (points) return round(value - previous, 1);
  return previous > 0 ? round(((value - previous) / previous) * 100, 1) : null;
};

const sourceNames = (keys: Iterable<string>) => [...new Set(keys)].map((k) => SOURCE_NAMES[k] ?? k);

const ACCOUNTING = new Set(["economic", "dinero"]);

// Fakturaerne, der tæller som omsætning og fordringer: regnskabets, ellers sagssystemets (se øverst).
export function receivableInvoices(invoices: ErpInvoice[]): ErpInvoice[] {
  const accounting = invoices.filter((i) => ACCOUNTING.has(i.source));
  return (accounting.length ? accounting : invoices).filter((i) => i.state !== "draft");
}

// Omsætning ekskl. moms, når alle fakturaer i perioden oplyser det; ellers inkl. moms (og basis siger det).
export function revenue(invoices: ErpInvoice[], from: string, to: string): { total: number; count: number; basis: "net" | "gross" } {
  const inPeriod = invoices.filter((i) => within(i.date, from, to));
  const allNet = inPeriod.every((i) => i.net !== null);
  return { total: round(inPeriod.reduce((sum, i) => sum + (allNet ? i.net! : i.gross), 0)), count: inPeriod.length, basis: allNet ? "net" : "gross" };
}

export const AGING_BUCKETS = [
  { key: "not_due", label: "Ikke forfaldet" },
  { key: "d1_30", label: "1-30 dage" },
  { key: "d31_60", label: "31-60 dage" },
  { key: "d60_plus", label: "60+ dage" },
] as const;

// Åbne fordringer (sendt, ikke betalt) efter dage over forfald, inkl. moms.
export function agingBuckets(invoices: ErpInvoice[], now = today()) {
  const buckets = AGING_BUCKETS.map((b) => ({ ...b, count: 0, amount: 0 }));
  for (const invoice of invoices) {
    if (invoice.state !== "sent" && invoice.state !== "overdue") continue;
    const overdue = invoice.dueDate ? daysBetween(invoice.dueDate, now) : 0;
    const bucket = buckets[overdue <= 0 ? 0 : overdue <= 30 ? 1 : overdue <= 60 ? 2 : 3]!;
    bucket.count += 1;
    bucket.amount += invoice.gross;
  }
  return buckets.map((b) => ({ ...b, amount: round(b.amount) }));
}

// Omsætning pr. kalendermåned i perioden; null, hvis der er færre end tre måneder med fakturaer.
export function monthlyRevenue(invoices: ErpInvoice[], range: Pick<PeriodRange, "from" | "to">) {
  const months: string[] = [];
  for (let month = range.from.slice(0, 7); month <= range.to.slice(0, 7); ) {
    months.push(month);
    const [y, m] = month.split("-").map(Number) as [number, number];
    month = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  const totals = new Map(months.map((m) => [m, 0]));
  const inPeriod = invoices.filter((i) => within(i.date, range.from, range.to));
  const allNet = inPeriod.every((i) => i.net !== null);
  for (const invoice of inPeriod) {
    const month = invoice.date!.slice(0, 7); // filtreret på dato ovenfor
    totals.set(month, (totals.get(month) ?? 0) + (allNet ? invoice.net! : invoice.gross));
  }
  const series = months.map((month) => ({ month, revenue: round(totals.get(month) ?? 0) }));
  return series.filter((m) => m.revenue > 0).length >= 3 ? { basis: allNet ? ("net" as const) : ("gross" as const), months: series } : null;
}

const CATEGORY_LABELS: Record<string, string> = {
  tag: "Tag", bad: "Bad", køkken: "Køkken", mal: "Maling", gulv: "Gulv", vindue: "Vinduer", dør: "Døre", facade: "Facade",
  kloak: "Kloak", vvs: "VVS", el: "El", tømrer: "Tømrer", murer: "Murer", flise: "Fliser", isoler: "Isolering",
  tilbyg: "Tilbygning", terrasse: "Terrasse", vådrum: "Vådrum", carport: "Carport", loft: "Loft", kælder: "Kælder",
};

// Opgavetypen ud fra sagens titel (samme ordrødder som prisestimaterne bruger); "Andet", når ingen kendes.
export function jobCategory(title: string): string {
  const root = rootsOf(title).find((r) => r in CATEGORY_LABELS);
  return root ? CATEGORY_LABELS[root]! : "Andet";
}

// Dækningsgrad pr. opgavetype for sager med både omsætning og omkostninger på sagen i perioden (Minuba).
export function marginByJobType(data: ErpData, range: Pick<PeriodRange, "from" | "to">) {
  if (!data.hasCostSource) return [];
  const titles = new Map(data.cases.filter((c) => c.source === "minuba").map((c) => [c.id, c.title]));
  const perCase = new Map<string, { revenue: number; cost: number }>();
  for (const invoice of data.invoices) {
    if (invoice.source !== "minuba" || invoice.state === "draft" || !invoice.caseId || !within(invoice.date, range.from, range.to)) continue;
    const row = perCase.get(invoice.caseId) ?? { revenue: 0, cost: 0 };
    row.revenue += invoice.net ?? 0;
    perCase.set(invoice.caseId, row);
  }
  for (const cost of data.costs) {
    if (!cost.caseId || !within(cost.date, range.from, range.to)) continue;
    const row = perCase.get(cost.caseId) ?? { revenue: 0, cost: 0 };
    row.cost += cost.net;
    perCase.set(cost.caseId, row);
  }
  const byType = new Map<string, { revenue: number; cost: number; cases: number }>();
  for (const [caseId, row] of perCase) {
    if (row.revenue <= 0) continue;
    const type = jobCategory(titles.get(caseId) ?? "");
    const total = byType.get(type) ?? { revenue: 0, cost: 0, cases: 0 };
    total.revenue += row.revenue;
    total.cost += row.cost;
    total.cases += 1;
    byType.set(type, total);
  }
  return [...byType]
    .map(([type, t]) => ({ type, revenue: round(t.revenue), cost: round(t.cost), cases: t.cases, marginPct: round(((t.revenue - t.cost) / t.revenue) * 100, 1) }))
    .sort((a, b) => b.revenue - a.revenue);
}

const COST_NOTE = "Omkostninger er leverandørfakturaer fra Minuba; egen løn indgår ikke.";
const NO_COST_NOTE = "Kræver omkostninger fra dit system. I dag leverer kun Minuba (leverandørfakturaer) omkostninger til ABSALO.";

// Alt på Økonomi-fanen, beregnet ud fra de hentede data.
// Med et afdelings- eller lederfilter er data allerede begrænset til sagerne, der matcher (filters.ts); excludesAccounting
// siger, at regnskabets fakturaer er udeladt, fordi de ikke kan knyttes til en sag.
export interface FilterInfo {
  filter: OverviewFilter;
  excludesAccounting: boolean;
}

export function economyFrom(
  data: ErpData,
  range: PeriodRange,
  unbilled: Awaited<ReturnType<typeof unbilledWork>>,
  now = today(),
  { filter, excludesAccounting }: FilterInfo = { filter: NO_FILTER, excludesAccounting: false },
) {
  const invoices = receivableInvoices(data.invoices);
  const connected = data.sources.some((s) => s.ok);
  const invoiceSources = sourceNames(invoices.map((i) => i.source));

  const current = revenue(invoices, range.from, range.to);
  const previous = revenue(invoices, range.previousFrom, range.previousTo);
  const hasRevenue = invoices.length > 0;
  const revenueKpi: Kpi = {
    value: hasRevenue ? current.total : null,
    previous: hasRevenue ? previous.total : null,
    change: hasRevenue ? change(current.total, previous.total) : null,
    sources: invoiceSources,
    note: hasRevenue && current.basis === "gross" ? "Inkl. moms: kilden oplyser ikke beløbet ekskl. moms." : undefined,
  };

  const costs = (from: string, to: string) => round(data.costs.filter((c) => within(c.date, from, to)).reduce((sum, c) => sum + c.net, 0));
  let contribution: Kpi;
  let margin: Kpi;
  if (data.hasCostSource && hasRevenue) {
    const db = round(current.total - costs(range.from, range.to));
    const dbPrevious = round(previous.total - costs(range.previousFrom, range.previousTo));
    const dg = current.total > 0 ? round((db / current.total) * 100, 1) : null;
    const dgPrevious = previous.total > 0 ? round((dbPrevious / previous.total) * 100, 1) : null;
    const sources = sourceNames([...invoices.map((i) => i.source), "minuba"]);
    contribution = { value: db, previous: dbPrevious, change: change(db, dbPrevious), sources, note: COST_NOTE };
    margin = { value: dg, previous: dgPrevious, change: change(dg, dgPrevious, true), sources, note: COST_NOTE };
  } else {
    contribution = { value: null, previous: null, change: null, sources: [], note: NO_COST_NOTE };
    margin = { value: null, previous: null, change: null, sources: [], note: NO_COST_NOTE };
  }

  const overdueInvoices = invoices.filter((i) => i.state === "overdue");
  const overdue: Kpi & { count: number; oldestDays: number | null } = {
    value: hasRevenue ? round(overdueInvoices.reduce((sum, i) => sum + i.gross, 0)) : null,
    previous: null,
    change: null,
    count: overdueInvoices.length,
    oldestDays: overdueInvoices.reduce<number | null>((max, i) => (i.dueDate ? Math.max(max ?? 0, daysBetween(i.dueDate, now)) : max), null),
    sources: invoiceSources,
    note: hasRevenue ? "Inkl. moms." : undefined,
  };

  const active = isFiltered(filter);
  return {
    period: range,
    connected,
    filter: {
      ...filter,
      active,
      // Intet tilbage efter filteret: siden viser "Ingen data for dette valg".
      empty: active && !invoices.length && !data.costs.length && !data.cases.length && !(unbilled?.length ?? 0),
      note: active && excludesAccounting ? "Fakturaer fra regnskabssystemet kan ikke knyttes til en afdeling eller leder og indgår ikke i det filtrerede tal." : null,
    },
    sources: data.sources,
    kpis: { revenue: revenueKpi, contribution, margin, overdue },
    monthly: hasRevenue ? monthlyRevenue(invoices, range) : null,
    // Ingen af systemerne har et budget pr. måned (Ordrestyring har kun budget pr. sag).
    budget: null,
    marginByType: marginByJobType(data, range),
    aging: hasRevenue ? agingBuckets(invoices, now) : null,
    unbilled,
  };
}

// Afsluttede og igangværende Absalo-sager uden koblet faktura. Kun meningsfuldt, når regnskabets fakturaer er synkroniseret
// (koblingen sker til dem); ellers ser alle sager ufakturerede ud, og null returneres. data er de ufiltrerede data;
// projectIds begrænser til sagerne, der matcher et filter (null: alle).
export async function unbilledWork(orgId: string, data: ErpData, projectIds: Set<string> | null = null) {
  if (!hasAccounting(data)) return null;
  const projects = (await getUnbilledProjects(orgId)).filter((p) => !projectIds || projectIds.has(p.project.id));
  return projects.map((p) => ({
    id: p.project.id,
    title: p.project.title,
    status: p.project.status,
    customer: p.customerName,
    amount: p.quotedAmount === null ? null : round(p.quotedAmount),
    daysSinceCompleted: p.daysSinceCompleted,
  }));
}

export const hasAccounting = (data: ErpData) => data.invoices.some((i) => ACCOUNTING.has(i.source));

export async function economyOverview(orgId: string, userId: string, period: PeriodKey, filter: OverviewFilter = NO_FILTER) {
  const data = await loadErpData(orgId, userId);
  const projectIds = await matchingProjectIds(orgId, data, filter);
  const unbilled = await unbilledWork(orgId, data, projectIds);
  return economyFrom(filterErpData(data, filter), periodRange(period), unbilled, today(), { filter, excludesAccounting: isFiltered(filter) && hasAccounting(data) });
}
