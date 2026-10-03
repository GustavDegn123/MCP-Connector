import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { WORK_ACCOUNTS, createGraphClient } from "./auth.js";
import { defineTool, workAccountRequired } from "./define.js";
import { formatGraphTime, htmlToText, nonEmpty } from "../../lib/format.js";

export const listTeamsSchema = z.object({});

export const listTeamChannelsSchema = z.object({
  teamId: z.string().min(1).describe("Team-id fra list_teams"),
});

export const readTeamsMessagesSchema = z.object({
  teamId: z.string().min(1).describe("Team-id fra list_teams"),
  channelId: z.string().min(1).describe("Kanal-id fra list_team_channels"),
  top: z.number().int().min(1).max(50).default(20).describe("Antal beskeder (max 50)"),
});

export const listChatsSchema = z.object({
  top: z.number().int().min(1).max(50).default(20).describe("Antal chats (max 50)"),
});

// --- Teams ---

const TEAMS_UNAVAILABLE = workAccountRequired("Teams");

export async function listTeams(accessToken: string): Promise<string> {
  if (!WORK_ACCOUNTS) return TEAMS_UNAVAILABLE;
  const res = await createGraphClient(accessToken).api("/me/joinedTeams").select("id,displayName,description").get();
  return JSON.stringify(
    (res.value ?? []).map((t: any) => ({ id: t.id, name: t.displayName, description: t.description || undefined })),
    null,
    2,
  );
}

export async function listTeamChannels(accessToken: string, { teamId }: z.output<typeof listTeamChannelsSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return TEAMS_UNAVAILABLE;
  const res = await createGraphClient(accessToken)
    .api(`/teams/${encodeURIComponent(teamId)}/channels`)
    .select("id,displayName,description")
    .get();
  return JSON.stringify(
    (res.value ?? []).map((c: any) => ({ id: c.id, name: c.displayName, description: c.description || undefined })),
    null,
    2,
  );
}

export async function readTeamsMessages(
  accessToken: string,
  { teamId, channelId, top }: z.output<typeof readTeamsMessagesSchema>,
): Promise<string> {
  if (!WORK_ACCOUNTS) return TEAMS_UNAVAILABLE;
  const res = await createGraphClient(accessToken)
    .api(`/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages`)
    .top(top)
    .get();

  // Graph returnerer nyeste først og blander systembeskeder (fx "X tilføjede Y") ind.
  const messages = (res.value ?? []).filter((m: any) => m.messageType === "message" && !m.deletedDateTime).reverse();
  return JSON.stringify(
    messages.map((m: any) => ({
      from: m.from?.user?.displayName ?? m.from?.application?.displayName ?? "ukendt",
      time: formatGraphTime(m.createdDateTime),
      subject: m.subject || undefined,
      text: m.body?.contentType === "html" ? htmlToText(m.body.content ?? "") : (m.body?.content ?? ""),
    })),
    null,
    2,
  );
}

export async function listChats(accessToken: string, { top }: z.output<typeof listChatsSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return TEAMS_UNAVAILABLE;
  // Members med, da 1:1-chats ikke har et emne – ellers kan de ikke skelnes.
  const res = await createGraphClient(accessToken)
    .api("/me/chats")
    .top(top)
    .select("id,topic,chatType,lastUpdatedDateTime")
    .expand("members")
    .get();
  const chats = [...(res.value ?? [])].sort((a: any, b: any) => (b.lastUpdatedDateTime ?? "").localeCompare(a.lastUpdatedDateTime ?? ""));
  return JSON.stringify(
    chats.map((c: any) => ({
      type: c.chatType,
      topic: c.topic || undefined,
      members: nonEmpty(c.members?.map((m: any) => m.displayName)),
      lastUpdated: formatGraphTime(c.lastUpdatedDateTime),
    })),
    null,
    2,
  );
}

export const teamsTools: ConnectorTool[] = [
  defineTool({
    name: "list_teams",
    description: "Viser de Teams brugeren er medlem af",
    schema: listTeamsSchema,
    annotations: { readOnlyHint: true },
    run: listTeams,
  }),
  defineTool({
    name: "list_team_channels",
    description: "Viser kanaler i et Team",
    schema: listTeamChannelsSchema,
    annotations: { readOnlyHint: true },
    run: listTeamChannels,
  }),
  defineTool({
    name: "read_teams_messages",
    description: "Læser de seneste beskeder i en Teams-kanal",
    schema: readTeamsMessagesSchema,
    annotations: { readOnlyHint: true },
    run: readTeamsMessages,
  }),
  defineTool({
    name: "list_chats",
    description: "Viser brugerens Teams 1:1- og gruppechats",
    schema: listChatsSchema,
    annotations: { readOnlyHint: true },
    run: listChats,
  }),
];
