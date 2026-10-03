import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { encryptSecret, testConnectionConfig } from "../connectors/sql/connection.js";
import { deleteSqlConnection, getSqlConnection, upsertSqlConnection } from "../db/supabase.js";

const sqlConnectionSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65_535).default(1433),
  database: z.string().trim().min(1).max(128),
  username: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(1024),
  encrypt: z.boolean().default(true),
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
settingsRouter.post("/api/sql-connection", requireSession, async (req, res) => {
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

settingsRouter.delete("/api/sql-connection", requireSession, async (_req, res) => {
  try {
    const deleted = await deleteSqlConnection(res.locals.userId as string);
    res.json({ success: true, deleted });
  } catch (err) {
    console.error("Fejl i DELETE /api/sql-connection:", err);
    res.status(500).json({ success: false, error: "Kunne ikke slette SQL-forbindelsen." });
  }
});
