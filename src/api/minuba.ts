import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { saveMinubaConnection, testMinubaKeys, type MinubaKeys } from "../connectors/minuba/auth.js";
import { getMinubaConnection } from "../db/minuba-connections.js";
import { personalConnectorBlocked } from "../db/users.js";

export const minubaRouter = Router();

// Minuba-forbindelsen på indstillingssiden: status, test og gem. Nøglerne returneres aldrig. Begge felter tomme (eller "demo")
// betyder demo mode (eksempeldata, connectors/minuba/mock-data.ts); kun ét udfyldt afvises. Afbryd sker via
// DELETE /api/connections/minuba (api/account.ts).

const keysSchema = z.object({ apiKey: z.string().trim().max(512).optional(), authKey: z.string().trim().max(512).optional() });

const keysFrom = (body: unknown): MinubaKeys | undefined => {
  const parsed = keysSchema.safeParse(body ?? {});
  if (!parsed.success) return undefined;
  return { apiKey: parsed.data.apiKey || null, authKey: parsed.data.authKey || null };
};

const TOO_LONG = "ApiKey og AuthKey må højst være 512 tegn.";

minubaRouter.get("/api/minuba-connection", requireSession, async (_req, res, next) => {
  try {
    const row = await getMinubaConnection(res.locals.userId as string);
    res.set("Cache-Control", "private, no-store");
    res.json(row ? { configured: true, demo: !row.apiKey, companyName: row.companyName } : { configured: false });
  } catch (err) {
    next(err);
  }
});

// Tester nøglerne (eller demo mode) uden at gemme noget.
minubaRouter.post("/api/minuba-connection/test", requireSession, async (req, res, next) => {
  const keys = keysFrom(req.body);
  if (!keys) return void res.status(400).json({ success: false, error: TOO_LONG });
  try {
    const test = await testMinubaKeys(keys);
    res.status(test.success ? 200 : 400).json(test.success ? test : { ...test, error: test.message });
  } catch (err) {
    next(err);
  }
});

// Testes før de gemmes, så forkerte nøgler aldrig overskriver en virkende forbindelse.
minubaRouter.post("/api/minuba-connection", requireSession, async (req, res, next) => {
  const keys = keysFrom(req.body);
  if (!keys) return void res.status(400).json({ success: false, error: TOO_LONG });
  try {
    const blocked = await personalConnectorBlocked(res.locals.userId as string, "minuba");
    if (blocked) return void res.status(403).json({ success: false, error: blocked });
    const result = await saveMinubaConnection(res.locals.userId as string, keys);
    if (!result.success) return void res.status(400).json({ ...result, error: `Kunne ikke forbinde: ${result.message}` });
    res.json(result);
  } catch (err) {
    next(err);
  }
});
