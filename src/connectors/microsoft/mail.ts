import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { createGraphClient } from "./auth.js";
import { defineTool } from "./define.js";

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

export interface ReceivedMessage {
  id: string;
  subject: string | null;
  fromEmail: string | null;
  fromName: string | null;
  receivedAt: string;
  // Brødteksten som ren tekst (Graph's bodyPreview er kun 255 tegn).
  body: string;
}

// Til indbakke-agenten (jobs/inbox-scan.ts): mails i indbakken modtaget efter since, nyeste først, højst max.
// Tidspunkter i Graph-filtre skrives som UTC med "Z". Databasens "+00:00" ville stå urlencoded i filteret, hvor "+" læses som
// mellemrum, så Graph afviser tidspunktet som værende uden tidszone.
export function graphDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Ugyldigt tidspunkt: ${value}`);
  return date.toISOString();
}

export async function listMessagesSince(accessToken: string, since: string, max: number): Promise<ReceivedMessage[]> {
  const res = await createGraphClient(accessToken)
    .api("/me/mailFolders/Inbox/messages")
    .header("Prefer", 'outlook.body-content-type="text"')
    .filter(`receivedDateTime gt ${graphDateTime(since)}`)
    .orderby("receivedDateTime desc")
    .top(max)
    .select("id,subject,from,receivedDateTime,body")
    .get();

  return (res.value ?? []).map((m: any) => ({
    id: m.id,
    subject: m.subject ?? null,
    fromEmail: m.from?.emailAddress?.address ?? null,
    fromName: m.from?.emailAddress?.name ?? null,
    receivedAt: m.receivedDateTime,
    body: m.body?.content ?? "",
  }));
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

export interface MailAttachment {
  name: string;
  contentType: string;
  content: Buffer;
}

// attachments er ikke en del af tool-schemaet: kun kode (fx send_quote_email) kan vedhæfte filer, ikke AI'en.
// Graph tager vedhæftninger i selve requesten op til ca. 3 MB.
export async function sendMessage(
  accessToken: string,
  args: z.output<typeof sendMessageSchema>,
  attachments: MailAttachment[] = [],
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
      attachments: attachments.map((a) => ({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: a.name,
        contentType: a.contentType,
        contentBytes: a.content.toString("base64"),
      })),
    },
    saveToSentItems: args.saveToSentItems,
  });

  return `Sendt til ${args.to.join(", ")}`;
}

export const mailTools: ConnectorTool[] = [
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
    auditAction: "email.send",
    description: "Sender en ny mail. Body kan være plain text eller HTML.",
    schema: sendMessageSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: sendMessage,
  }),
];
