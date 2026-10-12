import type Anthropic from "@anthropic-ai/sdk";
import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DEFAULT_USER_ID } from "../db/supabase.js";
import { refreshTokenIfNeeded } from "../connectors/microsoft/auth.js";
import { mailTools } from "../connectors/microsoft/mail.js";
import { calendarTools } from "../connectors/microsoft/calendar.js";
import { onedriveTools } from "../connectors/microsoft/onedrive.js";
import { contactsTools } from "../connectors/microsoft/contacts.js";
import { tasksTools } from "../connectors/microsoft/tasks.js";
import { sharepointTools } from "../connectors/microsoft/sharepoint.js";
import { teamsTools } from "../connectors/microsoft/teams.js";
import { gmailTools } from "../connectors/google/gmail.js";
import { googleCalendarTools } from "../connectors/google/calendar.js";
import { driveTools } from "../connectors/google/drive.js";
import { googleContactsTools } from "../connectors/google/contacts.js";
import { googleTasksTools } from "../connectors/google/tasks.js";
import { sqlTools } from "../connectors/sql/tools.js";
import { slackTools } from "../connectors/slack/tools.js";
import { githubTools } from "../connectors/github/tools.js";
import { economicTools } from "../connectors/economic/tools.js";
import { dineroTools } from "../connectors/dinero/tools.js";
import { resightsTools } from "../connectors/resights/tools.js";
import { webTools } from "../connectors/web/tools.js";
import { iotTools } from "../connectors/iot/tools.js";
import { fileTools } from "../connectors/files/tools.js";
import { crossSystemTools } from "../connectors/cross-system/tools.js";
import { presentationTools } from "../connectors/presentations/tools.js";
import { connectionTools } from "../connectors/connections/tools.js";
import { auditTools } from "../connectors/audit/tools.js";
import { auditToolCall, isAudited } from "./audit.js";
import { sourceLabel } from "./sources.js";
import type { ConnectorTool, ToolContext } from "./types.js";

// --- Tool-katalog: én kilde til navn, beskrivelse, schema og implementation ---

// Rækkefølgen er den, MCP-klienter og chatten ser tools i. Connector-navnet bruges i audit-loggen.
const toolGroups: [connector: string, tools: ConnectorTool[]][] = [
  ["outlook", [...mailTools, ...calendarTools, ...onedriveTools, ...contactsTools, ...tasksTools, ...sharepointTools, ...teamsTools]],
  ["google", [...gmailTools, ...googleCalendarTools, ...driveTools, ...googleContactsTools, ...googleTasksTools]],
  ["sql", sqlTools],
  ["slack", slackTools],
  ["github", githubTools],
  ["economic", economicTools],
  ["dinero", dineroTools],
  ["resights", resightsTools],
  ["web", webTools],
  ["iot", iotTools],
  ["files", fileTools],
  ["cross-system", crossSystemTools],
  ["presentations", presentationTools],
  ["connections", connectionTools],
  ["audit", auditTools],
];

export const allTools: ConnectorTool[] = toolGroups.flatMap(([connector, tools]) => tools.map((tool) => ({ ...tool, connector })));

const toolsByName = new Map(allTools.map((tool) => [tool.name, tool]));

export function hasTool(name: string): boolean {
  return toolsByName.has(name);
}

// Tool-gruppens nøgle (fx "resights"), hvis toolet henter data fra et system der vises som kilde; ellers undefined.
export function toolSource(name: string): string | undefined {
  const connector = toolsByName.get(name)?.connector;
  return sourceLabel(connector) ? connector : undefined;
}

// Validerer input via toolets schema og kører det; kaster ved ukendt tool.
export async function executeTool(name: string, input: unknown, ctx: ToolContext): Promise<string> {
  const tool = toolsByName.get(name);
  if (!tool) throw new Error(`Ukendt tool: ${name}`);
  return runAudited(tool, ctx, input);
}

// Skrivende handlinger logges efter gennemført kald (fejlede kald kaster og logges ikke).
// Audit-fejl sluges i auditToolCall, så de aldrig ændrer svaret til brugeren.
async function runAudited(tool: ConnectorTool, ctx: ToolContext, input: unknown): Promise<string> {
  const output = await tool.run(ctx, input);
  if (isAudited(tool)) await auditToolCall(tool, ctx, input, output);
  return output;
}

// --- Chat-API: Anthropic-tooldefinitioner genereres fra de samme zod-schemas som MCP-serveren bruger ---

export function getAnthropicToolDefinitions(): Anthropic.Tool[] {
  return allTools.map((tool) => {
    const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(tool.schema, { io: "input" });
    return {
      name: tool.name,
      description: tool.description,
      input_schema: inputSchema as Anthropic.Tool.InputSchema,
    };
  });
}

// --- MCP-registrering ---

// userId (email) sættes af auth/verify.ts. Fallback til DEFAULT_USER_ID kun når
// requesten slet ikke er autentificeret (fx direkte test) – aldrig ved et token uden bruger.
function userIdFrom(ctx: { http?: { authInfo?: AuthInfo } }): string {
  const authInfo = ctx.http?.authInfo;
  if (!authInfo) return DEFAULT_USER_ID;

  const userId = authInfo.extra?.userId;
  if (typeof userId !== "string" || !userId) throw new Error("Access token er ikke knyttet til en bruger");
  return userId;
}

export function registerMcpTools(server: McpServer): void {
  for (const tool of allTools) {
    if (tool.chatOnly) continue;
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.schema, annotations: tool.annotations },
      async (args, ctx) => {
        const userId = userIdFrom(ctx);
        const text = await runAudited(tool, { userId, accessToken: () => refreshTokenIfNeeded(userId), channel: "mcp" }, args);
        // Claude.ai/Desktop har ingen kilde-badges; kilden står i svaret i stedet.
        const source = sourceLabel(tool.connector);
        return { content: [{ type: "text", text: source ? `${text}\n\n[Kilde: ${source}]` : text }] };
      },
    );
  }
}
