import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { deletePersonalConnection } from "../db/connections.js";
import { MAX_FEEDBACK_CHARS, saveFeedback } from "../db/feedback.js";
import { deleteAvatar, isLogoMimeType, logoContentMatches, MAX_LOGO_BYTES, uploadAvatar } from "../db/logos.js";
import { ADMIN_MANAGED_CONNECTORS, PERSONAL_CONNECTORS } from "../db/organizations.js";
import { setOnboardingCompleted, updateDisplayName, type User } from "../db/users.js";

// Den indloggede brugers egen konto: profil, profilbillede, forbindelser og feedback.

export const accountRouter = Router();

accountRouter.patch("/api/me", requireSession, async (req, res, next) => {
  try {
    const parsed = z.object({ displayName: z.string().trim().max(200) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: "Navnet må højst være 200 tegn." });
    const user = await updateDisplayName((res.locals.user as User).id, parsed.data.displayName || null);
    res.json({ displayName: user?.displayName ?? null });
  } catch (err) { next(err); }
});

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
}).single("avatar");

function receiveAvatar(req: Request, res: Response, next: NextFunction): void {
  avatarUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return void res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Billedet er for stort (max 2 MB)." : "Upload ét billede i feltet \"avatar\"." });
    }
    next(err);
  });
}

// requireSession før multer, så kun indloggede brugere kan uploade.
accountRouter.post("/api/me/avatar", requireSession, receiveAvatar, async (req, res, next) => {
  try {
    const file = req.file;
    if (!file) return void res.status(400).json({ error: "Vælg et billede at uploade." });
    if (!isLogoMimeType(file.mimetype) || !logoContentMatches(file.mimetype, file.buffer)) {
      return void res.status(400).json({ error: "Billedet skal være PNG, JPG, SVG eller WebP." });
    }
    res.json({ avatarUrl: await uploadAvatar((res.locals.user as User).id, file.mimetype, file.buffer) });
  } catch (err) { next(err); }
});

accountRouter.delete("/api/me/avatar", requireSession, async (_req, res, next) => {
  try {
    await deleteAvatar((res.locals.user as User).id);
    res.json({ avatarUrl: null });
  } catch (err) { next(err); }
});

// Afbryder en personlig forbindelse ved at slette brugerens tokens. Altid tilladt, også hvis orgen har slået connectoren fra.
// e-conomic, Resights og Dinero afbrydes kun af platform admin (se også DELETE /api/admin/users/:id/connections/:connector).
accountRouter.delete("/api/connections/:connector", requireSession, async (req, res, next) => {
  try {
    const connector = z.enum(PERSONAL_CONNECTORS).safeParse(req.params.connector);
    if (!connector.success) return void res.status(400).json({ error: `connector skal være en af: ${PERSONAL_CONNECTORS.join(", ")}.` });
    if (ADMIN_MANAGED_CONNECTORS.includes(connector.data) && (res.locals.user as User).role !== "platform_admin") {
      return void res.status(403).json({ error: "Forbindelsen administreres af platformen. Kontakt din administrator for at afbryde den." });
    }
    const deleted = await deletePersonalConnection(res.locals.userId as string, connector.data);
    res.json({ success: true, deleted });
  } catch (err) { next(err); }
});

// Velkomstguiden er gennemført (eller sprunget over); den vises ikke automatisk igen.
accountRouter.post("/api/me/onboarding", requireSession, async (_req, res, next) => {
  try {
    await setOnboardingCompleted((res.locals.user as User).id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

accountRouter.post("/api/feedback", requireSession, async (req, res, next) => {
  try {
    const parsed = z.object({ message: z.string().trim().min(1).max(MAX_FEEDBACK_CHARS) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: `Skriv en besked på højst ${MAX_FEEDBACK_CHARS} tegn.` });
    const user = res.locals.user as User;
    await saveFeedback(user.email, user.orgId, parsed.data.message);
    res.status(201).json({ success: true });
  } catch (err) { next(err); }
});
