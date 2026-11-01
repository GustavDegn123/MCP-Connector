import * as z from "zod/v4";
import { google } from "googleapis";
import type { ConnectorTool } from "../../tools/types.js";
import type { GoogleAuth } from "./auth.js";
import { defineGoogleTool } from "./define.js";
import { nonEmpty } from "../../lib/format.js";
import { warnOnFailure } from "../../lib/log.js";

export const listGoogleContactsSchema = z.object({
  query: z.string().min(1).max(200).optional().describe("Søg på navn, email eller telefon"),
  maxResults: z.number().int().min(1).max(100).default(20).describe("Antal kontakter (max 100; max 30 ved søgning)"),
});

// --- Google Contacts ---

const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations";

function toGoogleContact(p: any) {
  const org = p.organizations?.[0];
  return {
    name: p.names?.[0]?.displayName,
    emails: nonEmpty(p.emailAddresses?.map((e: any) => e.value)),
    phones: nonEmpty(p.phoneNumbers?.map((n: any) => n.value)),
    company: org?.name || undefined,
    title: org?.title || undefined,
  };
}

export async function listGoogleContacts(auth: GoogleAuth, { query, maxResults }: z.output<typeof listGoogleContactsSchema>): Promise<string> {
  const people = google.people({ version: "v1", auth });
  let persons: any[];
  if (query) {
    // Google anbefaler et tomt "opvarmnings"-kald, så søgecachen er opdateret.
    await warnOnFailure(people.people.searchContacts({ query: "", readMask: PERSON_FIELDS }), "Google Contacts: opvarmning af søgeindekset fejlede", undefined);
    const { data } = await people.people.searchContacts({ query, readMask: PERSON_FIELDS, pageSize: Math.min(maxResults, 30) });
    persons = (data.results ?? []).map((r) => r.person);
  } else {
    const { data } = await people.people.connections.list({
      resourceName: "people/me",
      personFields: PERSON_FIELDS,
      pageSize: maxResults,
      sortOrder: "FIRST_NAME_ASCENDING",
    });
    persons = data.connections ?? [];
  }
  return persons.length ? JSON.stringify(persons.map(toGoogleContact), null, 2) : query ? `Ingen kontakter matcher "${query}".` : "Ingen kontakter.";
}

export const googleContactsTools: ConnectorTool[] = [
  defineGoogleTool({
    name: "list_google_contacts",
    description: "Viser Google-kontakter",
    schema: listGoogleContactsSchema,
    annotations: { readOnlyHint: true },
    run: listGoogleContacts,
  }),
];
