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
import { portfolioTools } from "../connectors/portfolio/tools.js";
import { auditToolCall, isAudited } from "./audit.js";
import { sourceLabel } from "./sources.js";
import type { ConnectorTool, ToolContext } from "./types.js";
import { isPersonalConnector, type PersonalConnector } from "../db/organizations.js";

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
  ["portfolio", portfolioTools],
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

// Hvad brugerens org har adgang til ud over de personlige connectors.
export interface ToolAccess {
  // Orgen har porteføljedata (db/portfolio.ts: orgHasPortfolio).
  portfolio?: boolean;
}

// Tools brugeren må se: personlige connectors som organisationen har slået fra, vises slet ikke for Claude,
// og porteføljetools kun for orgs med porteføljedata. (Kørslen tjekker det også, så et kald til et skjult tool stadig afvises.)
export function toolsFor(enabled: readonly PersonalConnector[], access: ToolAccess = {}): ConnectorTool[] {
  return allTools.filter((tool) => {
    if (tool.connector === "portfolio") return access.portfolio === true;
    return !isPersonalConnector(tool.connector) || enabled.includes(tool.connector);
  });
}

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

// JSON-schemas genereres én gang; listen filtreres pr. bruger.
const anthropicDefinitions = new Map(
  allTools.map((tool) => {
    const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(tool.schema, { io: "input" });
    return [tool.name, { name: tool.name, description: tool.description, input_schema: inputSchema as Anthropic.Tool.InputSchema }] as const;
  }),
);

export function getAnthropicToolDefinitions(enabled: readonly PersonalConnector[], access: ToolAccess = {}): Anthropic.Tool[] {
  return toolsFor(enabled, access).map((tool) => anthropicDefinitions.get(tool.name)!);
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

export function registerMcpTools(server: McpServer, enabled: readonly PersonalConnector[], access: ToolAccess = {}): void {
  for (const tool of toolsFor(enabled, access)) {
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
