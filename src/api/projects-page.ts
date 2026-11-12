import { Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { listProjectOverviews, type ProjectOverview } from "../db/project-overview.js";
import { addYears, type Phase, PHASES, type PhaseStatus, phaseOf, progressOf, statusOf, WARRANTY_YEARS } from "../db/project-phase.js";

// Projekter-siden (projects.js): organisationens aktive projekter i faserne Ordre → Udførelse → Aflevering → Garantiperiode
// med fremdrift, budgetforbrug og en samlet status. Bygger på de samme sager som /api/projects (api/projects.ts); org_id
// kommer altid fra sessionen. Beløb i DKK.
export const projectsPageRouter = Router();

export { HANDOVER_DAYS, PHASES, phaseOf, progressOf, statusOf, WARRANTY_YEARS, type Phase, type PhaseStatus } from "../db/project-phase.js";

export interface PhaseProject {
  id: string;
  // Sagsnummeret i det eksterne sagssystem (Ordrestyring, Minuba); null for sager, der kun findes her.
  number: string | null;
  // Detaljesiden er #projects/<id>; slug er sagens id, så linket virker for alle sager.
  slug: string;
  name: string;
  type: string | null;
  client: string | null;
  phase: Phase;
  // 0–100; null uden et tilbud med et estimat at måle mod.
  progress: number | null;
  budgetSpent: number;
  budgetTotal: number | null;
  currency: "DKK";
  status: PhaseStatus;
  // Platformen har endnu ingen projektleder på sagerne.
  manager: { initials: string; name: string } | null;
  // YYYY-MM
  startDate: string;
  endDate: string | null;
  // YYYY-MM-DD; kun afsluttede projekter.
  warrantyEndDate: string | null;
}

const month = (value: string | null) => (value ? value.slice(0, 7) : null);
const typeName = (type: string | null) => (type ? type.charAt(0).toUpperCase() + type.slice(1) : null);

export function toPhaseProject(p: ProjectOverview, now: Date): PhaseProject | null {
  const phase = phaseOf(p, now);
  if (!phase) return null;
  const completed = p.status === "afsluttet" ? (p.completedAt ?? p.createdAt) : null;
  return {
    id: p.id,
    number: p.externalRef?.caseNumber ?? null,
    slug: p.id,
    name: p.title,
    type: typeName(p.type),
    client: p.customer?.name ?? null,
    phase,
    progress: progressOf(phase, p.budget),
    budgetSpent: p.budget?.spent ?? 0,
    budgetTotal: p.budget?.total ?? null,
    currency: "DKK",
    status: statusOf(p, phase, now),
    manager: null,
    startDate: month(p.createdAt)!,
    endDate: month(completed ?? p.deadline),
    warrantyEndDate: completed ? addYears(completed, WARRANTY_YEARS) : null,
  };
}

const SORT_KEYS = ["name", "phase", "budget", "progress"] as const;
type SortKey = (typeof SORT_KEYS)[number];

const listQuerySchema = z.object({
  phase: z.enum(["all", ...PHASES]).default("all"),
  sort: z.enum(SORT_KEYS).default("name"),
  direction: z.enum(["asc", "desc"]).default("asc"),
});

// Budget sorteres efter forbruget i procent, så små og store projekter kan sammenlignes.
function sortValue(p: PhaseProject, key: SortKey): string | number | null {
  switch (key) {
    case "name":
      return p.name.toLowerCase();
    case "phase":
      return PHASES.indexOf(p.phase);
    case "budget":
      return p.budgetTotal ? p.budgetSpent / p.budgetTotal : null;
    case "progress":
      return p.progress;
  }
}

// Manglende værdier står sidst uanset retning; lige værdier efter navn.
function compare(a: PhaseProject, b: PhaseProject, key: SortKey, direction: "asc" | "desc"): number {
  const [x, y] = [sortValue(a, key), sortValue(b, key)];
  if (x === null || y === null) return x === y ? a.name.localeCompare(b.name, "da") : x === null ? 1 : -1;
  const result = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "da");
  return (direction === "asc" ? result : -result) || a.name.localeCompare(b.name, "da");
}

projectsPageRouter.get("/api/projects-page/list", requireOrg("Projekter"), async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const { phase, sort, direction } = parsed.data;
  try {
    const now = new Date();
    const active = (await listProjectOverviews(orgId)).map((p) => toPhaseProject(p, now)).filter((p): p is PhaseProject => p !== null);
    // Tællerne er for alle aktive projekter, så fanerne ikke ændrer sig med filteret.
    const counts = { all: active.length, ...Object.fromEntries(PHASES.map((ph) => [ph, active.filter((p) => p.phase === ph).length])) } as Record<"all" | Phase, number>;
    const projects = active.filter((p) => phase === "all" || p.phase === phase).sort((a, b) => compare(a, b, sort, direction));
    res.set("Cache-Control", "private, no-store");
    res.json({ projects, counts });
  } catch (err) {
    next(err);
  }
});
