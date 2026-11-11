import { type NextFunction, type Request, type Response, Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { type AgentSlug, agentDefinition, isAgentSlug } from "../config/agents.js";
import { agentActivity, AgentPageError, agentSettingsPatch, getAgentDetail, getAgentsOverview, updateAgentSettings } from "../connectors/agents/agents-page.js";
import { manualScanSummary } from "../connectors/inbox/agents.js";
import { AgentPausedError } from "../db/agent-settings.js";
import type { User } from "../db/users.js";
import { NoMailboxError, scanOrganizationNow } from "../jobs/inbox-scan.js";
import { NoAccountingConnectionError, type OrgSyncResult, syncOrganizationNow } from "../jobs/sync-all.js";

// Agenter-siden (/agents og /agents/:slug, public/js/agents.js): oversigt, detalje med aktivitetslog, indstillinger og "Kør nu".
// Agenterne er defineret i config/agents.ts; data samles i connectors/agents/agents-page.ts. Alt er for den indloggede brugers
// egen organisation; alle kan se og køre agenterne, kun administratorer kan ændre indstillingerne.
export const agentsPageRouter = Router();

const requireAgentsOrg = requireOrg("Agenterne");

// /api/agents/overview, /api/agents/inbox-items og /api/agents/scan-inbox hører til api/inbox-agent.ts: andre stier end en
// agents slug sendes videre.
function agentSlug(req: Request, next: NextFunction): AgentSlug | null {
  const slug = String(req.params.slug);
  if (isAgentSlug(slug)) return slug;
  next();
  return null;
}

function sendError(res: Response, err: unknown): boolean {
  if (err instanceof AgentPageError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  return false;
}

agentsPageRouter.get("/api/agents", requireAgentsOrg, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getAgentsOverview(res.locals.user as User, res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

agentsPageRouter.get("/api/agents/:slug", requireAgentsOrg, async (req, res, next) => {
  const slug = agentSlug(req, next);
  if (!slug) return;
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getAgentDetail(res.locals.user as User, res.locals.orgId as string, slug));
  } catch (err) {
    next(err);
  }
});

const activityQuery = z.object({ before: z.iso.datetime({ offset: true }).optional() });

// Næste side af aktivitetsloggen: handlinger og kørsler før ?before (tidspunktet på den sidst viste).
agentsPageRouter.get("/api/agents/:slug/activity", requireAgentsOrg, async (req, res, next) => {
  const slug = agentSlug(req, next);
  if (!slug) return;
  const query = activityQuery.safeParse(req.query);
  if (!query.success) return void res.status(400).json({ error: "before skal være et tidspunkt (ISO 8601)." });
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await agentActivity(res.locals.orgId as string, agentDefinition(slug), { before: query.data.before }));
  } catch (err) {
    next(err);
  }
});

agentsPageRouter.put("/api/agents/:slug/settings", requireAgentsOrg, async (req, res, next) => {
  const slug = agentSlug(req, next);
  if (!slug) return;
  const user = res.locals.user as User;
  if (user.role === "user") return void res.status(403).json({ error: "Kun administratorer kan ændre agenternes indstillinger." });
  const body = agentSettingsPatch.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: `Ugyldige indstillinger: ${z.prettifyError(body.error)}` });
  try {
    const orgId = res.locals.orgId as string;
    await updateAgentSettings(orgId, slug, body.data);
    res.json(await getAgentDetail(user, orgId, slug));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const ENTITY_NAMES: Record<string, string> = { contacts: "kontakter", invoices: "fakturaer", products: "produkter" };

// "Hentede 12 kontakter og 40 fakturaer fra Dinero" for hvert forbundet system.
export function syncSummary(result: OrgSyncResult): string {
  const parts: string[] = [];
  for (const [name, connector] of [["Dinero", result.dinero], ["e-conomic", result.economic]] as const) {
    if (!connector || connector.account === null) continue;
    const { contacts, invoices, products } = connector.synced;
    const counts = [
      contacts !== undefined ? plural(contacts, "kontakt", "kontakter") : null,
      invoices !== undefined ? plural(invoices, "faktura", "fakturaer") : null,
      products !== undefined ? plural(products, "produkt", "produkter") : null,
    ].filter((p): p is string => p !== null);
    if (counts.length) parts.push(`hentede ${counts.length > 1 ? `${counts.slice(0, -1).join(", ")} og ${counts.at(-1)}` : counts[0]} fra ${name}`);
    if (connector.failed.length) parts.push(`${connector.failed.map((f) => ENTITY_NAMES[f.entity] ?? f.entity).join(", ")} fra ${name} fejlede`);
  }
  if (result.warnings.length) parts.push(`${plural(result.warnings.length, "advarsel", "advarsler")}`);
  if (!parts.length) return "Intet at synkronisere";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// "Kør nu": salgsagenten (hele pipelinen for organisationen) og datasynkroniseringen (organisationens regnskabssystemer).
// Svarer, når kørslen er færdig. 409, hvis en kørsel allerede er i gang, agenten er pauset eller ikke kan køres manuelt;
// 400, hvis det system, agenten kræver, ikke er forbundet.
agentsPageRouter.post("/api/agents/:slug/run", requireAgentsOrg, async (req, res, next) => {
  const slug = agentSlug(req, next);
  if (!slug) return;
  const orgId = res.locals.orgId as string;
  try {
    if (slug === "sales") {
      const result = await scanOrganizationNow(orgId);
      if (!result) return void res.status(409).json({ error: "Indbakken bliver allerede scannet. Prøv igen om lidt." });
      return void res.json({ ...result, summary: manualScanSummary(result) });
    }
    if (slug === "sync") {
      const result = await syncOrganizationNow(orgId);
      if (!result) return void res.status(409).json({ error: "En synkronisering kører allerede. Prøv igen om lidt." });
      return void res.json({ summary: syncSummary(result), warnings: result.warnings });
    }
    res.status(409).json({ error: `${agentDefinition(slug).name} kan ikke køres manuelt.` });
  } catch (err) {
    if (err instanceof AgentPausedError) return void res.status(409).json({ error: err.message });
    if (err instanceof NoMailboxError || err instanceof NoAccountingConnectionError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});
