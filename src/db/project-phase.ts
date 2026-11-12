import { isWonDeal } from "../connectors/overview/stages.js";
import type { ProjectOverview } from "./project-overview.js";

// Projektets fase (Ordre → Udførelse → Aflevering → Garantiperiode), fremdrift og status ud fra budget, tid og risiko.
// Bruges af Projekter-oversigten (api/projects-page.ts) og detaljesiden (project-analysis.ts).

export const PHASES = ["ordre", "udforelse", "aflevering", "garantiperiode"] as const;
export type Phase = (typeof PHASES)[number];
export type PhaseStatus = "on_track" | "watch" | "at_risk";

// Aflevering: de første 30 dage efter afslutningen. Derefter garantiperiode i 5 år (mangelansvaret efter AB 18 og
// AB-Forbruger); når den er udløbet, er projektet færdigt og vises ikke længere.
export const HANDOVER_DAYS = 30;
export const WARRANTY_YEARS = 5;
// Hold øje, når 80 % af budgettet er brugt, eller deadline er under 14 dage væk.
const BUDGET_WATCH = 0.8;
const DEADLINE_WATCH_DAYS = 14;
const DAY_MS = 86_400_000;

export const isoDate = (value: string) => value.slice(0, 10);

export function addYears(date: string, years: number): string {
  const d = new Date(`${isoDate(date)}T12:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

// Hele dage fra i dag til datoen (negativ, når den er passeret).
export function daysUntil(date: string, now: Date): number {
  return Math.round((Date.parse(`${isoDate(date)}T12:00:00Z`) - Date.parse(`${now.toISOString().slice(0, 10)}T12:00:00Z`)) / DAY_MS);
}

// Fasen ud fra sagens status. Et projekt findes først, når tilbuddet er vundet (samme regel som tilbudspipelinens
// "Vundet", isWonDeal i stages.ts): et vundet tilbud, der ikke er sat i gang, er Ordre; tilbud i Sendt, Forhandling osv.
// er stadig tilbud og ikke projekter. I gang er Udførelse, og afsluttede sager er i Aflevering og derefter Garantiperiode.
// Ikke-vundne tilbud, annullerede sager og sager med udløbet garanti er ikke aktive projekter (null).
export function phaseOf(p: Pick<ProjectOverview, "status" | "completedAt" | "createdAt" | "quote" | "externalRef">, now: Date): Phase | null {
  switch (p.status) {
    case "ny":
    case "tilbud_sendt":
    case "accepteret":
      return isWonDeal({ quoteStatus: p.quote?.status ?? null, projectStatus: p.status, hasErpProject: p.externalRef !== null }) ? "ordre" : null;
    case "i_gang":
      return "udforelse";
    case "afsluttet": {
      // Uden afslutningsdato regnes fra oprettelsen.
      const completed = p.completedAt ?? p.createdAt;
      if (daysUntil(addYears(completed, WARRANTY_YEARS), now) < 0) return null;
      return -daysUntil(completed, now) <= HANDOVER_DAYS ? "aflevering" : "garantiperiode";
    }
    default:
      return null;
  }
}

// Fremdrift: 0 % i Ordre og 100 % fra Aflevering. Under udførelsen er det andelen af tilbuddets estimerede omkostning,
// der ligger på linjer med registrerede timer eller materialer (højst 99 %, indtil sagen er afsluttet).
export function progressOf(phase: Phase, budget: ProjectOverview["budget"]): number | null {
  if (phase === "ordre") return 0;
  if (phase !== "udforelse") return 100;
  if (!budget) return null;
  return Math.min(99, Math.round((budget.started / budget.total) * 100));
}

// Status ud fra budget, tid og risiko: I risiko ved overskredet budget, passeret deadline (før afleveringen) eller
// forfaldne fakturaer; Hold øje ved 80–100 % budgetforbrug eller deadline inden for 14 dage; ellers På sporet.
export function statusOf(p: Pick<ProjectOverview, "deadline" | "budget" | "invoicing">, phase: Phase, now: Date): PhaseStatus {
  const used = p.budget ? p.budget.spent / p.budget.total : 0;
  const beforeHandover = phase === "ordre" || phase === "udforelse";
  const daysLeft = beforeHandover && p.deadline ? daysUntil(p.deadline, now) : null;
  if (used > 1 || (daysLeft !== null && daysLeft < 0) || (p.invoicing?.overdue ?? 0) > 0) return "at_risk";
  if (used >= BUDGET_WATCH || (daysLeft !== null && daysLeft <= DEADLINE_WATCH_DAYS)) return "watch";
  return "on_track";
}

