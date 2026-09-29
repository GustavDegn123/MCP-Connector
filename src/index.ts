import { SERVER_URL } from "./env.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import { McpServer } from "@modelcontextprotocol/server";
import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { adminRouter } from "./admin-api.js";
import { authRouter } from "./auth-routes.js";
import { chatRouter } from "./chat-api.js";
import { settingsRouter } from "./settings-api.js";
import { getSessionUser, requireSession } from "./session.js";
import { enabledPersonalConnectors, getConnectorStatus, type User } from "./users.js";
import { oauthMetadata, oauthRouter } from "./oauth.js";
import { registerTools } from "./tools.js";
import { verifier } from "./verify.js";

const PORT = Number(process.env.PORT) || 3000;
const MCP_URL = new URL(`${SERVER_URL}/mcp`);
// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

function createServer(): McpServer {
  const server = new McpServer({ name: "outlook-mcp", version: "0.2.0" });
  registerTools(server);
  return server;
}

const requireMcpToken = requireBearerAuth({
  verifier,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

// 1mb i stedet for 100kb, så lange chat-historikker kan sendes.
const app = createMcpExpressApp({ host: "0.0.0.0", jsonLimit: "1mb" });
app.use(cookieParser());

// Sider der kræver login sendes videre til /login (magic link).
app.get("/chat", async (req, res, next) => {
  try {
    if (!(await getSessionUser(req))) {
      res.redirect("/login");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "chat.html"));
  } catch (err) {
    next(err);
  }
});

app.get("/admin", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (user.role !== "platform_admin" && user.role !== "org_admin") {
      res.redirect("/chat?error=admin");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "admin.html"));
  } catch (err) {
    next(err);
  }
});

app.get("/login", async (req, res, next) => {
  try {
    if (await getSessionUser(req)) {
      res.redirect("/chat");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "login.html"));
  } catch (err) {
    next(err);
  }
});

// Landing page på GET /.
app.use(express.static(PUBLIC_DIR));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// /.well-known/oauth-protected-resource/mcp + /.well-known/oauth-authorization-server
app.use(
  mcpAuthMetadataRouter({
    oauthMetadata,
    resourceServerUrl: MCP_URL,
    scopesSupported: oauthMetadata.scopes_supported,
    resourceName: "Outlook MCP",
  }),
);
app.use(oauthRouter);
app.use("/auth", authRouter);
app.use(chatRouter);
app.use(settingsRouter);
app.use(adminRouter);

app.get("/api/me", requireSession, async (_req, res) => {
  const user = res.locals.user as User;
  const me = {
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    organization: user.organization,
    enabledPersonalConnectors: enabledPersonalConnectors(user),
  };
  try {
    const connectors = (await getConnectorStatus([user.email])).get(user.email);
    res.json({ ...me, connectors });
  } catch (err) {
    // Chatten skal stadig kunne vise brugeren, selvom opslaget af forbindelser fejler.
    console.error("Kunne ikke hente forbindelser:", err);
    res.json({ ...me, connectors: null });
  }
});

// Stateless: ny server + transport pr. request, ingen sessions.
app.post("/mcp", requireMcpToken, async (req, res) => {
  const server = createServer();
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Fejl i MCP-request:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Stateless server: ingen SSE-stream eller sessions at lukke.
app.all("/mcp", requireMcpToken, (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`outlook-mcp lytter på port ${PORT}`);
});
