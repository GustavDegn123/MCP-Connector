import type { AuthInfo, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { createGraphClient, refreshTokenIfNeeded } from "./graph.js";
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

// --- Tool-katalog: én kilde til navn, beskrivelse, schema og implementation ---

export interface OutlookTool {
  name: string;
  description: string;
  schema: z.ZodObject;
  annotations: ToolAnnotations;
  // Validerer og udfylder defaults via schema, så MCP og chat-API opfører sig ens.
  run: (accessToken: string, input: unknown) => Promise<string>;
}

function defineTool<S extends z.ZodObject>(tool: {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run: (accessToken: string, args: z.output<S>) => Promise<string>;
}): OutlookTool {
  return { ...tool, run: (accessToken, input) => tool.run(accessToken, tool.schema.parse(input)) };
}

export const outlookTools: OutlookTool[] = [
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
  for (const tool of outlookTools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.schema, annotations: tool.annotations },
      async (args, ctx) => {
        const accessToken = await refreshTokenIfNeeded(userIdFrom(ctx));
        return { content: [{ type: "text", text: await tool.run(accessToken, args) }] };
      },
    );
  }
}
