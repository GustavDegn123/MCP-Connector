import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { saveOrdrestyringConnection, testOrdrestyringToken } from "../connectors/ordrestyring/auth.js";
import { getOrdrestyringConnection } from "../db/ordrestyring-connections.js";
import { personalConnectorBlocked } from "../db/users.js";

export const ordrestyringRouter = Router();

// Ordrestyring.dk-forbindelsen på indstillingssiden: status, test og gem. Tokenet returneres aldrig. Et tomt token (eller "demo")
// betyder demo mode (eksempeldata, connectors/ordrestyring/mock-data.ts). Afbryd sker via DELETE /api/connections/ordrestyring
// (api/account.ts). Feltet hedder apiKey som i e-Regnskab-dialogen, så indstillingssiden kan bruge samme formular.

const keySchema = z.object({ apiKey: z.string().trim().max(1024).optional() });

const tokenFrom = (body: unknown): string | null | undefined => {
  const parsed = keySchema.safeParse(body ?? {});
  if (!parsed.success) return undefined;
  return parsed.data.apiKey || null;
};

const TOO_LONG = "API-tokenet må højst være 1024 tegn.";

ordrestyringRouter.get("/api/ordrestyring-connection", requireSession, async (_req, res, next) => {
  try {
    const row = await getOrdrestyringConnection(res.locals.userId as string);
    res.set("Cache-Control", "private, no-store");
    res.json(row ? { configured: true, demo: !row.apiToken, companyName: row.companyName } : { configured: false });
  } catch (err) {
    next(err);
  }
});

// Tester tokenet (eller demo mode) uden at gemme noget.
ordrestyringRouter.post("/api/ordrestyring-connection/test", requireSession, async (req, res, next) => {
  const apiToken = tokenFrom(req.body);
  if (apiToken === undefined) return void res.status(400).json({ success: false, error: TOO_LONG });
  try {
    const test = await testOrdrestyringToken(apiToken);
    res.status(test.success ? 200 : 400).json(test.success ? test : { ...test, error: test.message });
  } catch (err) {
    next(err);
  }
});

// Testes før det gemmes, så et forkert token aldrig overskriver en virkende forbindelse.
ordrestyringRouter.post("/api/ordrestyring-connection", requireSession, async (req, res, next) => {
  const apiToken = tokenFrom(req.body);
  if (apiToken === undefined) return void res.status(400).json({ success: false, error: TOO_LONG });
  try {
    const blocked = await personalConnectorBlocked(res.locals.userId as string, "ordrestyring");
    if (blocked) return void res.status(403).json({ success: false, error: blocked });
    const result = await saveOrdrestyringConnection(res.locals.userId as string, apiToken);
    if (!result.success) return void res.status(400).json({ ...result, error: `Kunne ikke forbinde: ${result.message}` });
    res.json(result);
  } catch (err) {
    next(err);
  }
});
