import { type Request, Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { DEFAULT_PERIOD, economyOverview, PERIOD_KEYS, type PeriodKey } from "../connectors/overview/economy.js";
import { availableFilters, type OverviewFilter } from "../connectors/overview/filters.js";
import { insightsOverview } from "../connectors/overview/insights.js";
import { quotesOverview } from "../connectors/overview/quotes.js";
import { loadErpData } from "../connectors/overview/sources.js";

export const overviewRouter = Router();

// Overblik-siden (connectors/overview/): økonomi, tilbud og indsigter for den indloggede brugers organisation i den valgte
// periode (?period=week|month|quarter|6m|12m, standard 12m), evt. filtreret på afdeling og leder (?department=…&leader=…,
// navnene fra GET /api/overview/filters). Ordrestyring.dk og Minuba hentes med brugerens egen forbindelse.

const name = z.string().trim().max(200).optional().transform((v) => v || null);
const overviewQuery = z.object({ period: z.enum(PERIOD_KEYS as [PeriodKey, ...PeriodKey[]]).default(DEFAULT_PERIOD), department: name, leader: name });

function parseQuery(req: Request): { period: PeriodKey; filter: OverviewFilter } | null {
  const parsed = overviewQuery.safeParse(req.query);
  return parsed.success ? { period: parsed.data.period, filter: { department: parsed.data.department, leader: parsed.data.leader } } : null;
}

const QUERY_ERROR = `period skal være en af: ${PERIOD_KEYS.join(", ")}, og department og leader højst 200 tegn.`;

// Afdelinger og ledere, der findes på sagerne i de tilkoblede sagssystemer; tomme lister skjuler filtrene.
overviewRouter.get("/api/overview/filters", requireOrg("Overblikket"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(availableFilters(await loadErpData(res.locals.orgId as string, res.locals.userId as string)));
  } catch (err) {
    next(err);
  }
});

for (const [path, load] of [
  ["/api/overview/economy", economyOverview],
  ["/api/overview/quotes", quotesOverview],
  ["/api/overview/insights", insightsOverview],
] as const) {
  overviewRouter.get(path, requireOrg("Overblikket"), async (req, res, next) => {
    const query = parseQuery(req);
    if (!query) return void res.status(400).json({ error: QUERY_ERROR });
    try {
      res.set("Cache-Control", "private, no-store");
      res.json(await load(res.locals.orgId as string, res.locals.userId as string, query.period, query.filter));
    } catch (err) {
      next(err);
    }
  });
}
