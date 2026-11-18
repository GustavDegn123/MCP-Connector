import { requireEnv } from "./lib/env.js";
// Lige efter env.js, så Sentry er initialiseret, før resten af appen indlæses.
import { Sentry } from "./lib/sentry.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { createMcpExpressApp, mcpAuthMetadataRouter } from "@modelcontextprotocol/express";
import { accountRouter } from "./api/account.js";
import { adminRouter } from "./api/admin.js";
import { artifactsRouter } from "./api/artifacts.js";
import { auditRouter } from "./api/audit.js";
import { chatRouter } from "./api/chat.js";
import { connectionsRouter } from "./api/connections.js";
import { documentsRouter } from "./api/documents.js";
import { importRouter } from "./api/import.js";
import { agentActionsRouter } from "./api/agent-actions.js";
import { agentsPageRouter } from "./api/agents-page.js";
import { integrationsPageRouter } from "./api/integrations-page.js";
import { overviewRouter } from "./api/overview.js";
import { eregnskabRouter } from "./api/eregnskab.js";
import { ordrestyringRouter } from "./api/ordrestyring.js";
import { minubaRouter } from "./api/minuba.js";
import { inboxAgentRouter } from "./api/inbox-agent.js";
import { MCP_URL, mcpRouter } from "./api/mcp.js";
import { orgRouter } from "./api/org.js";
import { pagesRouter } from "./api/pages.js";
import { presentationsRouter } from "./api/presentations.js";
import { projectsRouter } from "./api/projects.js";
import { projectsPageRouter } from "./api/projects-page.js";
import { intelligenceRouter } from "./api/intelligence.js";
import { profilePageRouter } from "./api/profile-page.js";
import { settingsPageRouter } from "./api/settings-page.js";
import { quotesRouter } from "./api/quotes.js";
import { searchRouter } from "./api/search.js";
import { settingsRouter } from "./api/settings.js";
import { syncRouter } from "./api/sync.js";
import { oauthMetadata, oauthRouter } from "./auth/oauth.js";
import { authRouter } from "./auth/routes.js";
import { refreshSession } from "./auth/session.js";
import { startSyncScheduler } from "./jobs/scheduler.js";
import { supabase } from "./db/supabase.js";
import { applyRateLimits } from "./lib/rate-limit.js";

const PORT = Number(process.env.PORT) || 3000;
// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

// 1mb i stedet for 100kb, så lange chat-historikker kan sendes.
const app = createMcpExpressApp({ host: "0.0.0.0", jsonLimit: "1mb" });
// Fly.io's proxy står foran appen; uden dette er req.ip proxyens IP, og alle brugere ville dele én rate limit.
app.set("trust proxy", 1);
// Security headers med håndhævet CSP. Alle scripts og stylesheets serveres fra egen origin (vendor-biblioteker ligger i
// public/js/vendor/); kun Google Fonts er eksternt. Resten af direktiverne er helmets standard (default-src 'self',
// object-src 'none', script-src-attr 'none', form-action 'self' osv.).
// Billeder: logoer, favicons, avatarer og dokument-previews ligger i Supabase Storage (db/logos.ts, db/documents.ts).
const SUPABASE_ORIGIN = new URL(requireEnv("SUPABASE_URL")).origin;
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:", SUPABASE_ORIGIN],
        frameAncestors: ["'none'"],
        // Kun i produktion: lokalt kører appen på http://localhost.
        upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null,
      },
    },
  }),
);
app.use(cookieParser());
app.use(refreshSession);
applyRateLimits(app);

// Sider der kræver login (/chat, /settings, /admin, /login) før static, så de ikke serveres direkte.
app.use(pagesRouter);
// CSS, JS og de offentlige sider (login, magic, OAuth). Landingssiden ligger i et separat projekt; "/" håndteres af pagesRouter.
app.use(express.static(PUBLIC_DIR, { index: false }));

// Fly.io's health check (fly.toml, hvert 30. sekund, timeout 5 s). Svarer 503, hvis databasen ikke svarer.
// supabase-js kan ikke sende rå SQL; et head-opslag med limit 1 er PostgREST's svar på SELECT 1 (ingen rækker hentes).
const HEALTH_DB_TIMEOUT_MS = 3000;
app.get("/health", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const { error } = await supabase()
      .from("organizations")
      .select("id", { head: true })
      .limit(1)
      .abortSignal(AbortSignal.timeout(HEALTH_DB_TIMEOUT_MS));
    if (error) throw new Error(error.message);
    res.json({ status: "ok", db: true });
  } catch (err) {
    console.error(`${new Date().toISOString()} [Health] Database check failed:`, err instanceof Error ? err.message : err);
    res.status(503).json({ status: "error", db: false });
  }
});

// /.well-known/oauth-protected-resource/mcp + /.well-known/oauth-authorization-server
app.use(
  mcpAuthMetadataRouter({
    oauthMetadata,
    resourceServerUrl: MCP_URL,
    scopesSupported: oauthMetadata.scopes_supported,
    resourceName: "ABSALO",
  }),
);
app.use(oauthRouter);
app.use("/auth", authRouter);
app.use(chatRouter);
app.use(settingsRouter);
app.use(adminRouter);
app.use(orgRouter);
app.use(accountRouter);
app.use(presentationsRouter);
app.use(artifactsRouter);
app.use(auditRouter);
app.use(searchRouter);
app.use(connectionsRouter);
app.use(syncRouter);
app.use(inboxAgentRouter);
app.use(agentsPageRouter);
app.use(integrationsPageRouter);
app.use(agentActionsRouter);
app.use(overviewRouter);
app.use(eregnskabRouter);
app.use(ordrestyringRouter);
app.use(minubaRouter);
app.use(importRouter);
app.use(quotesRouter);
app.use(projectsRouter);
app.use(projectsPageRouter);
app.use(documentsRouter);
app.use(intelligenceRouter);
app.use(profilePageRouter);
app.use(settingsPageRouter);
app.use(mcpRouter);

// Sender fejl fra routes til Sentry og giver dem videre til den globale fejlhåndtering nedenfor.
Sentry.setupExpressErrorHandler(app);

// Global fejlhåndtering, efter alle routes: fejlen logges, men brugeren ser kun en generisk besked
// (aldrig stack trace, filstier eller Supabase-fejl). Er svaret allerede startet, lukker Express forbindelsen.
// captureException er en no-op for fejl, Sentry allerede har fanget ovenfor (og når SENTRY_DSN ikke er sat).
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  console.error(`${new Date().toISOString()} [Error] ${req.method} ${req.path}`, err);
  Sentry.captureException(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Der skete en uventet fejl." });
});

// Ukendt tilstand efter en uhåndteret fejl: log, send til Sentry og afslut, så Fly.io genstarter maskinen.
// flush venter højst 2 s på, at Sentry har sendt fejlen, før processen lukkes.
const FATAL_FLUSH_MS = 2000;
async function exitAfterFatal(err: unknown): Promise<void> {
  Sentry.captureException(err, { level: "fatal" });
  await Sentry.flush(FATAL_FLUSH_MS).catch(() => false);
  process.exit(1);
}
process.on("unhandledRejection", (reason) => {
  console.error(`${new Date().toISOString()} [Fatal] Unhandled rejection:`, reason);
  void exitAfterFatal(reason);
});
process.on("uncaughtException", (err) => {
  console.error(`${new Date().toISOString()} [Fatal] Uncaught exception:`, err);
  void exitAfterFatal(err);
});

// Automatisk sync af eksterne systemer (jobs/scheduler.ts); kun i produktion, eller lokalt med ENABLE_SYNC=true.
const SYNC_ENABLED = process.env.NODE_ENV === "production" || process.env.ENABLE_SYNC === "true";

app.listen(PORT, "0.0.0.0", () => {
  console.log(`absalo lytter på port ${PORT}`);
  if (SYNC_ENABLED) startSyncScheduler();
  else console.log(`${new Date().toISOString()} [Sync] Scheduler disabled (not production)`);
});
