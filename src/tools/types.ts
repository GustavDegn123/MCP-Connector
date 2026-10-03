import type { ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

export interface ToolContext {
  userId: string;
  // Hentes først når et Graph-tool kører, så SQL-tools ikke kræver Microsoft-tokens.
  accessToken: () => Promise<string>;
}

export interface ConnectorTool {
  name: string;
  description: string;
  schema: z.ZodObject;
  annotations: ToolAnnotations;
  // Kun i chat-API'et (fx uploadede filer, som MCP-klienter ikke har); registreres ikke som MCP-tool.
  chatOnly?: boolean;
  // Validerer og udfylder defaults via schema, så MCP og chat-API opfører sig ens.
  run: (ctx: ToolContext, input: unknown) => Promise<string>;
}

export interface ToolSpec<S extends z.ZodObject, A> {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run: (auth: A, args: z.output<S>) => Promise<string>;
}

// Tools der selv slår brugerens forbindelse op (SQL Server, Slack) ud fra userId.
export function defineUserTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return { ...tool, run: (ctx, input) => tool.run(ctx.userId, tool.schema.parse(input)) };
}

// Kræver ingen forbindelse eller token – tilgængelig for alle brugere.
export function defineOpenTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return { ...tool, run: (ctx, input) => tool.run(ctx.userId, tool.schema.parse(input)) };
}
