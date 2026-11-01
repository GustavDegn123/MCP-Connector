// Samtalehistorik: liste, søgning, opret, hent, omdøb og slet (kun brugerens egne samtaler).
import { Router } from "express";
import * as z from "zod/v4";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  renameConversation,
  searchConversations,
} from "../db/conversations.js";
import { requireSession } from "../auth/session.js";
import type { User } from "../db/users.js";
import { deleteConversationArtifacts } from "../db/artifacts.js";


export const conversationsRouter = Router();

// --- Samtalehistorik ---

const idParam = z.uuid();

conversationsRouter.get("/api/conversations", requireSession, async (_req, res, next) => {
  try {
    res.json({ conversations: await listConversations(res.locals.userId as string) });
  } catch (err) {
    next(err);
  }
});

// Skal stå før /api/conversations/:id, så "search" ikke opfattes som et id.
conversationsRouter.get("/api/conversations/search", requireSession, async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
    res.json({ query: q, results: q ? await searchConversations(res.locals.userId as string, q) : [] });
  } catch (err) {
    next(err);
  }
});

conversationsRouter.post("/api/conversations", requireSession, async (req, res, next) => {
  try {
    const title = typeof req.body?.title === "string" ? req.body.title.slice(0, 200) : undefined;
    res.status(201).json({ id: await createConversation(res.locals.userId as string, title) });
  } catch (err) {
    next(err);
  }
});

conversationsRouter.get("/api/conversations/:id", requireSession, async (req, res, next) => {
  try {
    if (!idParam.safeParse(req.params.id).success) return void res.status(400).json({ error: "Ugyldigt samtale-id." });
    const conversation = await getConversation(req.params.id as string, res.locals.userId as string);
    if (!conversation) return void res.status(404).json({ error: "Samtalen findes ikke." });
    res.json(conversation);
  } catch (err) {
    next(err);
  }
});

conversationsRouter.patch("/api/conversations/:id", requireSession, async (req, res, next) => {
  try {
    const parsed = z.object({ title: z.string().trim().min(1).max(200) }).safeParse(req.body);
    if (!idParam.safeParse(req.params.id).success || !parsed.success) return void res.status(400).json({ error: "Ugyldig titel." });
    const conversation = await renameConversation(req.params.id as string, res.locals.userId as string, parsed.data.title);
    if (!conversation) return void res.status(404).json({ error: "Samtalen findes ikke." });
    res.json(conversation);
  } catch (err) {
    next(err);
  }
});

conversationsRouter.delete("/api/conversations/:id", requireSession, async (req, res, next) => {
  try {
    if (!idParam.safeParse(req.params.id).success) return void res.status(400).json({ error: "Ugyldigt samtale-id." });
    // Artefakterne først: fremmednøglen til samtalen har ingen ON DELETE CASCADE.
    await deleteConversationArtifacts(req.params.id as string, (res.locals.user as User).id);
    const deleted = await deleteConversation(req.params.id as string, res.locals.userId as string);
    if (!deleted) return void res.status(404).json({ error: "Samtalen findes ikke." });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});
