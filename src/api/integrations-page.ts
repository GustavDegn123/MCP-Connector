import { Router } from "express";
import { requireOrg } from "../auth/session.js";
import { connectorDefinition } from "../config/connectors.js";
import { manualScanSummary } from "../connectors/inbox/agents.js";
import { getIntegrationDetail, getIntegrationsPage, integrationVisible } from "../connectors/integrations/integrations-page.js";
import { AgentPausedError } from "../db/agent-settings.js";
import { enabledPersonalConnectors, type User } from "../db/users.js";
import { NoMailboxError, scanOrganizationNow } from "../jobs/inbox-scan.js";
import { NoAccountingConnectionError, syncOrganizationNow } from "../jobs/sync-all.js";
import { syncSummary } from "./agents-page.js";

// Integrationssiden (chat.html#integrations, public/js/integrations.js): integrationerne fra config/connectors.ts med
// organisationens status, detaljer til "Administrér" og "Synkronisér nu". Kun den indloggede brugers egen organisation.
// Forbindelserne oprettes og afbrydes stadig med de eksisterende flows (OAuth, /api/<system>-connection, /api/connections/:key).
export const integrationsPageRouter = Router();

const requireIntegrationsOrg = requireOrg("Integrationerne");
const NOT_FOUND = { error: "Integrationen findes ikke." };

integrationsPageRouter.get("/api/integrations", requireIntegrationsOrg, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getIntegrationsPage(res.locals.user as User, res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

integrationsPageRouter.get("/api/integrations/:id", requireIntegrationsOrg, async (req, res, next) => {
  try {
    const detail = await getIntegrationDetail(res.locals.user as User, res.locals.orgId as string, String(req.params.id));
    if (!detail) return void res.status(404).json(NOT_FOUND);
    res.set("Cache-Control", "private, no-store");
    res.json(detail);
  } catch (err) {
    next(err);
  }
});

// "Synkronisér nu": regnskabssynken for det ene system (Dinero eller e-conomic) eller salgsagentens scanning af indbakken
// (Outlook). Svarer, når kørslen er færdig. 409, hvis integrationen ikke synkroniseres, en kørsel allerede er i gang, eller
// agenten bag er pauset; 400, hvis systemet ikke er forbundet.
integrationsPageRouter.post("/api/integrations/:id/sync", requireIntegrationsOrg, async (req, res, next) => {
  const def = connectorDefinition(String(req.params.id));
  // Systemer, organisationen ikke har slået til, findes ikke for brugeren (som på listen og i detaljerne).
  if (!def || !integrationVisible(def, new Set(enabledPersonalConnectors(res.locals.user as User)))) return void res.status(404).json(NOT_FOUND);
  const orgId = res.locals.orgId as string;
  try {
    if (def.sync === "accounting") {
      const result = await syncOrganizationNow(orgId, def.id as "dinero" | "economic");
      if (!result) return void res.status(409).json({ error: "En synkronisering kører allerede. Prøv igen om lidt." });
      return void res.json({ summary: syncSummary(result) });
    }
    if (def.sync === "inbox") {
      const result = await scanOrganizationNow(orgId);
      if (!result) return void res.status(409).json({ error: "Indbakken bliver allerede scannet. Prøv igen om lidt." });
      return void res.json({ summary: manualScanSummary(result) });
    }
    res.status(409).json({ error: `${def.name} læses direkte, når agenterne bruger det, og skal ikke synkroniseres.` });
  } catch (err) {
    if (err instanceof AgentPausedError) return void res.status(409).json({ error: err.message });
    if (err instanceof NoMailboxError || err instanceof NoAccountingConnectionError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});
