import { Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { getProjectDetail, listProjectOverviews, type ProjectOverview, STATUS_GROUPS, type StatusGroup } from "../db/project-overview.js";
import { getUnbilledProjects } from "../db/project-invoices.js";
import { getProjectTypeStats, round } from "../db/project-stats.js";

// Sager til Sager-, Handlinger- og Rapporter-modulerne. Kun den indloggede brugers egen organisation; org_id kommer
// altid fra sessionen, aldrig fra requesten. Beløb i DKK.
export const projectsRouter = Router();

// Alle routes kræver en organisation (requireOrg sætter res.locals.orgId).
const requireProjectsOrg = requireOrg("Sager");

const SORT_KEYS = ["title", "customer", "type", "squareMeters", "amount", "deadline", "status", "createdAt", "completedAt"] as const;
type SortKey = (typeof SORT_KEYS)[number];

const listQuerySchema = z.object({
  // Én eller flere statusser, kommasepareret (fx "i_gang" eller "ny,tilbud_sendt").
  status: z.string().max(200).optional(),
  // En statusgruppe som i oversigtens tællere: ny, i_gang, afsluttet eller annulleret.
  group: z.enum(Object.keys(STATUS_GROUPS) as [StatusGroup, ...StatusGroup[]]).optional(),
  search: z.string().trim().max(200).optional(),
  sort: z.enum(SORT_KEYS).default("createdAt"),
  order: z.enum(["asc", "desc"]).default("desc"),
  limit: z.coerce.number().int().min(1).max(10_000).optional(),
});

const sortValue = (p: ProjectOverview, key: SortKey): string | number | null => {
  switch (key) {
    case "customer":
      return p.customer?.name.toLowerCase() ?? null;
    case "amount":
      return p.quote?.amount ?? null;
    case "title":
    case "type":
    case "status":
      return p[key]?.toLowerCase() ?? null;
    default:
      return p[key];
  }
};

// Manglende værdier står sidst uanset retning.
function compare(a: ProjectOverview, b: ProjectOverview, key: SortKey, order: "asc" | "desc"): number {
  const [x, y] = [sortValue(a, key), sortValue(b, key)];
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  const result = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "da");
  return order === "asc" ? result : -result;
}

// Søger i titel, adresse, kunde og projekttype.
function matches(p: ProjectOverview, search: string): boolean {
  const term = search.toLowerCase();
  return [p.title, p.address, p.customer?.name, p.type].some((value) => value?.toLowerCase().includes(term));
}

projectsRouter.get("/api/projects", requireProjectsOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const { status, group, search, sort, order, limit } = parsed.data;
  try {
    const all = await listProjectOverviews(orgId);
    // Tællerne er for hele organisationen, så filtreringen ikke ændrer dem.
    const counts = Object.fromEntries(Object.keys(STATUS_GROUPS).map((g) => [g, all.filter((p) => p.statusGroup === g).length]));
    // Tællerkortene i Projekter-modulet: tilbudsværdi ekskl. moms uden annullerede sager, fakturering i DKK inkl. moms.
    const summary = {
      leads: counts.ny ?? 0,
      active: counts.i_gang ?? 0,
      estimatedTotal: round(all.filter((p) => p.statusGroup !== "annulleret").reduce((sum, p) => sum + (p.quote?.amount ?? 0), 0)),
      invoicedTotal: round(all.reduce((sum, p) => sum + (p.invoicing?.invoiced ?? 0), 0)),
      outstandingTotal: round(all.reduce((sum, p) => sum + (p.invoicing?.outstanding ?? 0), 0)),
    };
    const statuses = status?.split(",").map((s) => s.trim()).filter(Boolean);
    const projects = all
      .filter((p) => (!statuses?.length || statuses.includes(p.status)) && (!group || p.statusGroup === group) && (!search || matches(p, search)))
      .sort((a, b) => compare(a, b, sort, order))
      .slice(0, limit);
    res.set("Cache-Control", "private, no-store");
    res.json({ projects, counts, summary, total: all.length });
  } catch (err) {
    next(err);
  }
});

// Sager i gang eller afsluttede uden koblet faktura (importerede historiske sager tæller ikke), ældste først.
projectsRouter.get("/api/projects/unbilled", requireProjectsOrg, async (_req, res, next) => {
  const orgId = res.locals.orgId as string;
  try {
    const unbilled = await getUnbilledProjects(orgId);
    res.set("Cache-Control", "private, no-store");
    res.json({
      count: unbilled.length,
      total: round(unbilled.reduce((sum, p) => sum + (p.quotedAmount ?? 0), 0)),
      projects: unbilled.map((p) => ({
        id: p.project.id,
        title: p.project.title,
        status: p.project.status,
        customer: p.customerName,
        amount: p.quotedAmount === null ? null : round(p.quotedAmount),
        completedAt: p.project.completedAt,
        daysSinceCompleted: p.daysSinceCompleted,
      })),
    });
  } catch (err) {
    next(err);
  }
});

const statsQuerySchema = z.object({ type: z.string().trim().min(1).max(100) });

// Gennemsnit for en projekttype over organisationens afsluttede sager (samme tal som get_project_type_stats).
projectsRouter.get("/api/projects/stats", requireProjectsOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const parsed = statsQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: "Angiv en projekttype, fx ?type=fraflytning." });
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getProjectTypeStats(orgId, parsed.data.type));
  } catch (err) {
    next(err);
  }
});

// Én sag med tilbud, linjeposter, faktiske tal og koblede fakturaer. Sager fra andre organisationer giver 404 som ukendte id'er.
projectsRouter.get("/api/projects/:id", requireProjectsOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Sagen findes ikke." });
  try {
    const project = await getProjectDetail(orgId, id.data);
    if (!project) return void res.status(404).json({ error: "Sagen findes ikke." });
    res.set("Cache-Control", "private, no-store");
    res.json(project);
  } catch (err) {
    next(err);
  }
});
