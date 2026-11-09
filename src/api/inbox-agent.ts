import { Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { getAgentOverview } from "../connectors/inbox/agent-overview.js";
import { getAgentsPage, manualScanSummary } from "../connectors/inbox/agents.js";
import { INBOX_CLASSIFICATIONS, listInboxItems } from "../db/inbox.js";
import type { User } from "../db/users.js";
import { NoMailboxError, scanAllInboxes, scanOrganizationNow } from "../jobs/inbox-scan.js";
import { validSyncKey } from "./sync.js";

export const inboxAgentRouter = Router();

// Trigger for indbakke-agenten (jobs/inbox-scan.ts), fx et cron-job hvert 15. minut. Samme X-Sync-Key som /api/sync/trigger.
// Svarer først, når alle organisationer er scannet. 409, hvis en scanning allerede kører.
inboxAgentRouter.post("/api/agents/scan-inbox", async (req, res, next) => {
  if (!validSyncKey(req)) {
    if (!process.env.SYNC_SECRET) console.warn(`${new Date().toISOString()} [Inbox] POST /api/agents/scan-inbox afvist: SYNC_SECRET er ikke sat`);
    return void res.status(401).json({ ok: false, error: "Ugyldig eller manglende X-Sync-Key." });
  }
  try {
    const summary = await scanAllInboxes();
    if (!summary) return void res.status(409).json({ ok: false, error: "En scanning kører allerede. Prøv igen, når den er færdig." });
    res.json({ ok: true, ...summary });
  } catch (err) {
    next(err);
  }
});

const itemsQuery = z.object({
  classification: z.enum(INBOX_CLASSIFICATIONS).optional(),
  processed: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
});

// Den indloggede brugers organisations indbakke-elementer, nyeste først. ?classification=lead&processed=false
inboxAgentRouter.get("/api/agents/inbox-items", requireOrg("Indbakken"), async (req, res, next) => {
  const query = itemsQuery.safeParse(req.query);
  if (!query.success) return void res.status(400).json({ error: "classification skal være lead, quote_response, invoice eller other; processed true eller false." });
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await listInboxItems(res.locals.orgId as string, query.data));
  } catch (err) {
    next(err);
  }
});

// Agent-oversigten på chattens startskærm: ventende opgaver i den indloggede brugers organisation, samlet i ét kald.
inboxAgentRouter.get("/api/agents/overview", requireOrg("Agent-oversigten"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getAgentOverview(res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

// Agent-siden: organisationens agenter med status og seneste kørsel, og en samlet aktivitetslog.
inboxAgentRouter.get("/api/agents", requireOrg("Agenterne"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await getAgentsPage(res.locals.user as User, res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

// "Kør nu" for indbakke-agenten: scanner kun den indloggede brugers organisation og svarer, når den er færdig.
// 409, hvis en scanning allerede kører; 400, hvis ingen i organisationen har forbundet Outlook.
inboxAgentRouter.post("/api/agents/inbox/run", requireOrg("Indbakke-agenten"), async (_req, res, next) => {
  try {
    const result = await scanOrganizationNow(res.locals.orgId as string);
    if (!result) return void res.status(409).json({ error: "Indbakken bliver allerede scannet. Prøv igen om lidt." });
    res.json({ ...result, summary: manualScanSummary(result) });
  } catch (err) {
    if (err instanceof NoMailboxError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});
