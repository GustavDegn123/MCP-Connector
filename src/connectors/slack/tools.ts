import * as z from "zod/v4";
import { WebAPIPlatformError, type WebClient } from "@slack/web-api";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { withSlackClient } from "./auth.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";

export const listChannelsSchema = z.object({
  limit: z.number().int().min(1).max(100).default(20).describe("Antal kanaler (max 100)"),
});

export const readChannelMessagesSchema = z.object({
  channel: z.string().min(1).describe("Kanal-navn (fx general eller #general) eller kanal-ID (fx C0123ABCD)"),
  limit: z.number().int().min(1).max(100).default(20).describe("Antal beskeder (max 100)"),
});

export const searchSlackSchema = z.object({
  query: z.string().min(1).describe("Søgetekst. Understøtter Slack-modifiers, fx in:#kanal from:@navn"),
  count: z.number().int().min(1).max(50).default(10).describe("Antal resultater (max 50)"),
});

export const postSlackMessageSchema = z.object({
  channel: z.string().min(1).describe("Kanal-navn (fx general eller #general) eller kanal-ID"),
  text: z.string().min(1).max(40_000).describe("Beskedens tekst (Slack mrkdwn)"),
});

// --- Slack-kald: tager brugerens id; tokenet slås op i slack_tokens ---

const SLACK_ID = /^[CGD][A-Z0-9]{6,}$/;

function formatSlackTime(ts: string | undefined): string | undefined {
  if (!ts) return undefined;
  return new Intl.DateTimeFormat("da-DK", { dateStyle: "short", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE })
    .format(new Date(Number(ts) * 1000));
}

async function listConversations(client: WebClient, params: { limit: number; cursor?: string }) {
  try {
    return await client.conversations.list({ types: "public_channel,private_channel", exclude_archived: true, ...params });
  } catch (err) {
    // Private kanaler kræver groups:read, som ikke er blandt standard-scopes – så nøjes vi med de offentlige.
    if (err instanceof WebAPIPlatformError && err.data.error === "missing_scope") {
      return client.conversations.list({ types: "public_channel", exclude_archived: true, ...params });
    }
    throw err;
  }
}

async function resolveChannel(client: WebClient, channel: string): Promise<{ id: string; name: string }> {
  const name = channel.trim().replace(/^#/, "");
  if (SLACK_ID.test(name)) return { id: name, name };

  const wanted = name.toLowerCase();
  let cursor: string | undefined;
  // Store workspaces har tusindvis af kanaler; 10 sider à 200 dækker langt de fleste.
  for (let page = 0; page < 10; page++) {
    const res = await listConversations(client, { limit: 200, cursor });
    const match = res.channels?.find((c) => c.name?.toLowerCase() === wanted || c.name_normalized === wanted);
    if (match?.id) return { id: match.id, name: match.name ?? name };
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  throw new Error(`Fandt ingen Slack-kanal med navnet "${name}". Brug list_channels for at se kanalerne.`);
}

export async function listChannels(userId: string, { limit }: z.output<typeof listChannelsSchema>): Promise<string> {
  return withSlackClient(userId, async (client) => {
    const res = await listConversations(client, { limit });
    return JSON.stringify(
      (res.channels ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        private: c.is_private || undefined,
        purpose: c.purpose?.value || undefined,
        members: c.num_members,
      })),
      null,
      2,
    );
  });
}

export async function readChannelMessages(
  userId: string,
  { channel, limit }: z.output<typeof readChannelMessagesSchema>,
): Promise<string> {
  return withSlackClient(userId, async (client) => {
    const target = await resolveChannel(client, channel);
    const res = await client.conversations.history({ channel: target.id, limit });
    const messages = res.messages ?? [];

    // Navne slås op én gang pr. bruger i dette kald – også dem der @-nævnes i teksten.
    const userIds = new Set<string>();
    for (const m of messages) {
      if (m.user) userIds.add(m.user);
      for (const [, id] of (m.text ?? "").matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) userIds.add(id!);
    }
    const names = new Map<string, string>();
    await Promise.all(
      [...userIds].map(async (id) => {
        try {
          const info = await client.users.info({ user: id });
          const u = info.user;
          names.set(id, u?.profile?.display_name || u?.real_name || u?.name || id);
        } catch (err) {
          logWarning("Slack: brugernavn kunne ikke hentes; id'et vises i stedet", err);
          names.set(id, id);
        }
      }),
    );

    const readable = (text: string) =>
      text
        .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${names.get(id) ?? id}`)
        .replace(/<#[CG][A-Z0-9]+\|([^>]+)>/g, "#$1");

    return JSON.stringify(
      {
        channel: `#${target.name}`,
        // Slack returnerer nyeste først; kronologisk er lettere at læse som samtale.
        messages: messages.reverse().map((m) => ({
          from: m.user ? names.get(m.user) : (m.bot_profile?.name ?? m.username ?? "ukendt"),
          time: formatSlackTime(m.ts),
          text: readable(m.text ?? ""),
          replies: m.reply_count || undefined,
        })),
      },
      null,
      2,
    );
  });
}

export async function searchSlack(userId: string, { query, count }: z.output<typeof searchSlackSchema>): Promise<string> {
  return withSlackClient(userId, async (client) => {
    const res = await client.search.messages({ query, count });
    return JSON.stringify(
      {
        total: res.messages?.total,
        matches: (res.messages?.matches ?? []).map((m) => ({
          channel: m.channel?.name ? `#${m.channel.name}` : m.channel?.id,
          from: m.username ?? m.user,
          time: formatSlackTime(m.ts),
          text: m.text,
          permalink: m.permalink,
        })),
      },
      null,
      2,
    );
  });
}

export async function postSlackMessage(userId: string, { channel, text }: z.output<typeof postSlackMessageSchema>): Promise<string> {
  return withSlackClient(userId, async (client) => {
    const target = await resolveChannel(client, channel);
    const res = await client.chat.postMessage({ channel: target.id, text });
    const link = res.ts ? await warnOnFailure(client.chat.getPermalink({ channel: target.id, message_ts: res.ts }), "Slack: permalink til beskeden kunne ikke hentes", null) : null;
    return JSON.stringify({ status: `Besked sendt i #${target.name}`, permalink: link?.permalink }, null, 2);
  });
}

// Slack er en personlig connector: kræver at brugerens organisation har slået den til.
function defineSlackTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "slack");
      if (blocked) throw new Error(blocked);
      return tool.run(ctx.userId, args);
    },
  };
}

export const slackTools: ConnectorTool[] = [
  defineSlackTool({
    name: "list_channels",
    description: "Viser Slack-kanaler brugeren har adgang til",
    schema: listChannelsSchema,
    annotations: { readOnlyHint: true },
    run: listChannels,
  }),
  defineSlackTool({
    name: "read_slack_messages",
    description: "Læser de seneste beskeder i en Slack-kanal",
    schema: readChannelMessagesSchema,
    annotations: { readOnlyHint: true },
    run: readChannelMessages,
  }),
  defineSlackTool({
    name: "search_slack",
    description: "Fritekst-søgning i Slack-beskeder",
    schema: searchSlackSchema,
    annotations: { readOnlyHint: true },
    run: searchSlack,
  }),
  defineSlackTool({
    name: "post_slack_message",
    auditAction: "message.post",
    description: "Sender en besked i en Slack-kanal som brugeren selv",
    schema: postSlackMessageSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: postSlackMessage,
  }),
];
