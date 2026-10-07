import path from "node:path";
import { Router } from "express";
import { getSessionUser } from "../auth/session.js";
import { ownerDir, PRESENTATION_FILE } from "../connectors/presentations/tools.js";

// Præsentationer indeholder forretningsdata, så de serveres ikke statisk: kun den indloggede ejer kan åbne sine egne.
// Al tekst er escapet i HTML'en; CSP'en er ekstra sikring. Siden må kun hente reveal.js fra cdnjs og kan hverken
// kalde API'et (connect-src) eller sende formularer. CSP-sandbox ville isolere den helt, men bryder reveal.js'
// speaker notes (S), der skriver inline-scripts ind i et popup-vindue og viser slides i iframes fra samme side.
const CDN = "https://cdnjs.cloudflare.com";
const CSP = [
  "default-src 'none'",
  `script-src ${CDN} 'unsafe-inline'`,
  `style-src ${CDN} 'unsafe-inline'`,
  `font-src ${CDN} data:`,
  `img-src ${CDN} data:`,
  "frame-src 'self'",
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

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
      "Content-Security-Policy": CSP,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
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
