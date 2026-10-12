import { Router } from "express";
import { McpServer } from "@modelcontextprotocol/server";
import { getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { verifier } from "../auth/verify.js";
import { SERVER_URL } from "../lib/env.js";
import { registerMcpTools } from "../tools/registry.js";

export const MCP_URL = new URL(`${SERVER_URL}/mcp`);

function createServer(): McpServer {
  const server = new McpServer({ name: "ga-consulting-mcp", version: "0.2.0" });
  registerMcpTools(server);
  return server;
}

const requireMcpToken = requireBearerAuth({
  verifier,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

export const mcpRouter = Router();

// Stateless: ny server + transport pr. request, ingen sessions.
mcpRouter.post("/mcp", requireMcpToken, async (req, res) => {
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
mcpRouter.all("/mcp", requireMcpToken, (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
});
