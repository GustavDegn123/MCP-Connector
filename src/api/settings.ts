import { Router } from "express";
import * as z from "zod/v4";
import { requirePlatformAdmin, requireSession } from "../auth/session.js";
import { encryptSecret, testConnectionConfig } from "../connectors/sql/connection.js";
import { testEconomicTokens } from "../connectors/economic/auth.js";
import { checkUserBudget, connectorBlocked, countUserQuotesThisMonth } from "../services/index.js";
import { getOrgTier } from "../db/organizations.js";
import type { User } from "../db/users.js";
import {
  deleteEconomicConnection,
  deleteSqlConnection,
  getEconomicConnection,
  getSqlConnection,
  upsertEconomicConnection,
  upsertSqlConnection,
} from "../db/supabase.js";

const sqlConnectionSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65_535).default(1433),
  database: z.string().trim().min(1).max(128),
  username: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(1024),
  encrypt: z.boolean().default(true),
});

const economicConnectionSchema = z.object({
  appSecretToken: z.string().trim().min(1).max(512),
  agreementGrantToken: z.string().trim().min(1).max(512),
});

export const settingsRouter = Router();

// Password returneres aldrig – heller ikke krypteret.
settingsRouter.get("/api/sql-connection", requireSession, async (_req, res) => {
  try {
    const row = await getSqlConnection(res.locals.userId as string);
    if (!row) {
      res.json({ configured: false });
      return;
    }
    res.json({ configured: true, host: row.host, port: row.port, database: row.database, username: row.username, encrypt: row.encrypt });
  } catch (err) {
    console.error("Fejl i GET /api/sql-connection:", err);
    res.status(500).json({ error: "Kunne ikke hente SQL-forbindelsen." });
  }
});

// Forbindelsen testes før den gemmes, så en forkert konfiguration aldrig overskriver en virkende.
settingsRouter.post("/api/sql-connection", requirePlatformAdmin, async (req, res) => {
  const parsed = sqlConnectionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, error: z.prettifyError(parsed.error) });
    return;
  }

  const config = parsed.data;
  const test = await testConnectionConfig(config);
  if (!test.success) {
    res.status(400).json({ success: false, error: `Kunne ikke forbinde: ${test.message}` });
    return;
  }

  try {
    await upsertSqlConnection({ userId: res.locals.userId as string, ...config, password: encryptSecret(config.password) });
    res.json({ success: true, message: test.message });
  } catch (err) {
    console.error("Fejl i POST /api/sql-connection:", err);
    res.status(500).json({ success: false, error: "Forbindelsen virker, men kunne ikke gemmes." });
  }
});

settingsRouter.delete("/api/sql-connection", requirePlatformAdmin, async (_req, res) => {
  try {
    const deleted = await deleteSqlConnection(res.locals.userId as string);
    res.json({ success: true, deleted });
  } catch (err) {
    console.error("Fejl i DELETE /api/sql-connection:", err);
    res.status(500).json({ success: false, error: "Kunne ikke slette SQL-forbindelsen." });
  }
});

// --- e-conomic: tokens returneres aldrig; kun om forbindelsen findes og firmanavnet ---

settingsRouter.get("/api/economic-connection", requireSession, async (_req, res) => {
  try {
    const row = await getEconomicConnection(res.locals.userId as string);
    res.json(row ? { configured: true, companyName: row.companyName } : { configured: false });
  } catch (err) {
    console.error("Fejl i GET /api/economic-connection:", err);
    res.status(500).json({ error: "Kunne ikke hente e-conomic-forbindelsen." });
  }
});

// Tokens testes mod /self før de gemmes, så forkerte tokens aldrig overskriver en virkende forbindelse.
settingsRouter.post("/api/economic-connection", requireSession, async (req, res) => {
  const parsed = economicConnectionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, error: z.prettifyError(parsed.error) });
    return;
  }

  const blocked = await connectorBlocked(res.locals.userId as string, "economic");
  if (blocked) {
    res.status(403).json({ success: false, error: blocked });
    return;
  }

  const tokens = parsed.data;
  const test = await testEconomicTokens(tokens);
  if (!test.success) {
    res.status(400).json({ success: false, error: `Kunne ikke forbinde: ${test.message}` });
    return;
  }

  try {
    await upsertEconomicConnection({
      userId: res.locals.userId as string,
      appSecretToken: encryptSecret(tokens.appSecretToken),
      agreementGrantToken: encryptSecret(tokens.agreementGrantToken),
      companyName: test.companyName ?? null,
    });
    res.json({ success: true, message: test.message });
  } catch (err) {
    console.error("Fejl i POST /api/economic-connection:", err);
    res.status(500).json({ success: false, error: "Forbindelsen virker, men kunne ikke gemmes." });
  }
});

settingsRouter.delete("/api/economic-connection", requirePlatformAdmin, async (_req, res) => {
  try {
    const deleted = await deleteEconomicConnection(res.locals.userId as string);
    res.json({ success: true, deleted });
  } catch (err) {
    console.error("Fejl i DELETE /api/economic-connection:", err);
    res.status(500).json({ success: false, error: "Kunne ikke slette e-conomic-forbindelsen." });
  }
});

// Forbrug-siden i indstillingerne: brugerens eget AI-forbrug i kroner mod planens budget og, på starter, tilbuddene denne måned.
// Kunderne ser hverken tokens, USD eller modeller; det detaljerede forbrug står kun på platform admins AI Usage-side.
// budget.limitDkk og quotes er null, når planen ikke har en grænse (enterprise og platformens egen organisation).
settingsRouter.get("/api/usage/me", requireSession, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const user = res.locals.user as User;
    const tier = user.orgId ? await getOrgTier(user.orgId) : null;
    if (!user.orgId || !tier) return void res.json({ plan: null, budget: null, quotes: null });
    const { tilbudLimit } = tier.features;
    const [budget, quotesUsed] = await Promise.all([
      checkUserBudget(user.email, user.orgId),
      tilbudLimit === null ? null : countUserQuotesThisMonth(user.email, user.orgId),
    ]);
    res.json({
      plan: tier.plan,
      budget: { usedDkk: budget.usedDkk, limitDkk: budget.limitDkk },
      quotes: tilbudLimit === null ? null : { used: quotesUsed, limit: tilbudLimit },
    });
  } catch (err) {
    next(err);
  }
});
