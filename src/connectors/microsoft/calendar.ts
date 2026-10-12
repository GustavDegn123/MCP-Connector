import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE, eventDateTime } from "../../lib/format.js";
import { createGraphClient } from "./auth.js";
import { defineTool } from "./define.js";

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

export const calendarTools: ConnectorTool[] = [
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
    auditAction: "calendar.create",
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
];
