import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { createGraphClient, refreshTokenIfNeeded } from "./graph.js";
import { DEFAULT_USER_ID } from "./supabase.js";

// userId (Microsoft-email) sættes af verify.ts. Fallback til DEFAULT_USER_ID kun når
// requesten slet ikke er autentificeret (fx direkte test) – aldrig ved et token uden bruger.
function userIdFrom(ctx: { http?: { authInfo?: AuthInfo } }): string {
  const authInfo = ctx.http?.authInfo;
  if (!authInfo) return DEFAULT_USER_ID;

  const userId = authInfo.extra?.userId;
  if (typeof userId !== "string" || !userId) throw new Error("Access token er ikke knyttet til en bruger");
  return userId;
}

async function graphClient(ctx: { http?: { authInfo?: AuthInfo } }) {
  const accessToken = await refreshTokenIfNeeded(userIdFrom(ctx));
  return createGraphClient(accessToken);
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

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

export function registerTools(server: McpServer): void {
  server.registerTool(
    "list_messages",
    {
      description: "Henter de seneste beskeder fra en Outlook-mappe",
      inputSchema: z.object({
        top: z.number().int().min(1).max(50).default(10)
          .describe("Antal beskeder der returneres (max 50)"),
        folder: z.string().default("Inbox")
          .describe("Mappe-navn, fx Inbox, SentItems, Drafts"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ top, folder }, ctx) => {
      const graph = await graphClient(ctx);
      const res = await graph
        .api(`/me/mailFolders/${folder}/messages`)
        .top(top)
        .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
        .orderby("receivedDateTime desc")
        .get();

      return json((res.value ?? []).map(toSummary));
    },
  );

  server.registerTool(
    "get_message",
    {
      description: "Henter en enkelt besked med fuld body ud fra dens id",
      inputSchema: z.object({
        id: z.string().min(1).describe("Message id fra list_messages"),
        format: z.enum(["text", "html"]).default("text")
          .describe("Body-format: text (renset) eller html (rå)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, format }, ctx) => {
      const graph = await graphClient(ctx);
      const m = await graph
        .api(`/me/messages/${id}`)
        .header("Prefer", `outlook.body-content-type="${format}"`)
        .select("id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,hasAttachments")
        .get();

      return json({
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
      });
    },
  );

  server.registerTool(
    "search_messages",
    {
      description: "Fritekst-søgning på tværs af alle mails (emne, afsender, body). Understøtter KQL, fx from:navn eller subject:emne",
      inputSchema: z.object({
        query: z.string().min(1).describe("Fritekst-søgning (emne, afsender, body)"),
        top: z.number().int().min(1).max(50).default(10)
          .describe("Antal resultater (max 50)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, top }, ctx) => {
      const graph = await graphClient(ctx);
      const res = await graph
        .api("/me/messages")
        .search(`"${query.replace(/"/g, '\\"')}"`)
        .top(top)
        .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
        .get();

      return json((res.value ?? []).map(toSummary));
    },
  );

  server.registerTool(
    "send_message",
    {
      description: "Sender en ny mail. Body kan være plain text eller HTML.",
      inputSchema: z.object({
        to: z.array(z.email()).min(1).describe("Modtager-emails"),
        subject: z.string().describe("Emne"),
        body: z.string().describe("Mailens indhold"),
        cc: z.array(z.email()).optional().describe("CC-modtagere"),
        bcc: z.array(z.email()).optional().describe("BCC-modtagere"),
        bodyType: z.enum(["text", "html"]).default("text")
          .describe("Format på body"),
        saveToSentItems: z.boolean().default(true)
          .describe("Gem i Sent Items"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const graph = await graphClient(ctx);
      const toAddr = (a: string) => ({ emailAddress: { address: a } });

      await graph.api("/me/sendMail").post({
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

      return {
        content: [{ type: "text" as const, text: `Sendt til ${args.to.join(", ")}` }],
      };
    },
  );
}
