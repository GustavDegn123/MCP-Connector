import type { AuthInfo, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { createGraphClient, refreshTokenIfNeeded } from "./graph.js";
import { executeReadOnlyQuery, formatTable, withUserPool } from "./sql.js";
import { DEFAULT_USER_ID } from "./supabase.js";

// --- Input schemas (delt mellem MCP-serveren og chat-API'et) ---

export const listMessagesSchema = z.object({
  top: z.number().int().min(1).max(50).default(10)
    .describe("Antal beskeder der returneres (max 50)"),
  folder: z.string().default("Inbox")
    .describe("Mappe-navn, fx Inbox, SentItems, Drafts"),
});

export const getMessageSchema = z.object({
  id: z.string().min(1).describe("Message id fra list_messages"),
  format: z.enum(["text", "html"]).default("text")
    .describe("Body-format: text (renset) eller html (rå)"),
});

export const searchMessagesSchema = z.object({
  query: z.string().min(1).describe("Fritekst-søgning (emne, afsender, body)"),
  top: z.number().int().min(1).max(50).default(10)
    .describe("Antal resultater (max 50)"),
});

export const sendMessageSchema = z.object({
  to: z.array(z.email()).min(1).describe("Modtager-emails"),
  subject: z.string().describe("Emne"),
  body: z.string().describe("Mailens indhold"),
  cc: z.array(z.email()).optional().describe("CC-modtagere"),
  bcc: z.array(z.email()).optional().describe("BCC-modtagere"),
  bodyType: z.enum(["text", "html"]).default("text")
    .describe("Format på body"),
  saveToSentItems: z.boolean().default(true)
    .describe("Gem i Sent Items"),
});

// Kalendertider læses og skrives i denne tidszone, medmindre andet angives.
export const DEFAULT_TIME_ZONE = "Europe/Copenhagen";

// Uden offset tolkes tiden i timeZone; med offset (Z/+02:00) er den entydig.
const eventDateTime = z.iso.datetime({ local: true, offset: true });

export const listEventsSchema = z.object({
  top: z.number().int().min(1).max(50).default(10)
    .describe("Antal begivenheder (max 50)"),
  days: z.number().int().min(1).max(30).default(7)
    .describe("Hvor mange dage frem der hentes (max 30)"),
});

export const getEventSchema = z.object({
  id: z.string().min(1).describe("Event id fra list_events eller search_events"),
  format: z.enum(["text", "html"]).default("text")
    .describe("Body-format: text (renset) eller html (rå)"),
});

export const createEventSchema = z.object({
  subject: z.string().min(1).describe("Emne"),
  start: eventDateTime.describe("Starttid som ISO 8601, fx 2026-10-01T10:00:00"),
  end: eventDateTime.describe("Sluttid som ISO 8601, fx 2026-10-01T11:00:00"),
  timeZone: z.string().default(DEFAULT_TIME_ZONE)
    .describe(`Tidszone for start/end uden offset (IANA-navn). Standard: ${DEFAULT_TIME_ZONE}`),
  body: z.string().optional().describe("Beskrivelse"),
  location: z.string().optional().describe("Lokation"),
  attendees: z.array(z.email()).optional().describe("Deltagere (emails); de får en invitation"),
  isOnlineMeeting: z.boolean().default(false)
    .describe("Opret som onlinemøde (fx Teams)"),
});

export const searchEventsSchema = z.object({
  query: z.string().min(1).describe("Tekst der skal indgå i emnet"),
  top: z.number().int().min(1).max(50).default(10)
    .describe("Antal resultater (max 50)"),
});

export const listSchemasSchema = z.object({});

export const listTablesSchema = z.object({
  schema: z.string().min(1).max(128).default("dbo").describe("Schema-navn, fx dbo"),
});

export const describeTableSchema = z.object({
  table: z.string().min(1).max(128).describe("Tabelnavn uden schema, fx Kunder"),
  schema: z.string().min(1).max(128).default("dbo").describe("Schema-navn, fx dbo"),
});

export const queryDatabaseSchema = z.object({
  query: z.string().min(1).max(20_000).describe("SELECT-forespørgsel. Kun læsning, max 100 rækker."),
});

// --- Graph-kald: tager et gyldigt Microsoft access token og returnerer resultatet som tekst ---

function toSummary(m: any) {
  return {
    id: m.id,
    subject: m.subject,
    from: m.from?.emailAddress?.address,
    received: m.receivedDateTime,
    preview: m.bodyPreview,
    read: m.isRead,
  };
}

export async function listMessages(
  accessToken: string,
  { top, folder }: z.output<typeof listMessagesSchema>,
): Promise<string> {
  const res = await createGraphClient(accessToken)
    .api(`/me/mailFolders/${folder}/messages`)
    .top(top)
    .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
    .orderby("receivedDateTime desc")
    .get();

  return JSON.stringify((res.value ?? []).map(toSummary), null, 2);
}

export async function getMessage(
  accessToken: string,
  { id, format }: z.output<typeof getMessageSchema>,
): Promise<string> {
  const m = await createGraphClient(accessToken)
    .api(`/me/messages/${id}`)
    .header("Prefer", `outlook.body-content-type="${format}"`)
    .select("id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,hasAttachments")
    .get();

  return JSON.stringify({
    id: m.id,
    subject: m.subject,
    from: m.from?.emailAddress?.address,
    to: (m.toRecipients ?? []).map((r: any) => r.emailAddress?.address),
    cc: (m.ccRecipients ?? []).map((r: any) => r.emailAddress?.address),
    received: m.receivedDateTime,
    read: m.isRead,
    hasAttachments: m.hasAttachments,
    bodyType: m.body?.contentType,
    body: m.body?.content,
  }, null, 2);
}

export async function searchMessages(
  accessToken: string,
  { query, top }: z.output<typeof searchMessagesSchema>,
): Promise<string> {
  const res = await createGraphClient(accessToken)
    .api("/me/messages")
    .search(`"${query.replace(/"/g, '\\"')}"`)
    .top(top)
    .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
    .get();

  return JSON.stringify((res.value ?? []).map(toSummary), null, 2);
}

export async function sendMessage(
  accessToken: string,
  args: z.output<typeof sendMessageSchema>,
): Promise<string> {
  const toAddr = (a: string) => ({ emailAddress: { address: a } });

  await createGraphClient(accessToken).api("/me/sendMail").post({
    message: {
      subject: args.subject,
      body: {
        contentType: args.bodyType === "html" ? "HTML" : "Text",
        content: args.body,
      },
      toRecipients: args.to.map(toAddr),
      ccRecipients: args.cc?.map(toAddr) ?? [],
      bccRecipients: args.bcc?.map(toAddr) ?? [],
    },
    saveToSentItems: args.saveToSentItems,
  });

  return `Sendt til ${args.to.join(", ")}`;
}

// Graph returnerer tider i den tidszone, Prefer-headeren beder om.
const TIME_ZONE_HEADER = `outlook.timezone="${DEFAULT_TIME_ZONE}"`;

function toEventSummary(e: any) {
  return {
    id: e.id,
    subject: e.subject,
    start: e.start?.dateTime,
    end: e.end?.dateTime,
    timeZone: e.start?.timeZone,
    isAllDay: e.isAllDay,
    location: e.location?.displayName || undefined,
    organizer: e.organizer?.emailAddress?.name ?? e.organizer?.emailAddress?.address,
  };
}

export async function listEvents(
  accessToken: string,
  { top, days }: z.output<typeof listEventsSchema>,
): Promise<string> {
  const now = new Date();
  const until = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const res = await createGraphClient(accessToken)
    .api("/me/calendarView")
    .header("Prefer", TIME_ZONE_HEADER)
    .query({ startDateTime: now.toISOString(), endDateTime: until.toISOString() })
    .top(top)
    .orderby("start/dateTime")
    .select("id,subject,start,end,location,organizer,isAllDay,bodyPreview")
    .get();

  return JSON.stringify(
    (res.value ?? []).map((e: any) => ({ ...toEventSummary(e), preview: e.bodyPreview || undefined })),
    null,
    2,
  );
}

export async function getEvent(
  accessToken: string,
  { id, format }: z.output<typeof getEventSchema>,
): Promise<string> {
  const e = await createGraphClient(accessToken)
    .api(`/me/events/${id}`)
    .header("Prefer", `${TIME_ZONE_HEADER}, outlook.body-content-type="${format}"`)
    .select("id,subject,body,start,end,location,organizer,attendees,isAllDay,recurrence,onlineMeeting,webLink")
    .get();

  return JSON.stringify({
    ...toEventSummary(e),
    attendees: (e.attendees ?? []).map((a: any) => ({
      name: a.emailAddress?.name,
      email: a.emailAddress?.address,
      type: a.type,
      response: a.status?.response,
    })),
    recurrence: e.recurrence ?? undefined,
    onlineMeetingUrl: e.onlineMeeting?.joinUrl ?? undefined,
    webLink: e.webLink,
    bodyType: e.body?.contentType,
    body: e.body?.content,
  }, null, 2);
}

// Tider med offset omregnes til UTC; lokale tider sendes med den valgte tidszone.
function toGraphDateTime(value: string, timeZone: string) {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
    ? { dateTime: new Date(value).toISOString().replace(/Z$/, ""), timeZone: "UTC" }
    : { dateTime: value, timeZone };
}

export async function createEvent(
  accessToken: string,
  args: z.output<typeof createEventSchema>,
): Promise<string> {
  const start = toGraphDateTime(args.start, args.timeZone);
  const end = toGraphDateTime(args.end, args.timeZone);
  if (start.timeZone === end.timeZone && new Date(end.dateTime) <= new Date(start.dateTime)) {
    throw new Error("Sluttidspunktet skal ligge efter starttidspunktet");
  }

  const e = await createGraphClient(accessToken)
    .api("/me/events")
    .header("Prefer", TIME_ZONE_HEADER)
    .post({
      subject: args.subject,
      start,
      end,
      ...(args.body !== undefined && { body: { contentType: "Text", content: args.body } }),
      ...(args.location !== undefined && { location: { displayName: args.location } }),
      attendees: (args.attendees ?? []).map((address) => ({ emailAddress: { address }, type: "required" })),
      isOnlineMeeting: args.isOnlineMeeting,
    });

  return JSON.stringify({
    status: "Begivenheden er oprettet",
    ...toEventSummary(e),
    attendees: (e.attendees ?? []).map((a: any) => a.emailAddress?.address),
    onlineMeetingUrl: e.onlineMeeting?.joinUrl ?? undefined,
    webLink: e.webLink,
  }, null, 2);
}

export async function searchEvents(
  accessToken: string,
  { query, top }: z.output<typeof searchEventsSchema>,
): Promise<string> {
  const res = await createGraphClient(accessToken)
    .api("/me/events")
    .header("Prefer", TIME_ZONE_HEADER)
    // OData-strenge escapes ved at fordoble enkelt-citationstegn.
    .filter(`contains(subject,'${query.replace(/'/g, "''")}')`)
    .top(top)
    .orderby("start/dateTime desc")
    .select("id,subject,start,end,location,organizer,isAllDay")
    .get();

  return JSON.stringify((res.value ?? []).map(toEventSummary), null, 2);
}

// --- SQL Server-kald: tager brugerens id; forbindelsen slås op i sql_connections ---

export async function listSchemas(userId: string): Promise<string> {
  return withUserPool(userId, async (pool) =>
    formatTable(await pool.request().query("SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY SCHEMA_NAME")),
  );
}

export async function listTables(userId: string, { schema }: z.output<typeof listTablesSchema>): Promise<string> {
  return withUserPool(userId, async (pool) =>
    formatTable(
      await pool
        .request()
        .input("schema", schema)
        .query(
          "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @schema ORDER BY TABLE_SCHEMA, TABLE_NAME",
        ),
    ),
  );
}

export async function describeTable(userId: string, { table, schema }: z.output<typeof describeTableSchema>): Promise<string> {
  return withUserPool(userId, async (pool) => {
    const columns = await pool
      .request()
      .input("schema", schema)
      .input("table", table)
      .query(
        "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table ORDER BY ORDINAL_POSITION",
      );
    if (columns.recordset.length === 0) return `Tabellen ${schema}.${table} findes ikke (eller du har ikke adgang til den).`;

    const constraints = await pool
      .request()
      .input("schema", schema)
      .input("table", table)
      .query(
        `SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, kcu.COLUMN_NAME
         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
         JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
           ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = @schema AND tc.TABLE_NAME = @table
         ORDER BY tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
      );

    const parts = [`Kolonner i ${schema}.${table}:\n\n${formatTable(columns)}`];
    if (constraints.recordset.length > 0) parts.push(`Constraints:\n\n${formatTable(constraints)}`);
    return parts.join("\n\n");
  });
}

export async function queryDatabase(userId: string, { query }: z.output<typeof queryDatabaseSchema>): Promise<string> {
  return executeReadOnlyQuery(userId, query);
}

// --- Tool-katalog: én kilde til navn, beskrivelse, schema og implementation ---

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
  // Validerer og udfylder defaults via schema, så MCP og chat-API opfører sig ens.
  run: (ctx: ToolContext, input: unknown) => Promise<string>;
}

interface ToolSpec<S extends z.ZodObject, A> {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run: (auth: A, args: z.output<S>) => Promise<string>;
}

function defineTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return { ...tool, run: async (ctx, input) => tool.run(await ctx.accessToken(), tool.schema.parse(input)) };
}

function defineSqlTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return { ...tool, run: (ctx, input) => tool.run(ctx.userId, tool.schema.parse(input)) };
}

export const connectorTools: ConnectorTool[] = [
  defineTool({
    name: "list_messages",
    description: "Henter de seneste beskeder fra en Outlook-mappe",
    schema: listMessagesSchema,
    annotations: { readOnlyHint: true },
    run: listMessages,
  }),
  defineTool({
    name: "get_message",
    description: "Henter en enkelt besked med fuld body ud fra dens id",
    schema: getMessageSchema,
    annotations: { readOnlyHint: true },
    run: getMessage,
  }),
  defineTool({
    name: "search_messages",
    description: "Fritekst-søgning på tværs af alle mails (emne, afsender, body). Understøtter KQL, fx from:navn eller subject:emne",
    schema: searchMessagesSchema,
    annotations: { readOnlyHint: true },
    run: searchMessages,
  }),
  defineTool({
    name: "send_message",
    description: "Sender en ny mail. Body kan være plain text eller HTML.",
    schema: sendMessageSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: sendMessage,
  }),
  defineTool({
    name: "list_events",
    description: "Henter kommende kalenderbegivenheder",
    schema: listEventsSchema,
    annotations: { readOnlyHint: true },
    run: listEvents,
  }),
  defineTool({
    name: "get_event",
    description: "Henter detaljer om en enkelt kalenderbegivenhed",
    schema: getEventSchema,
    annotations: { readOnlyHint: true },
    run: getEvent,
  }),
  defineTool({
    name: "create_event",
    description: "Opretter en ny kalenderbegivenhed",
    schema: createEventSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: createEvent,
  }),
  defineTool({
    name: "search_events",
    description: "Søger i kalenderbegivenheder efter emne",
    schema: searchEventsSchema,
    annotations: { readOnlyHint: true },
    run: searchEvents,
  }),
  defineSqlTool({
    name: "list_schemas",
    description: "Viser tilgængelige database-schemas",
    schema: listSchemasSchema,
    annotations: { readOnlyHint: true },
    run: listSchemas,
  }),
  defineSqlTool({
    name: "list_tables",
    description: "Viser alle tabeller i databasen",
    schema: listTablesSchema,
    annotations: { readOnlyHint: true },
    run: listTables,
  }),
  defineSqlTool({
    name: "describe_table",
    description: "Viser kolonner, datatyper og constraints for en tabel",
    schema: describeTableSchema,
    annotations: { readOnlyHint: true },
    run: describeTable,
  }),
  defineSqlTool({
    name: "query_database",
    description: "Kører en read-only SQL-forespørgsel (kun SELECT)",
    schema: queryDatabaseSchema,
    annotations: { readOnlyHint: true },
    run: queryDatabase,
  }),
];

// --- MCP-registrering ---

// userId (Microsoft-email) sættes af verify.ts. Fallback til DEFAULT_USER_ID kun når
// requesten slet ikke er autentificeret (fx direkte test) – aldrig ved et token uden bruger.
function userIdFrom(ctx: { http?: { authInfo?: AuthInfo } }): string {
  const authInfo = ctx.http?.authInfo;
  if (!authInfo) return DEFAULT_USER_ID;

  const userId = authInfo.extra?.userId;
  if (typeof userId !== "string" || !userId) throw new Error("Access token er ikke knyttet til en bruger");
  return userId;
}

export function registerTools(server: McpServer): void {
  for (const tool of connectorTools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.schema, annotations: tool.annotations },
      async (args, ctx) => {
        const userId = userIdFrom(ctx);
        const text = await tool.run({ userId, accessToken: () => refreshTokenIfNeeded(userId) }, args);
        return { content: [{ type: "text", text }] };
      },
    );
  }
}
