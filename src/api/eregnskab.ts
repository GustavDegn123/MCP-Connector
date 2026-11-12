import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { saveEregnskabConnection, testEregnskabKey } from "../connectors/eregnskab/auth.js";
import { getEregnskabConnection } from "../db/eregnskab-connections.js";
import { connectorBlocked, isConnected, withConnection } from "../services/index.js";
import { errorMessage } from "../lib/log.js";

export const eregnskabRouter = Router();

// e-Regnskab-forbindelsen på indstillingssiden: status, test og gem. Nøglen returneres aldrig. En tom nøgle betyder demo mode
// (eksempeldata, connectors/eregnskab/demo-data.ts). Afbryd sker via DELETE /api/connections/eregnskab (api/account.ts).

const keySchema = z.object({ apiKey: z.string().trim().max(512).optional() });

const apiKeyFrom = (body: unknown): string | null | undefined => {
  const parsed = keySchema.safeParse(body ?? {});
  if (!parsed.success) return undefined;
  return parsed.data.apiKey || null;
};

eregnskabRouter.get("/api/eregnskab-connection", requireSession, async (_req, res, next) => {
  try {
    const row = await getEregnskabConnection(res.locals.userId as string);
    res.set("Cache-Control", "private, no-store");
    res.json(row ? { configured: true, demo: !row.apiKey, companyName: row.companyName } : { configured: false });
  } catch (err) {
    next(err);
  }
});

// Tester nøglen (eller demo mode) uden at gemme noget.
eregnskabRouter.post("/api/eregnskab-connection/test", requireSession, async (req, res, next) => {
  const apiKey = apiKeyFrom(req.body);
  if (apiKey === undefined) return void res.status(400).json({ success: false, error: "API-nøglen må højst være 512 tegn." });
  try {
    const test = await testEregnskabKey(apiKey);
    res.status(test.success ? 200 : 400).json(test.success ? test : { ...test, error: test.message });
  } catch (err) {
    next(err);
  }
});

// Testes før den gemmes, så en forkert nøgle aldrig overskriver en virkende forbindelse.
eregnskabRouter.post("/api/eregnskab-connection", requireSession, async (req, res, next) => {
  const apiKey = apiKeyFrom(req.body);
  if (apiKey === undefined) return void res.status(400).json({ success: false, error: "API-nøglen må højst være 512 tegn." });
  try {
    const blocked = await connectorBlocked(res.locals.userId as string, "eregnskab");
    if (blocked) return void res.status(403).json({ success: false, error: blocked });
    const result = await saveEregnskabConnection(res.locals.userId as string, apiKey);
    if (!result.success) return void res.status(400).json({ ...result, error: `Kunne ikke forbinde: ${result.message}` });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Faktura-PDF'en, som get_eregnskab_invoice_pdf linker til; hentes med den indloggede brugers forbindelse.
eregnskabRouter.get("/api/eregnskab/invoices/:id/pdf", requireSession, async (req, res, next) => {
  const id = z.coerce.number().int().min(1).safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Fakturaen findes ikke." });
  try {
    const userId = res.locals.userId as string;
    const blocked = await connectorBlocked(userId, "eregnskab");
    if (blocked) return void res.status(403).json({ error: blocked });
    if (!(await isConnected(userId, "eregnskab"))) return void res.status(404).json({ error: "e-Regnskab er ikke forbundet." });
    // API-fejl oversættes i service layer'et (eregnskabError).
    const file = await withConnection({ userId, channel: "web" }, "eregnskab", (client) => client.getFile(`/Invoice/Sales/Sent/${id.data}/PDF`));
    res.set("Cache-Control", "private, no-store");
    res.type(file.contentType).set("Content-Disposition", `inline; filename="faktura-${id.data}.pdf"`).send(file.data);
  } catch (err) {
    if (err instanceof Error && /fandt det ikke/.test(err.message)) return void res.status(404).json({ error: errorMessage(err) });
    next(err);
  }
});
