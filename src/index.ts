import "./env.js";
import { timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { authRouter } from "./auth-routes.js";
import { registerTools } from "./tools.js";

const PORT = Number(process.env.PORT) || 3000;
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;

if (!MCP_AUTH_TOKEN) {
  console.warn("MCP_AUTH_TOKEN er ikke sat – /mcp afviser alle requests.");
}

function createServer(): McpServer {
  const server = new McpServer({ name: "outlook-mcp", version: "0.2.0" });
  registerTools(server);
  return server;
}

const requireMcpToken: RequestHandler = (req, res, next) => {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  const valid =
    !!MCP_AUTH_TOKEN &&
    token.length === MCP_AUTH_TOKEN.length &&
    timingSafeEqual(Buffer.from(token), Buffer.from(MCP_AUTH_TOKEN));

  if (!valid) {
    res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "unauthorized" });
    return;
  }
  next();
};

const app = createMcpExpressApp({ host: "0.0.0.0" });

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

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
