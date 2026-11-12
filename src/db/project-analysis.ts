import { daysUntil, isoDate, type Phase, phaseOf, progressOf, statusOf, type PhaseStatus } from "./project-phase.js";
import type { ProjectOverview } from "./project-overview.js";
import { round } from "./project-stats.js";

// Detaljesidens beregnede del (api/projects.ts, GET /api/projects/:id): fase til stepperen, KPI'er, forbrug mod budget pr.
// område, fakturering, indsigter og det, der kræver opmærksomhed. Kun ud fra rigtige data: tilbuddets linjer med
// faktiske tal, koblede fakturaer, salgsagentens ventende handlinger og projektets dokumenter. Hvor data mangler, er
// feltet null, og integrations siger, hvilke systemer brugeren har forbundet, så siden kan pege på den rigtige.

// Momssatsen bruges til at sammenligne tilbudsprisen (ekskl. moms) med fakturaerne (inkl. moms).
export const VAT_RATE = 0.25;
const OVER_BUDGET_INSIGHT = 0.1;
const AHEAD_OF_PROGRESS_PP = 15;
const DEADLINE_SOON_DAYS = 14;

// Linjen i detaljens tilbud (lineJson i project-overview.ts).
export interface AnalysisLine {
  description: string;
  trade: string | null;
  estimatedHours: number | null;
  hourlyRate: number | null;
  estimatedMaterials: number | null;
  estimatedCost: number;
  actualHours: number | null;
  actualMaterials: number | null;
  actualCost: number | null;
}

export interface AnalysisInvoice {
  number?: string | null;
  amount?: number | null;
  currency?: string | null;
  status: string;
  dueDate: string | null;
}

export type AnalysisInput = Pick<ProjectOverview, "status" | "completedAt" | "createdAt" | "deadline" | "quote" | "externalRef" | "budget" | "invoicing"> & {
  lines: AnalysisLine[];
  invoices: AnalysisInvoice[];
};

export interface AnalysisContext {
  now: Date;
  // Salgsagentens udkast til projektet, der venter på godkendelse.
  pendingActions: number;
  documentCount: number;
  // Brugerens forbundne systemer (tools/suggestions.ts: outlook, google, economic, dinero, eregnskab, ordrestyring, minuba …).
  connectors: string[];
}

export type Stage = "tilbud" | Phase | "faerdig" | "annulleret";
export type CategoryKey = "labor" | "materials" | "subcontractors" | "equipment";
export interface BudgetCategory {
  key: CategoryKey;
  label: string;
  budget: number;
  spent: number;
}
export interface Insight {
  tone: "warning" | "danger";
  text: string;
}
export interface AttentionItem {
  kind: "approvals" | "overdue_invoice" | "not_invoiced" | "no_documents" | "deadline";
  text: string;
  // Hvor punktet håndteres: Godkendelser eller en af projektets faner.
  target: "approvals" | "okonomi" | "dokumenter" | null;
}

const CATEGORY_LABELS: Record<CategoryKey, string> = {
  labor: "Egen arbejdsløn",
  materials: "Materialer",
  subcontractors: "Underentreprenører",
  equipment: "Materiel og byggeplads",
};
const SUBCONTRACTOR = /underentrepren|\bue\b/i;
const EQUIPMENT = /stillads|materiel|byggeplads|container|\blift\b|kran|skurvogn|affald|leje\b|udlejning/i;

// Linjer om underentreprenører og materiel/byggeplads tæller helt i deres område; resten deles i arbejdsløn (timer × timepris
// og en evt. fast pris) og materialer.
function lineCategory(line: AnalysisLine): CategoryKey | null {
  const text = `${line.description} ${line.trade ?? ""}`;
  if (SUBCONTRACTOR.test(text)) return "subcontractors";
  if (EQUIPMENT.test(text)) return "equipment";
  return null;
}

interface CategoryTotals {
  budget: number;
  spent: number;
  // Estimatet for de linjer, der har faktiske tal i området, så forbruget kan sammenlignes med det, der er udført.
  startedBudget: number;
}

export function budgetCategories(lines: AnalysisLine[]): Record<CategoryKey, CategoryTotals> {
  const totals = Object.fromEntries((Object.keys(CATEGORY_LABELS) as CategoryKey[]).map((k) => [k, { budget: 0, spent: 0, startedBudget: 0 }])) as Record<CategoryKey, CategoryTotals>;
  const add = (key: CategoryKey, budget: number, spent: number | null) => {
    totals[key].budget += budget;
    if (spent !== null) {
      totals[key].spent += spent;
      totals[key].startedBudget += budget;
    }
  };
  for (const line of lines) {
    const category = lineCategory(line);
    if (category) {
      add(category, line.estimatedCost, line.actualCost);
      continue;
    }
    const rate = line.hourlyRate ?? 0;
    const labor = (line.estimatedHours ?? 0) * rate;
    const materials = line.estimatedMaterials ?? 0;
    const fixed = Math.max(0, line.estimatedCost - labor - materials);
    const started = line.actualHours !== null || line.actualMaterials !== null;
    add("labor", labor + fixed, started ? (line.actualHours ?? 0) * rate : null);
    add("materials", materials, started ? (line.actualMaterials ?? 0) : null);
  }
  return totals;
}

function stageOf(input: AnalysisInput, phase: Phase | null): Stage {
  if (phase) return phase;
  if (input.status === "annulleret") return "annulleret";
  return input.status === "afsluttet" ? "faerdig" : "tilbud";
}

const pct = (value: number) => Math.round(value * 100);
const kr = (value: number) => `${new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 }).format(value)} kr.`;
const dateText = (value: string) => new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${isoDate(value)}T12:00:00Z`));
const PHASE_NAMES: Record<Phase, string> = { ordre: "Ordre", udforelse: "Udførelse", aflevering: "Aflevering", garantiperiode: "Garantiperiode" };

export function analyzeProject(input: AnalysisInput, ctx: AnalysisContext) {
  const phase = phaseOf(input, ctx.now);
  const stage = stageOf(input, phase);
  const progress = phase ? progressOf(phase, input.budget) : null;
  const status: PhaseStatus | null = phase ? statusOf(input, phase, ctx.now) : null;
  const categories = budgetCategories(input.lines);

  // ----- KPI'er -----
  const estimatedHours = input.lines.reduce((sum, l) => sum + (l.estimatedHours ?? 0), 0);
  const registered = input.lines.filter((l) => l.actualHours !== null);
  const hours = estimatedHours > 0 || registered.length ? { actual: round(registered.reduce((sum, l) => sum + (l.actualHours ?? 0), 0), 1), budget: round(estimatedHours, 1) } : null;
  const budget = input.budget ? { spent: input.budget.spent, total: input.budget.total, pct: pct(input.budget.spent / input.budget.total) } : null;
  const kpis = {
    // Dækningsgraden kræver kostpriser (løn og indkøb); tilbuddets timepriser er salgspriser, så den vises ikke endnu.
    coverage: null,
    budget,
    hours,
    progress: progress === null ? null : { pct: progress, startDate: input.createdAt.slice(0, 10), endDate: input.completedAt?.slice(0, 10) ?? input.deadline },
  };

  // ----- Økonomi -----
  const contract = input.quote ? round(input.quote.amount * (1 + VAT_RATE)) : null;
  const invoiced = input.invoicing?.invoiced ?? 0;
  const billing = {
    contractExVat: input.quote?.amount ?? null,
    contract,
    invoiced,
    // Udført arbejde, der ikke er faktureret: fremdriften af kontraktsummen minus det fakturerede (anslået).
    unbilled: contract !== null && progress !== null ? Math.max(0, round((contract * progress) / 100 - invoiced)) : null,
  };
  const economy = {
    categories: (Object.keys(CATEGORY_LABELS) as CategoryKey[]).map((key): BudgetCategory => ({ key, label: CATEGORY_LABELS[key], budget: round(categories[key].budget), spent: round(categories[key].spent) })),
    billing,
  };

  // ----- Indsigter: kun når data viser en afvigelse -----
  const insights: Insight[] = [];
  for (const key of Object.keys(CATEGORY_LABELS) as CategoryKey[]) {
    const { spent, startedBudget } = categories[key];
    if (startedBudget <= 0) continue;
    const over = spent / startedBudget - 1;
    if (over <= OVER_BUDGET_INSIGHT) continue;
    const advice = key === "materials" ? "overvej at genforhandle med leverandøren" : key === "labor" ? "gennemgå timeforbruget med holdet" : "gennemgå aftalen";
    insights.push({ tone: over > 0.25 ? "danger" : "warning", text: `${CATEGORY_LABELS[key]} ${pct(over)} % over budget på de registrerede linjer — ${advice}.` });
  }
  if (budget && budget.spent > budget.total) {
    insights.push({ tone: "danger", text: `Budgettet er overskredet med ${kr(round(budget.spent - budget.total))}` });
  } else if (budget && progress !== null && phase === "udforelse" && budget.pct >= 80 && budget.pct - progress >= AHEAD_OF_PROGRESS_PP) {
    insights.push({ tone: "warning", text: `Budgetforbruget (${budget.pct} %) er foran fremdriften (${progress} %).` });
  }
  const beforeHandover = phase === "ordre" || phase === "udforelse";
  const daysLeft = beforeHandover && input.deadline ? daysUntil(input.deadline, ctx.now) : null;
  if (daysLeft !== null && daysLeft >= 0 && daysLeft <= DEADLINE_SOON_DAYS) {
    insights.push({ tone: "warning", text: `Deadline om ${daysLeft} ${daysLeft === 1 ? "dag" : "dage"} (${dateText(input.deadline!)}).` });
  }

  // ----- Kræver opmærksomhed -----
  const attention: AttentionItem[] = [];
  if (ctx.pendingActions > 0) {
    attention.push({ kind: "approvals", text: `${ctx.pendingActions} udkast til projektet venter på din godkendelse`, target: "approvals" });
  }
  for (const invoice of input.invoices.filter((i) => i.status === "overdue")) {
    const amount = typeof invoice.amount === "number" ? ` (${invoice.currency && invoice.currency !== "DKK" ? `${invoice.amount} ${invoice.currency}` : kr(invoice.amount)})` : "";
    attention.push({ kind: "overdue_invoice", text: `Faktura ${invoice.number ?? "uden nr."} er forfalden${amount}${invoice.dueDate ? ` siden ${dateText(invoice.dueDate)}` : ""}`, target: "okonomi" });
  }
  if ((phase === "aflevering" || phase === "garantiperiode") && !input.invoices.length) {
    attention.push({ kind: "not_invoiced", text: "Projektet er afleveret, men der er ikke koblet nogen faktura", target: "okonomi" });
  }
  if (daysLeft !== null && daysLeft < 0) {
    attention.push({ kind: "deadline", text: `Deadline var ${dateText(input.deadline!)}, og projektet er stadig i ${PHASE_NAMES[phase!].toLowerCase()}`, target: null });
  }
  if ((phase === "udforelse" || phase === "aflevering") && ctx.documentCount === 0) {
    attention.push({ kind: "no_documents", text: "Der er ingen dokumenter på projektet endnu", target: "dokumenter" });
  }

  const has = (...keys: string[]) => keys.some((k) => ctx.connectors.includes(k));
  return {
    stage,
    phase,
    progress,
    phaseStatus: status,
    kpis,
    economy,
    insights,
    attention,
    integrations: {
      economy: has("economic", "dinero", "eregnskab"),
      documents: has("google", "outlook"),
      erp: has("ordrestyring", "minuba"),
    },
  };
}
