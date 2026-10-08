import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { getSessionUser } from "../auth/session.js";
import { PRESENTATION_FILE } from "../connectors/presentations/tools.js";
import { openPresentation, PPTX_MIME } from "../db/presentations.js";

// Præsentationer indeholder forretningsdata, så de serveres ikke statisk: kun den indloggede ejer kan hente sine egne.
// Filerne hentes fra den private Supabase Storage-bucket og streames videre.
export const presentationsRouter = Router();

presentationsRouter.get("/presentations/:file", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    const file = String(req.params.file);
    const presentation = PRESENTATION_FILE.test(file) ? await openPresentation(user.id, file) : null;
    if (!presentation) {
      res.status(404).type("text").send("Præsentationen findes ikke (de gemmes i 30 dage).");
      return;
    }
    res.set({
      "Content-Type": PPTX_MIME,
      "Content-Length": String(presentation.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    // Download i stedet for visning; filnavnet er allerede ASCII (slug).
    res.attachment(file);
    await pipeline(presentation.stream, res);
  } catch (err) {
    if (res.headersSent) {
      res.destroy(err as Error);
      return;
    }
    next(err);
  }
});
