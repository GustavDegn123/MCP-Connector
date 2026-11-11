import { type Response, Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import {
  AgentActionError,
  agentActionStats,
  agentActionViews,
  approvalQueue,
  approvalSummary,
  approveAgentAction,
  editAgentActionDraft,
  MAX_DRAFT_BODY_CHARS,
  MAX_SUBJECT_CHARS,
  rejectAgentActionById,
} from "../connectors/inbox/agent-actions.js";
import { FollowupError } from "../connectors/inbox/followups.js";
import { QuoteEmailError } from "../connectors/inbox/quote-email.js";
import { AGENT_ACTION_STATUSES, listAgentActions } from "../db/agent-actions.js";
import type { User } from "../db/users.js";

export const agentActionsRouter = Router();

// Salgsagentens handlinger, der venter på godkendelse (connectors/inbox/agent-actions.ts), til Godkendelser-siden: listen med
// faner, antallet til sidebarens badge, rettelse af mailens tekst og pris, "Godkend" (sender mailen) og "Afvis". Alt i den
// indloggede brugers organisation.

const listQuery = z.object({ status: z.enum(AGENT_ACTION_STATUSES).optional() });

// ?status=pending_approval
agentActionsRouter.get("/api/agent-actions", requireOrg("Agent-handlingerne"), async (req, res, next) => {
  const query = listQuery.safeParse(req.query);
  if (!query.success) return void res.status(400).json({ error: "status skal være pending_approval, approved eller rejected." });
  try {
    const orgId = res.locals.orgId as string;
    const actions = await listAgentActions(orgId, query.data);
    res.set("Cache-Control", "private, no-store");
    res.json({ actions: await agentActionViews(orgId, actions) });
  } catch (err) {
    next(err);
  }
});

// Godkendelser-siden: alle ventende handlinger, nyeste først, med kunde, sag, tilbudslinjer, kategori (mail, quote, billing)
// og resumé, plus antal pr. kategori til fanernes badges.
agentActionsRouter.get("/api/agent-actions/approvals", requireOrg("Agent-handlingerne"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await approvalQueue(res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

// Venter på dig, godkendt og afvist i dag, sendt denne uge.
agentActionsRouter.get("/api/agent-actions/stats", requireOrg("Agent-handlingerne"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await agentActionStats(res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

// Forventelige stop svares med deres besked; true, hvis fejlen er besvaret.
function sendError(res: Response, err: unknown): boolean {
  // Tilbuddet kan være ændret siden udkastet (fx accepteret eller uden pris); handlingen venter igen med fejlen.
  const status = err instanceof AgentActionError ? err.status : err instanceof QuoteEmailError || err instanceof FollowupError ? 409 : null;
  if (!status) return false;
  res.status(status).json({ error: (err as Error).message });
  return true;
}

agentActionsRouter.post("/api/agent-actions/:id/approve", requireOrg("Agent-handlingerne"), async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Handlingen findes ikke." });
  try {
    res.json(await approveAgentAction(res.locals.user as User, res.locals.orgId as string, id.data));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

const rejectBody = z.object({ reason: z.string().trim().max(500).optional() });

agentActionsRouter.post("/api/agent-actions/:id/reject", requireOrg("Agent-handlingerne"), async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  const body = rejectBody.safeParse(req.body ?? {});
  if (!id.success) return void res.status(404).json({ error: "Handlingen findes ikke." });
  if (!body.success) return void res.status(400).json({ error: "Årsagen må højst være 500 tegn." });
  try {
    res.json(await rejectAgentActionById(res.locals.user as User, res.locals.orgId as string, id.data, body.data.reason || null));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

const draftBody = z.object({
  body: z.string().trim().min(1).max(MAX_DRAFT_BODY_CHARS),
  subject: z.string().trim().min(1).max(MAX_SUBJECT_CHARS).optional(),
  totalExclVat: z.number().positive().max(1_000_000_000).optional(),
  lines: z
    .array(z.object({ id: z.string().min(1).max(100), description: z.string().trim().min(1).max(500), amount: z.number().min(0).max(1_000_000_000) }))
    .min(1)
    .max(100)
    .optional(),
});

// Brugerens rettelse af mailens emne og tekst og, for tilbud, linjerne eller prisen; kun mens handlingen venter.
agentActionsRouter.put("/api/agent-actions/:id/draft", requireOrg("Agent-handlingerne"), async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  const body = draftBody.safeParse(req.body ?? {});
  if (!id.success) return void res.status(404).json({ error: "Handlingen findes ikke." });
  if (!body.success) return void res.status(400).json({ error: `Mailens tekst skal være mellem 1 og ${MAX_DRAFT_BODY_CHARS} tegn, emnet højst ${MAX_SUBJECT_CHARS}, og linjerne skal have en tekst og et beløb på 0 kr. eller mere.` });
  try {
    const view = await editAgentActionDraft(res.locals.orgId as string, id.data, body.data);
    // Resuméet følger med, så Godkendelser-siden kan vise den nye pris.
    res.json({ action: { ...view, summary: approvalSummary(view) } });
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});
