import { listAgentActions } from "../../db/agent-actions.js";
import { listProjectOverviews, type ProjectOverview } from "../../db/project-overview.js";
import { round } from "../../db/project-stats.js";
import { economyFrom, hasAccounting, type PeriodKey, periodRange, unbilledWork } from "./economy.js";
import { filterErpData, isFiltered, matchingProjectIds, NO_FILTER, type OverviewFilter } from "./filters.js";
import { type ErpData, loadErpData } from "./sources.js";

// Indsigter øverst på Overblik (GET /api/overview/insights): det, der kræver handling eller har ændret sig, udledt af de samme
// data som Økonomi-fanen. Reglerne er faste (ingen sprogmodel), så hver indsigt kan føres tilbage til et tal. Hver indsigt har
// en tone (warning, info, positive), en kort tekst og en besked, brugeren kan tage med over i chatten.

export type InsightTone = "warning" | "info" | "positive";

export interface Insight {
  id: string;
  tone: InsightTone;
  text: string;
  // Beskeden, der lægges klar i chatten.
  prompt: string;
}

const MAX_INSIGHTS = 6;
// En sag tæller som over budget, når den er faktureret eller registreret mindst så meget over.
const OVER_BUDGET_PCT = 10;
const TREND_PCT = 15;
const MARGIN_POINTS = 2;

const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const kr = (amount: number) => `${amountFormat.format(Math.round(amount))} kr.`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function insightsFrom(economy: ReturnType<typeof economyFrom>, data: ErpData, projects: ProjectOverview[], pendingApprovals: number): Insight[] {
  const insights: Insight[] = [];
  const { revenue, margin, overdue } = economy.kpis;

  if (overdue.count > 0 && overdue.value) {
    const oldest = overdue.oldestDays ? ` Den ældste er ${plural(overdue.oldestDays, "dag", "dage")} over forfald.` : "";
    insights.push({
      id: "overdue",
      tone: "warning",
      // kr() ender med punktum, så sætningen ikke får et til.
      text: `${plural(overdue.count, "faktura er forfalden", "fakturaer er forfaldne")} for i alt ${kr(overdue.value)}${oldest}`,
      prompt: "Vis mine forfaldne fakturaer, ældste først, og hjælp mig med at følge op på dem.",
    });
  }

  // Sager i sagssystemet, der er faktureret mere end budgettet (ekskl. moms).
  const invoicedByCase = new Map<string, number>();
  for (const invoice of data.invoices) {
    if (!invoice.caseId || invoice.state === "draft" || invoice.net === null) continue;
    const key = `${invoice.source}:${invoice.caseId}`;
    invoicedByCase.set(key, (invoicedByCase.get(key) ?? 0) + invoice.net);
  }
  const overBudget = data.cases
    .filter((c) => c.budget && c.budget > 0)
    .map((c) => ({ c, pct: (((invoicedByCase.get(`${c.source}:${c.id}`) ?? 0) - c.budget!) / c.budget!) * 100 }))
    .filter(({ pct }) => pct >= OVER_BUDGET_PCT)
    .sort((a, b) => b.pct - a.pct);
  if (overBudget.length) {
    const { c, pct } = overBudget[0]!;
    const more = overBudget.length > 1 ? ` (og ${plural(overBudget.length - 1, "sag mere", "sager mere")})` : "";
    insights.push({
      id: "case-over-budget",
      tone: "warning",
      text: `Sag ${c.number} ${c.title} er faktureret ${round(pct, 0)} % over budgettet${more}.`,
      prompt: `Sag ${c.number} (${c.title}) er faktureret over budgettet. Hvad ligger bag, og hvad bør jeg gøre?`,
    });
  }

  // Absalo-sager i gang, hvor de registrerede timer og materialer ligger over estimatet.
  const overEstimate = projects
    .filter((p) => p.statusGroup === "i_gang" && p.actuals?.deviationPct !== null && (p.actuals?.deviationPct ?? 0) >= OVER_BUDGET_PCT)
    .sort((a, b) => (b.actuals!.deviationPct ?? 0) - (a.actuals!.deviationPct ?? 0));
  if (overEstimate.length) {
    const p = overEstimate[0]!;
    const more = overEstimate.length > 1 ? ` (og ${plural(overEstimate.length - 1, "sag mere", "sager mere")})` : "";
    insights.push({
      id: "project-over-estimate",
      tone: "warning",
      text: `${p.title} ligger ${round(p.actuals!.deviationPct!, 0)} % over estimatet på timer og materialer${more}.`,
      prompt: `Sagen "${p.title}" ligger over estimatet. Vis afvigelsen pr. linje, og hvad jeg kan gøre.`,
    });
  }

  if (margin.value !== null && margin.change !== null && Math.abs(margin.change) >= MARGIN_POINTS) {
    const up = margin.change > 0;
    insights.push({
      id: "margin-trend",
      tone: up ? "positive" : "warning",
      text: `Dækningsgraden er ${up ? "steget" : "faldet"} ${Math.abs(margin.change)} procentpoint til ${margin.value} % mod forrige periode.`,
      prompt: `Min dækningsgrad er ${up ? "steget" : "faldet"} til ${margin.value} %. Hvilke sager trækker den ${up ? "op" : "ned"}?`,
    });
  }

  if (revenue.value !== null && revenue.change !== null && Math.abs(revenue.change) >= TREND_PCT) {
    const up = revenue.change > 0;
    insights.push({
      id: "revenue-trend",
      tone: up ? "positive" : "info",
      text: `Omsætningen er ${up ? "steget" : "faldet"} ${Math.abs(revenue.change)} % til ${kr(revenue.value)} mod forrige periode.`,
      prompt: `Min omsætning er ${up ? "steget" : "faldet"} ${Math.abs(revenue.change)} %. Hvad skyldes det?`,
    });
  }

  const unbilledDone = (economy.unbilled ?? []).filter((p) => p.status === "afsluttet");
  if (unbilledDone.length) {
    const amount = unbilledDone.reduce((sum, p) => sum + (p.amount ?? 0), 0);
    insights.push({
      id: "unbilled",
      tone: "info",
      text: `${plural(unbilledDone.length, "afsluttet sag", "afsluttede sager")}${amount ? ` for ${kr(amount)}` : ""} er ikke faktureret endnu.`,
      prompt: "Vis afsluttede sager, der ikke er faktureret endnu, og hjælp mig med at fakturere dem.",
    });
  }

  if (pendingApprovals > 0) {
    insights.push({
      id: "approvals",
      tone: "info",
      text: `${plural(pendingApprovals, "mail fra salgsagenten venter", "mails fra salgsagenten venter")} på din godkendelse.`,
      prompt: "Hvad venter salgsagenten på, at jeg godkender?",
    });
  }

  const order: Record<InsightTone, number> = { warning: 0, info: 1, positive: 2 };
  return insights.sort((a, b) => order[a.tone] - order[b.tone]).slice(0, MAX_INSIGHTS);
}

export async function insightsOverview(orgId: string, userId: string, period: PeriodKey, filter: OverviewFilter = NO_FILTER) {
  const data = await loadErpData(orgId, userId);
  const projectIds = await matchingProjectIds(orgId, data, filter);
  const [unbilled, projects, pending] = await Promise.all([unbilledWork(orgId, data, projectIds), listProjectOverviews(orgId), listAgentActions(orgId, { status: "pending_approval" })]);
  const filtered = filterErpData(data, filter);
  const economy = economyFrom(filtered, periodRange(period), unbilled, undefined, { filter, excludesAccounting: isFiltered(filter) && hasAccounting(data) });
  const inScope = <T>(items: T[], projectOf: (item: T) => string | null | undefined) => (projectIds ? items.filter((i) => projectIds.has(projectOf(i) ?? "")) : items);
  const insights = insightsFrom(
    economy,
    filtered,
    inScope(projects, (p) => p.id),
    inScope(pending, (a) => a.relatedIds.project_id).length,
  );
  return { connected: economy.connected, filtered: isFiltered(filter), insights };
}
