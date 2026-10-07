import path from "node:path";
import { Router } from "express";
import { getSessionUser } from "../auth/session.js";
import { ownerDir, PPTX_MIME, PRESENTATION_FILE } from "../connectors/presentations/tools.js";

// Præsentationer indeholder forretningsdata, så de serveres ikke statisk: kun den indloggede ejer kan hente sine egne.
export const presentationsRouter = Router();

presentationsRouter.get("/presentations/:file", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    const file = String(req.params.file);
    if (!PRESENTATION_FILE.test(file)) {
      res.status(404).type("text").send("Præsentationen findes ikke.");
      return;
    }
    res.set({
      "Content-Type": PPTX_MIME,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    // Download i stedet for visning; filnavnet er allerede ASCII (slug).
    res.attachment(file);
    res.sendFile(path.join(ownerDir(user.email), file), (err) => {
      if (!err) return;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (!res.headersSent) res.status(404).type("text").send("Præsentationen findes ikke (de gemmes i 30 dage).");
        return;
      }
      next(err);
    });
  } catch (err) {
    next(err);
  }
});
