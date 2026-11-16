import "./lib/env.js";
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
import { applyRateLimits } from "./lib/rate-limit.js";

const PORT = Number(process.env.PORT) || 3000;
// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

// 1mb i stedet for 100kb, så lange chat-historikker kan sendes.
const app = createMcpExpressApp({ host: "0.0.0.0", jsonLimit: "1mb" });
// Fly.io's proxy står foran appen; uden dette er req.ip proxyens IP, og alle brugere ville dele én rate limit.
app.set("trust proxy", 1);
// Security headers. CSP kører i report-only, indtil overtrædelserne (inline-scripts, Chart.js fra CDN, eksterne logoer) er ryddet op.
app.use(
  helmet({
    contentSecurityPolicy: {
      reportOnly: true,
      directives: {
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        frameAncestors: ["'none'"],
        // Ignoreres af browsere i report-only og ville give en advarsel i konsollen.
        upgradeInsecureRequests: null,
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

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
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

// Global fejlhåndtering, efter alle routes: fejlen logges, men brugeren ser kun en generisk besked
// (aldrig stack trace, filstier eller Supabase-fejl). Er svaret allerede startet, lukker Express forbindelsen.
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  console.error(`${new Date().toISOString()} [Error] ${req.method} ${req.path}`, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Der skete en uventet fejl." });
});

// Ukendt tilstand efter en uhåndteret fejl: log og afslut, så Fly.io genstarter maskinen.
process.on("unhandledRejection", (reason) => {
  console.error(`${new Date().toISOString()} [Fatal] Unhandled rejection:`, reason);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  console.error(`${new Date().toISOString()} [Fatal] Uncaught exception:`, err);
  process.exit(1);
});

// Automatisk sync af eksterne systemer (jobs/scheduler.ts); kun i produktion, eller lokalt med ENABLE_SYNC=true.
const SYNC_ENABLED = process.env.NODE_ENV === "production" || process.env.ENABLE_SYNC === "true";

app.listen(PORT, "0.0.0.0", () => {
  console.log(`absalo lytter på port ${PORT}`);
  if (SYNC_ENABLED) startSyncScheduler();
  else console.log(`${new Date().toISOString()} [Sync] Scheduler disabled (not production)`);
});
