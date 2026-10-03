import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { createGraphClient } from "./auth.js";
import { defineTool } from "./define.js";
import { nonEmpty } from "../../lib/format.js";

export const listContactsSchema = z.object({
  top: z.number().int().min(1).max(50).default(20).describe("Antal kontakter (max 50)"),
  search: z.string().min(1).max(200).optional().describe("Filtrer på navn, email eller firma"),
});

export const getContactSchema = z.object({
  id: z.string().min(1).describe("Kontakt-id fra list_contacts"),
});

// --- Kontakter ---

const CONTACT_SEARCH_LIMIT = 500;

function toContactSummary(c: any) {
  return {
    id: c.id,
    name: c.displayName,
    emails: nonEmpty(c.emailAddresses?.map((e: any) => e.address)),
    phones: nonEmpty([...(c.businessPhones ?? []), c.mobilePhone]),
    company: c.companyName || undefined,
    title: c.jobTitle || undefined,
  };
}

export async function listContacts(accessToken: string, { top, search }: z.output<typeof listContactsSchema>): Promise<string> {
  const request = createGraphClient(accessToken)
    .api("/me/contacts")
    .select("id,displayName,emailAddresses,businessPhones,mobilePhone,companyName,jobTitle")
    .orderby("displayName");

  if (!search) {
    const res = await request.top(top).get();
    return JSON.stringify((res.value ?? []).map(toContactSummary), null, 2);
  }

  // /me/contacts understøtter ikke contains() eller $search pålideligt, så der filtreres her – også på email og firma.
  const res = await request.top(CONTACT_SEARCH_LIMIT).get();
  const needle = search.toLowerCase();
  const matches = (res.value ?? [])
    .map(toContactSummary)
    .filter((c: ReturnType<typeof toContactSummary>) =>
      [c.name, c.company, ...(c.emails ?? [])].some((v) => v?.toLowerCase().includes(needle)),
    );
  const note = res["@odata.nextLink"] ? `Søgningen dækkede de første ${CONTACT_SEARCH_LIMIT} kontakter.` : undefined;
  return JSON.stringify({ note, contacts: matches.slice(0, top) }, null, 2);
}

function formatAddress(a: any): string | undefined {
  if (!a) return undefined;
  const line = [a.street, [a.postalCode, a.city].filter(Boolean).join(" "), a.state, a.countryOrRegion].filter(Boolean).join(", ");
  return line || undefined;
}

export async function getContact(accessToken: string, { id }: z.output<typeof getContactSchema>): Promise<string> {
  const c = await createGraphClient(accessToken).api(`/me/contacts/${encodeURIComponent(id)}`).get();
  return JSON.stringify(
    {
      id: c.id,
      name: c.displayName,
      givenName: c.givenName || undefined,
      surname: c.surname || undefined,
      nickname: c.nickName || undefined,
      title: c.jobTitle || undefined,
      department: c.department || undefined,
      company: c.companyName || undefined,
      office: c.officeLocation || undefined,
      manager: c.manager || undefined,
      emails: nonEmpty(c.emailAddresses?.map((e: any) => (e.name && e.name !== e.address ? `${e.name} <${e.address}>` : e.address))),
      businessPhones: nonEmpty(c.businessPhones),
      mobilePhone: c.mobilePhone || undefined,
      homePhones: nonEmpty(c.homePhones),
      businessAddress: formatAddress(c.businessAddress),
      homeAddress: formatAddress(c.homeAddress),
      website: c.businessHomePage || undefined,
      birthday: c.birthday?.slice(0, 10),
      categories: nonEmpty(c.categories),
      notes: c.personalNotes || undefined,
    },
    null,
    2,
  );
}

export const contactsTools: ConnectorTool[] = [
  defineTool({
    name: "list_contacts",
    description: "Viser brugerens Outlook-kontakter, evt. filtreret på navn, email eller firma",
    schema: listContactsSchema,
    annotations: { readOnlyHint: true },
    run: listContacts,
  }),
  defineTool({
    name: "get_contact",
    description: "Henter alle detaljer om en kontakt",
    schema: getContactSchema,
    annotations: { readOnlyHint: true },
    run: getContact,
  }),
];
