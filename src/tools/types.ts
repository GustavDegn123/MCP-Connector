import type { ToolAnnotations } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import type { ServiceContext } from "../services/connections.js";

// Tool-kald har altid en request-kontekst (services/connections.ts: createServiceContext), så Outlook-tokenet genbruges.
export interface ToolContext extends ServiceContext {
  // Hentes først når et Graph-tool kører, så SQL-tools ikke kræver Microsoft-tokens.
  accessToken: () => Promise<string>;
}

export interface ConnectorTool {
  name: string;
  description: string;
  schema: z.ZodObject;
  annotations: ToolAnnotations;
  // Handling i audit-loggen, fx "invoice.create". Skrivende tools uden auditAction logges med toolnavnet.
  auditAction?: string;
  // Sættes af registry ud fra connector-gruppen; bruges i audit-loggen.
  connector?: string;
  // Kun i chat-API'et (fx uploadede filer, som MCP-klienter ikke har); registreres ikke som MCP-tool.
  chatOnly?: boolean;
  // Validerer og udfylder defaults via schema, så MCP og chat-API opfører sig ens (også når et tool kalder et andet direkte).
  run: (ctx: ToolContext, input: unknown) => Promise<string>;
}

export interface ToolSpec<S extends z.ZodObject, A> {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  auditAction?: string;
  run: (auth: A, args: z.output<S>) => Promise<string>;
}

// Definitionerne ligger i service layer'et (org-tjek og credentials ét sted); eksporteres også herfra for eksisterende imports.
export { defineOpenTool, defineUserTool } from "../services/tools.js";
