#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getGraphClient } from "./auth.js";
const server = new Server({ name: "outlook-mcp", version: "0.1.0" }, { capabilities: { tools: {} } });
const ListMessagesInput = z.object({
    top: z.number().int().min(1).max(50).default(10)
        .describe("Antal beskeder der returneres (max 50)"),
    folder: z.string().default("Inbox")
        .describe("Mappe-navn, fx Inbox, SentItems, Drafts"),
});
const GetMessageInput = z.object({
    id: z.string().min(1).describe("Message id fra list_messages"),
    format: z.enum(["text", "html"]).default("text")
        .describe("Body-format: text (renset) eller html (rå)"),
});
const SearchMessagesInput = z.object({
    query: z.string().min(1).describe("Fritekst-søgning (emne, afsender, body)"),
    top: z.number().int().min(1).max(50).default(10)
        .describe("Antal resultater (max 50)"),
});
const SendMessageInput = z.object({
    to: z.array(z.string().email()).min(1).describe("Modtager-emails"),
    subject: z.string().describe("Emne"),
    body: z.string().describe("Mailens indhold"),
    cc: z.array(z.string().email()).optional().describe("CC-modtagere"),
    bcc: z.array(z.string().email()).optional().describe("BCC-modtagere"),
    bodyType: z.enum(["text", "html"]).default("text")
        .describe("Format på body"),
    saveToSentItems: z.boolean().default(true)
        .describe("Gem i Sent Items"),
});
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: "list_messages",
            description: "Henter de seneste beskeder fra en Outlook-mappe",
            inputSchema: {
                type: "object",
                properties: {
                    top: { type: "number", description: "Antal beskeder (1-50, default 10)" },
                    folder: { type: "string", description: "Mappe-navn (default Inbox)" },
                },
            },
        },
        {
            name: "get_message",
            description: "Henter en enkelt besked med fuld body ud fra dens id",
            inputSchema: {
                type: "object",
                properties: {
                    id: { type: "string", description: "Message id fra list_messages" },
                    format: {
                        type: "string",
                        enum: ["text", "html"],
                        description: "Body-format (default text)",
                    },
                },
                required: ["id"],
            },
        },
        {
            name: "search_messages",
            description: "Fritekst-søgning på tværs af alle mails (emne, afsender, body). Understøtter KQL, fx from:navn eller subject:emne",
            inputSchema: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Søgeord" },
                    top: { type: "number", description: "Antal resultater (1-50, default 10)" },
                },
                required: ["query"],
            },
        },
        {
            name: "send_message",
            description: "Sender en ny mail. Body kan være plain text eller HTML.",
            inputSchema: {
                type: "object",
                properties: {
                    to: { type: "array", items: { type: "string" }, description: "Modtager-emails" },
                    subject: { type: "string" },
                    body: { type: "string", description: "Mailens indhold" },
                    cc: { type: "array", items: { type: "string" } },
                    bcc: { type: "array", items: { type: "string" } },
                    bodyType: { type: "string", enum: ["text", "html"], description: "Default text" },
                    saveToSentItems: { type: "boolean", description: "Default true" },
                },
                required: ["to", "subject", "body"],
            },
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const graph = getGraphClient();
    if (req.params.name === "list_messages") {
        const { top, folder } = ListMessagesInput.parse(req.params.arguments ?? {});
        const res = await graph
            .api(`/me/mailFolders/${folder}/messages`)
            .top(top)
            .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
            .orderby("receivedDateTime desc")
            .get();
        const messages = (res.value ?? []).map((m) => ({
            id: m.id,
            subject: m.subject,
            from: m.from?.emailAddress?.address,
            received: m.receivedDateTime,
            preview: m.bodyPreview,
            read: m.isRead,
        }));
        return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }
    if (req.params.name === "get_message") {
        const { id, format } = GetMessageInput.parse(req.params.arguments ?? {});
        const m = await graph
            .api(`/me/messages/${id}`)
            .header("Prefer", `outlook.body-content-type="${format}"`)
            .select("id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,hasAttachments")
            .get();
        const message = {
            id: m.id,
            subject: m.subject,
            from: m.from?.emailAddress?.address,
            to: (m.toRecipients ?? []).map((r) => r.emailAddress?.address),
            cc: (m.ccRecipients ?? []).map((r) => r.emailAddress?.address),
            received: m.receivedDateTime,
            read: m.isRead,
            hasAttachments: m.hasAttachments,
            bodyType: m.body?.contentType,
            body: m.body?.content,
        };
        return { content: [{ type: "text", text: JSON.stringify(message, null, 2) }] };
    }
    if (req.params.name === "search_messages") {
        const { query, top } = SearchMessagesInput.parse(req.params.arguments ?? {});
        const res = await graph
            .api("/me/messages")
            .search(`"${query.replace(/"/g, '\\"')}"`)
            .top(top)
            .select("id,subject,from,receivedDateTime,bodyPreview,isRead")
            .get();
        const messages = (res.value ?? []).map((m) => ({
            id: m.id,
            subject: m.subject,
            from: m.from?.emailAddress?.address,
            received: m.receivedDateTime,
            preview: m.bodyPreview,
            read: m.isRead,
        }));
        return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }
    if (req.params.name === "send_message") {
        const args = SendMessageInput.parse(req.params.arguments ?? {});
        const toAddr = (a) => ({ emailAddress: { address: a } });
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
            content: [{ type: "text", text: `Sendt til ${args.to.join(", ")}` }],
        };
    }
    throw new Error(`Ukendt tool: ${req.params.name}`);
});
const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write("outlook-mcp kører på stdio\n");
