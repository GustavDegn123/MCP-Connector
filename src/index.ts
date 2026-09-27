import { SERVER_URL } from "./env.js";
import { McpServer } from "@modelcontextprotocol/server";
import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { authRouter } from "./auth-routes.js";
import { oauthMetadata, oauthRouter } from "./oauth.js";
import { registerTools } from "./tools.js";
import { verifier } from "./verify.js";

const PORT = Number(process.env.PORT) || 3000;
const MCP_URL = new URL(`${SERVER_URL}/mcp`);

function createServer(): McpServer {
  const server = new McpServer({ name: "outlook-mcp", version: "0.2.0" });
  registerTools(server);
  return server;
}

const requireMcpToken = requireBearerAuth({
  verifier,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

const app = createMcpExpressApp({ host: "0.0.0.0" });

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
