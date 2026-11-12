import type * as z from "zod/v4";
import type { PersonalConnector } from "../db/organizations.js";
import type { ConnectorTool, ToolContext, ToolSpec } from "../tools/types.js";
import { auditToolCall, isAudited } from "./audit.js";
import { assertConnectorAllowed, type ConnectorCredentials, withConnection } from "./connections.js";

// --- Tool-definitioner: validering, org-tjek og credentials ét sted for alle connectors ---
// Tjekket ligger i selve run, så det også gælder tools, der kaldes direkte af andre tools (fx search_everywhere).

// Tools der får brugerens forbindelse (Graph-token, Google-klient, Dinero-klient osv.).
export function defineConnectorTool<C extends PersonalConnector, S extends z.ZodObject>(connector: C, tool: ToolSpec<S, ConnectorCredentials[C]>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      return withConnection(ctx, connector, (credentials) => tool.run(credentials, args));
    },
  };
}

// Tools der selv slår brugerens forbindelse op ud fra userId (SQL Server, Slack, e-conomic). Med connector kræves det,
// at organisationen har slået den til.
export function defineUserTool<S extends z.ZodObject>(tool: ToolSpec<S, string>, connector?: PersonalConnector): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      if (connector) await assertConnectorAllowed(ctx.userId, connector);
      return tool.run(ctx.userId, args);
    },
  };
}

// Kræver ingen forbindelse eller token – tilgængelig for alle brugere.
export function defineOpenTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return defineUserTool(tool);
}

// --- Kørsel: fælles for MCP og chat ---

// Validerer input mod toolets schema, kører det og audit-logger skrivende handlinger. Fejlede kald kaster og logges ikke;
// audit-fejl sluges, så de aldrig ændrer svaret til brugeren.
export async function runTool(tool: ConnectorTool, ctx: ToolContext, input: unknown): Promise<string> {
  const args = tool.schema.parse(input);
  const output = await tool.run(ctx, args);
  if (isAudited(tool)) await auditToolCall(tool, ctx, args, output);
  return output;
}
