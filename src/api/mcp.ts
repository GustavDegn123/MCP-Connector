import { Router } from "express";
import { McpServer } from "@modelcontextprotocol/server";
import { getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { verifier } from "../auth/verify.js";
import { SERVER_URL } from "../lib/env.js";
import { registerMcpTools, type ToolAccess } from "../tools/registry.js";
import { enabledPersonalConnectors, getUserByEmail, hasAccess } from "../db/users.js";
import type { PersonalConnector } from "../db/organizations.js";
import { orgHasPortfolio } from "../db/portfolio.js";

export const MCP_URL = new URL(`${SERVER_URL}/mcp`);

function createServer(enabled: readonly PersonalConnector[], access: ToolAccess): McpServer {
  const server = new McpServer({ name: "ga-consulting-mcp", version: "0.2.0" });
  registerMcpTools(server, enabled, access);
  return server;
}

// Connectors som brugerens organisation har slået til; ukendt eller deaktiveret bruger får ingen personlige connectors og ingen porteføljetools.
async function enabledForToken(userId: unknown): Promise<{ enabled: readonly PersonalConnector[]; access: ToolAccess }> {
  if (typeof userId !== "string") return { enabled: [], access: {} };
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return { enabled: [], access: {} };
  return { enabled: enabledPersonalConnectors(user), access: { portfolio: await orgHasPortfolio(user.orgId) } };
}

const requireMcpToken = requireBearerAuth({
  verifier,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

export const mcpRouter = Router();

// Stateless: ny server + transport pr. request, ingen sessions.
mcpRouter.post("/mcp", requireMcpToken, async (req, res) => {
  let enabled: readonly PersonalConnector[] = [];
  let access: ToolAccess = {};
  try {
    ({ enabled, access } = await enabledForToken(req.auth?.extra?.userId));
  } catch (err) {
    console.error("Kunne ikke hente brugerens connectors til MCP:", err);
  }
  const server = createServer(enabled, access);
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
mcpRouter.all("/mcp", requireMcpToken, (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
});
