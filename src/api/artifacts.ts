import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { getArtifact, listArtifacts } from "../db/artifacts.js";
import type { User } from "../db/users.js";

// Artefakter til artefakt-panelet i web-chatten. Kun den indloggede ejers egne (filtreret på users.id i db/artifacts.ts).
export const artifactsRouter = Router();

const idSchema = z.uuid();

// Skal stå før /:conversationId, så "content" ikke opfattes som et samtale-id.
artifactsRouter.get("/api/artifacts/content/:id", requireSession, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt artefakt-id." });
    const artifact = await getArtifact(id, (res.locals.user as User).id);
    if (!artifact) return void res.status(404).json({ error: "Artefaktet findes ikke." });
    res.set("Cache-Control", "private, no-store");
    res.json({ artifact });
  } catch (err) {
    next(err);
  }
});

artifactsRouter.get("/api/artifacts/:conversationId", requireSession, async (req, res, next) => {
  try {
    const conversationId = String(req.params.conversationId);
    if (!idSchema.safeParse(conversationId).success) return void res.status(400).json({ error: "Ugyldigt samtale-id." });
    res.set("Cache-Control", "private, no-store");
    res.json({ artifacts: await listArtifacts(conversationId, (res.locals.user as User).id) });
  } catch (err) {
    next(err);
  }
});
