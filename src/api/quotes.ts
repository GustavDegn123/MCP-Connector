import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import type { User } from "../db/users.js";
import { buildQuotePdf } from "../lib/quote-pdf.js";

// Tilbud som PDF til download. PDF'en laves ved hvert kald ud fra tilbuddets aktuelle indhold, så den aldrig er forældet.
// Kun tilbud i den indloggede brugers egen organisation findes; andre giver 404 ligesom et ukendt id.
export const quotesRouter = Router();

quotesRouter.get("/api/quotes/:id/pdf", requireSession, async (req, res, next) => {
  try {
    const orgId = (res.locals.user as User).orgId;
    const id = z.uuid().safeParse(req.params.id);
    if (!orgId || !id.success) return void res.status(404).json({ error: "Tilbuddet findes ikke." });
    const pdf = await buildQuotePdf(id.data, orgId);
    if (!pdf) return void res.status(404).json({ error: "Tilbuddet findes ikke." });
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${pdf.fileName}"`,
      "Content-Length": String(pdf.buffer.length),
      "Cache-Control": "private, no-store",
    });
    res.send(pdf.buffer);
  } catch (err) {
    next(err);
  }
});
