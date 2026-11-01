import * as z from "zod/v4";
import { google } from "googleapis";
import type { ConnectorTool } from "../../tools/types.js";
import type { GoogleAuth } from "./auth.js";
import { defineGoogleTool } from "./define.js";
import { formatGraphTime, htmlToText, nonEmpty } from "../../lib/format.js";

export const listGmailSchema = z.object({
  maxResults: z.number().int().min(1).max(50).default(10).describe("Antal mails (max 50)"),
  label: z.string().min(1).max(200).default("INBOX").describe("Label, fx INBOX, SENT, STARRED, IMPORTANT eller et eget label-navn"),
  query: z.string().max(500).optional().describe("Gmail-søgning, fx is:unread eller from:navn@firma.dk"),
});

export const getGmailSchema = z.object({
  id: z.string().min(1).max(200).describe("Besked-id fra list_gmail eller search_gmail"),
  format: z.enum(["text", "html"]).default("text").describe("Body-format: text (renset) eller html (rå)"),
});

export const searchGmailSchema = z.object({
  query: z.string().min(1).max(500).describe("Gmail-søgesyntaks, fx from:, to:, subject:, has:attachment, after:2026/09/01"),
  maxResults: z.number().int().min(1).max(50).default(10).describe("Antal resultater (max 50)"),
});

export const sendGmailSchema = z.object({
  to: z.array(z.email()).min(1).describe("Modtager-emails"),
  subject: z.string().max(998).describe("Emne"),
  body: z.string().max(200_000).describe("Mailens indhold (ren tekst)"),
  cc: z.array(z.email()).optional().describe("CC-modtagere"),
  bcc: z.array(z.email()).optional().describe("BCC-modtagere"),
});

// --- Gmail ---

const MAX_GMAIL_BODY_CHARS = 50_000;
const GMAIL_SYSTEM_LABELS = new Set([
  "INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "STARRED", "IMPORTANT", "UNREAD", "CHAT",
  "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS",
]);

type GmailHeader = { name?: string | null; value?: string | null };
const mailHeader = (headers: GmailHeader[] | undefined | null, name: string) =>
  headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? undefined;

const gmailTime = (internalDate: string | null | undefined) =>
  internalDate ? formatGraphTime(new Date(Number(internalDate)).toISOString()) : undefined;

async function gmailSummaries(auth: GoogleAuth, ids: string[]): Promise<string> {
  const gmail = google.gmail({ version: "v1", auth });
  // Egne labels har id'er som Label_123; navnene slås op én gang.
  const [labels, messages] = await Promise.all([
    gmail.users.labels.list({ userId: "me" }).then((r) => r.data.labels ?? [], () => []),
    Promise.all(
      ids.map((id) =>
        gmail.users.messages
          .get({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] })
          .then((r) => r.data),
      ),
    ),
  ]);
  const labelNames = new Map(labels.map((l) => [l.id, l.name]));
  return JSON.stringify(
    messages.map((m) => ({
      id: m.id,
      from: mailHeader(m.payload?.headers, "From"),
      subject: mailHeader(m.payload?.headers, "Subject"),
      date: gmailTime(m.internalDate),
      snippet: m.snippet ? htmlToText(m.snippet) : undefined,
      unread: m.labelIds?.includes("UNREAD") || undefined,
      labels: nonEmpty(
        (m.labelIds ?? []).filter((id) => id !== "UNREAD" && !id.startsWith("CATEGORY_")).map((id) => labelNames.get(id) ?? id),
      ),
    })),
    null,
    2,
  );
}

async function listGmailIds(auth: GoogleAuth, params: { maxResults: number; labelIds?: string[]; q?: string }): Promise<string[]> {
  const { data } = await google.gmail({ version: "v1", auth }).users.messages.list({ userId: "me", ...params });
  return (data.messages ?? []).map((m) => m.id).filter((id): id is string => !!id);
}

export async function listGmail(auth: GoogleAuth, { maxResults, label, query }: z.output<typeof listGmailSchema>): Promise<string> {
  // System-labels angives som labelIds; egne labels kun via navn i søgningen.
  const system = GMAIL_SYSTEM_LABELS.has(label.toUpperCase());
  const q = [system ? "" : `label:"${label.replace(/"/g, "")}"`, query ?? ""].filter(Boolean).join(" ") || undefined;
  const ids = await listGmailIds(auth, { maxResults, labelIds: system ? [label.toUpperCase()] : undefined, q });
  return ids.length ? gmailSummaries(auth, ids) : "Ingen mails fundet.";
}

export async function searchGmail(auth: GoogleAuth, { query, maxResults }: z.output<typeof searchGmailSchema>): Promise<string> {
  const ids = await listGmailIds(auth, { maxResults, q: query });
  return ids.length ? gmailSummaries(auth, ids) : `Ingen mails matcher "${query}".`;
}

type GmailPart = {
  mimeType?: string | null;
  filename?: string | null;
  headers?: GmailHeader[] | null;
  body?: { data?: string | null; attachmentId?: string | null } | null;
  parts?: GmailPart[] | null;
};

// Gmail afkoder transfer-encoding, men teksten står stadig i afsenderens tegnsæt.
function gmailPartText(part: GmailPart): string {
  const bytes = Buffer.from(part.body?.data ?? "", "base64url");
  const charset = /charset="?([^";\s]+)/i.exec(mailHeader(part.headers, "Content-Type") ?? "")?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    // Ukendt tegnsæt i mailen (TextDecoder kender det ikke): UTF-8 er det bedste bud, ikke en fejl.
    return bytes.toString("utf8");
  }
}

function collectGmailParts(part: GmailPart, out = { plain: [] as string[], html: [] as string[], attachments: [] as string[] }) {
  if (part.filename && part.body?.attachmentId) out.attachments.push(part.filename);
  else if (part.mimeType === "text/plain" && part.body?.data) out.plain.push(gmailPartText(part));
  else if (part.mimeType === "text/html" && part.body?.data) out.html.push(gmailPartText(part));
  for (const child of part.parts ?? []) collectGmailParts(child, out);
  return out;
}

export async function getGmail(auth: GoogleAuth, { id, format }: z.output<typeof getGmailSchema>): Promise<string> {
  const { data: m } = await google.gmail({ version: "v1", auth }).users.messages.get({ userId: "me", id, format: "full" });
  const headers = m.payload?.headers;
  const parts = collectGmailParts(m.payload ?? {});
  const html = parts.html.join("\n");
  const plain = parts.plain.join("\n");
  let body = format === "html" ? html || plain : plain || (html ? htmlToText(html) : "");
  if (body.length > MAX_GMAIL_BODY_CHARS) body = `${body.slice(0, MAX_GMAIL_BODY_CHARS)}\n\n[Afkortet]`;

  return JSON.stringify(
    {
      id: m.id,
      from: mailHeader(headers, "From"),
      to: mailHeader(headers, "To"),
      cc: mailHeader(headers, "Cc"),
      subject: mailHeader(headers, "Subject"),
      date: gmailTime(m.internalDate),
      unread: m.labelIds?.includes("UNREAD") || undefined,
      attachments: nonEmpty(parts.attachments),
      bodyType: format === "html" && html ? "html" : "text",
      body,
    },
    null,
    2,
  );
}

// RFC 2047: ikke-ASCII i headers (fx æøå i emnet) skal kodes.
const encodeMailHeader = (value: string) =>
  /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;

export async function sendGmail(auth: GoogleAuth, args: z.output<typeof sendGmailSchema>): Promise<string> {
  // Linjeskift i emnet ville kunne indsætte ekstra headers.
  const subject = args.subject.replace(/[\r\n]+/g, " ");
  const body = Buffer.from(args.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const message = [
    `To: ${args.to.join(", ")}`,
    ...(args.cc?.length ? [`Cc: ${args.cc.join(", ")}`] : []),
    // Gmail fjerner Bcc-headeren fra den udsendte mail, men bruger den til at levere.
    ...(args.bcc?.length ? [`Bcc: ${args.bcc.join(", ")}`] : []),
    `Subject: ${encodeMailHeader(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");

  const { data } = await google.gmail({ version: "v1", auth }).users.messages.send({
    userId: "me",
    requestBody: { raw: Buffer.from(message, "utf8").toString("base64url") },
  });
  return JSON.stringify({ status: `Sendt til ${args.to.join(", ")}`, id: data.id }, null, 2);
}

export const gmailTools: ConnectorTool[] = [
  defineGoogleTool({
    name: "list_gmail",
    description: "Henter de seneste mails fra Gmail",
    schema: listGmailSchema,
    annotations: { readOnlyHint: true },
    run: listGmail,
  }),
  defineGoogleTool({
    name: "get_gmail",
    description: "Henter en enkelt Gmail-besked med fuld body",
    schema: getGmailSchema,
    annotations: { readOnlyHint: true },
    run: getGmail,
  }),
  defineGoogleTool({
    name: "search_gmail",
    description: "Søger i Gmail",
    schema: searchGmailSchema,
    annotations: { readOnlyHint: true },
    run: searchGmail,
  }),
  defineGoogleTool({
    name: "send_gmail",
    auditAction: "email.send",
    description: "Sender en mail via Gmail",
    schema: sendGmailSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: sendGmail,
  }),
];
