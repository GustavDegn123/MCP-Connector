import { Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { getAgentOverview } from "../connectors/inbox/agent-overview.js";
import { getAgentsPage, manualScanSummary } from "../connectors/inbox/agents.js";
import { AGENT_SCHEDULES, AGENT_TASKS, getAgentSettings, MAX_SIGNATURE_CHARS, setAgentSettings } from "../db/agent-settings.js";
import { INBOX_CLASSIFICATIONS, listInboxItems, listInboxItemsForProject, setInboxItemProcessed } from "../db/inbox.js";
import { getProject } from "../db/projects.js";
import { getQuotes } from "../db/quotes.js";
import { inboxItemViews } from "../connectors/inbox/inbox-view.js";
import type { User } from "../db/users.js";
import { NoMailboxError, scanAllInboxes, scanOrganizationNow } from "../jobs/inbox-scan.js";
import { validSyncKey } from "./sync.js";

export const inboxAgentRouter = Router();

// Ekstern trigger for salgsagenten (jobs/inbox-scan.ts); scheduleren kører den også kl. 6, 12 og 18. Samme X-Sync-Key som
// /api/sync/trigger. ?full=true kører også opfølgning og betalingspåmindelser. Svarer først, når alle organisationer er kørt.
// 409, hvis en kørsel allerede er i gang.
inboxAgentRouter.post("/api/agents/scan-inbox", async (req, res, next) => {
  if (!validSyncKey(req)) {
    if (!process.env.SYNC_SECRET) console.warn(`${new Date().toISOString()} [Inbox] POST /api/agents/scan-inbox afvist: SYNC_SECRET er ikke sat`);
    return void res.status(401).json({ ok: false, error: "Ugyldig eller manglende X-Sync-Key." });
  }
  try {
    const summary = await scanAllInboxes({ full: req.query.full === "true", scheduled: true });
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

// Salgsagentens indstillinger (db/agent-settings.ts): alle i organisationen kan se dem, kun administratorer ændre dem.
inboxAgentRouter.get("/api/agents/settings", requireOrg("Agentindstillingerne"), async (_req, res, next) => {
  try {
    const user = res.locals.user as User;
    res.set("Cache-Control", "private, no-store");
    res.json({ settings: await getAgentSettings(res.locals.orgId as string), canEdit: user.role !== "user" });
  } catch (err) {
    next(err);
  }
});

const settingsBody = z.object({
  tasks: z.object(Object.fromEntries(AGENT_TASKS.map((task) => [task, z.boolean()])) as Record<(typeof AGENT_TASKS)[number], z.ZodBoolean>),
  schedule: z.enum(AGENT_SCHEDULES),
  signature: z.string().trim().max(MAX_SIGNATURE_CHARS).nullable().transform((v) => v || null),
});

inboxAgentRouter.put("/api/agents/settings", requireOrg("Agentindstillingerne"), async (req, res, next) => {
  if ((res.locals.user as User).role === "user") return void res.status(403).json({ error: "Kun administratorer kan ændre agentens indstillinger." });
  const body = settingsBody.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: `Ugyldige indstillinger. Signaturen må højst være ${MAX_SIGNATURE_CHARS} tegn.` });
  try {
    const settings = await setAgentSettings(res.locals.orgId as string, body.data);
    if (!settings) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ settings, canEdit: true });
  } catch (err) {
    next(err);
  }
});

// "Kør nu" for salgsagenten: hele pipelinen for kun den indloggede brugers organisation; svarer, når den er færdig.
// 409, hvis en scanning allerede kører; 400, hvis ingen i organisationen har forbundet Outlook.
inboxAgentRouter.post("/api/agents/sales/run", requireOrg("Salgsagenten"), async (_req, res, next) => {
  try {
    const result = await scanOrganizationNow(res.locals.orgId as string);
    if (!result) return void res.status(409).json({ error: "Indbakken bliver allerede scannet. Prøv igen om lidt." });
    res.json({ ...result, summary: manualScanSummary(result) });
  } catch (err) {
    if (err instanceof NoMailboxError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});

// Mails om én sag til projektdetaljen: henvendelsen, sagen blev oprettet fra, og kundesvar på dens tilbud. Nyeste først.
inboxAgentRouter.get("/api/projects/:id/mails", requireOrg("Indbakken"), async (req, res, next) => {
  const projectId = z.uuid().safeParse(req.params.id);
  if (!projectId.success) return void res.status(404).json({ error: "Sagen findes ikke." });
  try {
    const orgId = res.locals.orgId as string;
    if (!(await getProject(orgId, projectId.data))) return void res.status(404).json({ error: "Sagen findes ikke." });
    const quoteIds = (await getQuotes(orgId, { projectId: projectId.data })).map((q) => q.id);
    const items = await listInboxItemsForProject(orgId, projectId.data, quoteIds);
    res.set("Cache-Control", "private, no-store");
    res.json({ items: await inboxItemViews(orgId, items) });
  } catch (err) {
    next(err);
  }
});

const processedBody = z.object({ processed: z.boolean() });

// Markér en mail som håndteret (eller ventende igen): afvis en henvendelse eller et kundesvar på startskærmen, eller fra projektdetaljen.
inboxAgentRouter.patch("/api/inbox/:id", requireOrg("Indbakken"), async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  const body = processedBody.safeParse(req.body);
  if (!id.success) return void res.status(404).json({ error: "Mailen findes ikke." });
  if (!body.success) return void res.status(400).json({ error: "Angiv processed: true eller false." });
  try {
    const orgId = res.locals.orgId as string;
    const item = await setInboxItemProcessed(orgId, id.data, body.data.processed);
    if (!item) return void res.status(404).json({ error: "Mailen findes ikke." });
    res.json({ item: (await inboxItemViews(orgId, [item]))[0] });
  } catch (err) {
    next(err);
  }
});
