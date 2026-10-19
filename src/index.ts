import "./lib/env.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import { createMcpExpressApp, mcpAuthMetadataRouter } from "@modelcontextprotocol/express";
import { accountRouter } from "./api/account.js";
import { adminRouter } from "./api/admin.js";
import { artifactsRouter } from "./api/artifacts.js";
import { auditRouter } from "./api/audit.js";
import { chatRouter } from "./api/chat.js";
import { connectionsRouter } from "./api/connections.js";
import { MCP_URL, mcpRouter } from "./api/mcp.js";
import { orgRouter } from "./api/org.js";
import { pagesRouter } from "./api/pages.js";
import { presentationsRouter } from "./api/presentations.js";
import { reportsRouter } from "./api/reports.js";
import { searchRouter } from "./api/search.js";
import { settingsRouter } from "./api/settings.js";
import { oauthMetadata, oauthRouter } from "./auth/oauth.js";
import { authRouter } from "./auth/routes.js";
import { refreshSession } from "./auth/session.js";

const PORT = Number(process.env.PORT) || 3000;
// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

// 1mb i stedet for 100kb, så lange chat-historikker kan sendes.
const app = createMcpExpressApp({ host: "0.0.0.0", jsonLimit: "1mb" });
app.use(cookieParser());
app.use(refreshSession);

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
    resourceName: "G&A Consulting",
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
app.use(reportsRouter);
app.use(artifactsRouter);
app.use(auditRouter);
app.use(searchRouter);
app.use(connectionsRouter);
app.use(mcpRouter);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`ga-consulting-mcp lytter på port ${PORT}`);
});
