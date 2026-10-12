import * as z from "zod/v4";
import { google } from "googleapis";
import type { ConnectorTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE, eventDateTime, formatGraphTime, htmlToText, nonEmpty } from "../../lib/format.js";
import type { GoogleAuth } from "./auth.js";
import { defineGoogleTool } from "./define.js";

export const listGoogleEventsSchema = z.object({
  days: z.number().int().min(1).max(30).default(7).describe("Hvor mange dage frem der hentes (max 30)"),
  maxResults: z.number().int().min(1).max(50).default(10).describe("Antal begivenheder (max 50)"),
});

export const getGoogleEventSchema = z.object({
  eventId: z.string().min(1).max(1024).describe("Begivenheds-id fra list_google_events eller search_google_events"),
});

export const createGoogleEventSchema = z.object({
  summary: z.string().min(1).max(1024).describe("Titel"),
  start: eventDateTime.describe(`Starttid som ISO 8601, fx 2026-10-01T10:00:00 (uden offset tolkes den i ${DEFAULT_TIME_ZONE})`),
  end: eventDateTime.describe("Sluttid som ISO 8601, fx 2026-10-01T11:00:00"),
  description: z.string().max(8000).optional().describe("Beskrivelse"),
  location: z.string().max(1024).optional().describe("Lokation"),
  attendees: z.array(z.email()).optional().describe("Deltagere (emails); de får en invitation"),
});

export const searchGoogleEventsSchema = z.object({
  query: z.string().min(1).max(500).describe("Tekst der skal indgå i titel, beskrivelse, lokation eller deltagere"),
  days: z.number().int().min(1).max(90).default(30).describe("Søg så mange dage bagud og frem (max 90)"),
});

// --- Google Calendar ---

type GoogleEventTime = { dateTime?: string | null; date?: string | null } | undefined | null;
const googleEventTime = (t: GoogleEventTime) => t?.dateTime ?? t?.date ?? undefined;

export function preview(text: string | null | undefined, max = 300): string | undefined {
  if (!text) return undefined;
  const clean = /<[a-z][\s\S]*>/i.test(text) ? htmlToText(text) : text.trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean || undefined;
}

function toGoogleEventSummary(e: any) {
  return {
    id: e.id,
    summary: e.summary,
    start: googleEventTime(e.start),
    end: googleEventTime(e.end),
    allDay: e.start?.date ? true : undefined,
    location: e.location || undefined,
    description: preview(e.description),
    attendees: nonEmpty(e.attendees?.map((a: any) => a.email)),
  };
}

async function googleEventList(auth: GoogleAuth, params: { timeMin: Date; timeMax: Date; maxResults: number; q?: string }) {
  const { data } = await google.calendar({ version: "v3", auth }).events.list({
    calendarId: "primary",
    timeMin: params.timeMin.toISOString(),
    timeMax: params.timeMax.toISOString(),
    maxResults: params.maxResults,
    q: params.q,
    singleEvents: true,
    orderBy: "startTime",
    timeZone: DEFAULT_TIME_ZONE,
  });
  return data.items ?? [];
}

export async function listGoogleEvents(auth: GoogleAuth, { days, maxResults }: z.output<typeof listGoogleEventsSchema>): Promise<string> {
  const now = new Date();
  const items = await googleEventList(auth, { timeMin: now, timeMax: new Date(now.getTime() + days * 86_400_000), maxResults });
  return items.length ? JSON.stringify(items.map(toGoogleEventSummary), null, 2) : `Ingen begivenheder de næste ${days} dage.`;
}

export async function searchGoogleEvents(auth: GoogleAuth, { query, days }: z.output<typeof searchGoogleEventsSchema>): Promise<string> {
  const now = Date.now();
  const items = await searchGoogleEventsBetween(auth, query, new Date(now - days * 86_400_000), new Date(now + days * 86_400_000));
  return items.length ? JSON.stringify(items, null, 2) : `Ingen begivenheder matcher "${query}" (±${days} dage).`;
}

// Søgning i et vilkårligt tidsrum (search_everywhere bruger længere perioder end search_google_events' 90 dage).
export async function searchGoogleEventsBetween(auth: GoogleAuth, query: string, timeMin: Date, timeMax: Date, maxResults = 50) {
  return (await googleEventList(auth, { timeMin, timeMax, maxResults, q: query })).map(toGoogleEventSummary);
}

export async function getGoogleEvent(auth: GoogleAuth, { eventId }: z.output<typeof getGoogleEventSchema>): Promise<string> {
  const { data: e } = await google.calendar({ version: "v3", auth }).events.get({
    calendarId: "primary",
    eventId,
    timeZone: DEFAULT_TIME_ZONE,
  });
  return JSON.stringify(
    {
      ...toGoogleEventSummary(e),
      description: e.description ? preview(e.description, 20_000) : undefined,
      status: e.status,
      organizer: e.organizer?.displayName ?? e.organizer?.email,
      attendees: e.attendees?.map((a) => ({ name: a.displayName || undefined, email: a.email, response: a.responseStatus, optional: a.optional || undefined })),
      meetingUrl: e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ?? undefined,
      recurrence: e.recurrence ?? undefined,
      created: formatGraphTime(e.created ?? undefined),
      updated: formatGraphTime(e.updated ?? undefined),
      link: e.htmlLink,
    },
    null,
    2,
  );
}

// Med offset er tiden entydig; uden tolkes den i standard-tidszonen (som create_event for Outlook).
function toGoogleDateTime(value: string) {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? { dateTime: value } : { dateTime: value, timeZone: DEFAULT_TIME_ZONE };
}

export async function createGoogleEvent(auth: GoogleAuth, args: z.output<typeof createGoogleEventSchema>): Promise<string> {
  const start = toGoogleDateTime(args.start);
  const end = toGoogleDateTime(args.end);
  if (!!start.timeZone === !!end.timeZone && new Date(args.end) <= new Date(args.start)) {
    throw new Error("Sluttidspunktet skal ligge efter starttidspunktet");
  }

  const { data: e } = await google.calendar({ version: "v3", auth }).events.insert({
    calendarId: "primary",
    // Deltagere får en invitation, ligesom ved Outlook.
    sendUpdates: args.attendees?.length ? "all" : "none",
    requestBody: {
      summary: args.summary,
      start,
      end,
      description: args.description,
      location: args.location,
      attendees: args.attendees?.map((email) => ({ email })),
    },
  });
  return JSON.stringify({ status: "Begivenheden er oprettet", ...toGoogleEventSummary(e), link: e.htmlLink }, null, 2);
}

export const googleCalendarTools: ConnectorTool[] = [
  defineGoogleTool({
    name: "list_google_events",
    description: "Henter kommende Google Calendar begivenheder",
    schema: listGoogleEventsSchema,
    annotations: { readOnlyHint: true },
    run: listGoogleEvents,
  }),
  defineGoogleTool({
    name: "get_google_event",
    description: "Henter detaljer om en Google Calendar begivenhed",
    schema: getGoogleEventSchema,
    annotations: { readOnlyHint: true },
    run: getGoogleEvent,
  }),
  defineGoogleTool({
    name: "create_google_event",
    auditAction: "calendar.create",
    description: "Opretter en Google Calendar begivenhed",
    schema: createGoogleEventSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: createGoogleEvent,
  }),
  defineGoogleTool({
    name: "search_google_events",
    description: "Søger i Google Calendar",
    schema: searchGoogleEventsSchema,
    annotations: { readOnlyHint: true },
    run: searchGoogleEvents,
  }),
];
