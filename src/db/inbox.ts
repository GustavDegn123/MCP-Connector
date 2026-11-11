import * as z from "zod/v4";
import { supabase } from "./supabase.js";

// Indbakke-agentens klassificerede mails (public.inbox_items). Serveren bruger service-nøglen, så alle opslag og ændringer
// filtrerer på org_id. outlook_message_id er unik: samme mail gemmes kun én gang, også hvis den scannes igen.

export const INBOX_CLASSIFICATIONS = ["lead", "quote_response", "invoice", "other"] as const;
export type InboxClassification = (typeof INBOX_CLASSIFICATIONS)[number];

// parsed_data for et lead (jobs/inbox-scan.ts). Et felt, Claude har udfyldt forkert, bliver null i stedet for at kassere hele resultatet,
// så schemaet kan også læse parsed_data, der mangler felter.
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().catch(null);

export const leadSchema = z.object({
  customer_name: nullable(z.string()),
  contact_person: nullable(z.string()),
  contact_email: nullable(z.string()),
  contact_phone: nullable(z.string()),
  address: nullable(z.string()),
  project_type: nullable(z.string()),
  description: nullable(z.string()),
  area_m2: nullable(z.number()),
  urgency: nullable(z.enum(["urgent", "normal", "flexible"])),
  special_requirements: z.array(z.string()).catch([]),
  confidence: z.number().min(0).max(1).catch(0),
});

export type ParsedLead = z.output<typeof leadSchema>;

export interface InboxItemData {
  outlookMessageId: string;
  classification: InboxClassification;
  fromEmail?: string | null;
  fromName?: string | null;
  subject?: string | null;
  bodyPreview?: string | null;
  parsedData?: unknown;
  receivedAt?: string | null;
  // Kundesvar på et tilbud kobles til tilbuddet med det samme (jobs/inbox-scan.ts).
  quoteId?: string | null;
}

export interface InboxItem extends Required<Omit<InboxItemData, "quoteId">> {
  id: string;
  orgId: string;
  processed: boolean;
  projectId: string | null;
  quoteId: string | null;
  createdAt: string;
}

const COLUMNS =
  "id, org_id, outlook_message_id, classification, from_email, from_name, subject, body_preview, parsed_data, received_at, processed, project_id, quote_id, created_at";
// Listerne er til visning i chat og web; ældre mails ses i Outlook.
const LIST_LIMIT = 200;

function toItem(row: any): InboxItem {
  return {
    id: row.id,
    orgId: row.org_id,
    outlookMessageId: row.outlook_message_id,
    classification: row.classification,
    fromEmail: row.from_email,
    fromName: row.from_name,
    subject: row.subject,
    bodyPreview: row.body_preview,
    parsedData: row.parsed_data,
    receivedAt: row.received_at,
    processed: row.processed === true,
    projectId: row.project_id,
    quoteId: row.quote_id,
    createdAt: row.created_at,
  };
}

// Gemmer mailen; null, hvis den allerede findes (samme outlook_message_id), så en ny scanning ikke laver dubletter.
export async function insertInboxItem(orgId: string, item: InboxItemData): Promise<InboxItem | null> {
  const { data, error } = await supabase()
    .from("inbox_items")
    .upsert(
      {
        org_id: orgId,
        outlook_message_id: item.outlookMessageId,
        classification: item.classification,
        from_email: item.fromEmail ?? null,
        from_name: item.fromName ?? null,
        subject: item.subject ?? null,
        body_preview: item.bodyPreview ?? null,
        parsed_data: item.parsedData ?? null,
        received_at: item.receivedAt ?? null,
        quote_id: item.quoteId ?? null,
        processed: false,
      },
      { onConflict: "outlook_message_id", ignoreDuplicates: true },
    )
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke gemme indbakke-element: ${error.message}`);
  return data?.[0] ? toItem(data[0]) : null;
}

// De af id'erne, der allerede er gemt (i alle organisationer, fordi outlook_message_id er unik på tværs).
// Hvornår og som hvad organisationens mails er gemt siden et tidspunkt; agent-siden tæller dem pr. scanning.
export async function listInboxClassificationsSince(orgId: string, since: string): Promise<{ classification: string; createdAt: string }[]> {
  const { data, error } = await supabase()
    .from("inbox_items")
    .select("classification, created_at")
    .eq("org_id", orgId)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .range(0, 999);
  if (error) throw new Error(`Kunne ikke hente indbakke-elementer: ${error.message}`);
  return (data ?? []).map((row: any) => ({ classification: row.classification, createdAt: row.created_at }));
}

export async function getKnownMessageIds(outlookMessageIds: string[]): Promise<Set<string>> {
  if (!outlookMessageIds.length) return new Set();
  const { data, error } = await supabase().from("inbox_items").select("outlook_message_id").in("outlook_message_id", outlookMessageIds);
  if (error) throw new Error(`Kunne ikke hente indbakke-elementer: ${error.message}`);
  return new Set((data ?? []).map((row) => row.outlook_message_id as string));
}

// Nyeste først. Uden filtre: alle typer, både behandlede og ubehandlede.
export async function listInboxItems(orgId: string, filter: { classification?: InboxClassification; processed?: boolean } = {}): Promise<InboxItem[]> {
  let query = supabase().from("inbox_items").select(COLUMNS).eq("org_id", orgId);
  if (filter.classification) query = query.eq("classification", filter.classification);
  if (filter.processed !== undefined) query = query.eq("processed", filter.processed);
  const { data, error } = await query.order("received_at", { ascending: false, nullsFirst: false }).limit(LIST_LIMIT);
  if (error) throw new Error(`Kunne ikke hente indbakke-elementer: ${error.message}`);
  return (data ?? []).map(toItem);
}

export function getUnprocessedItems(orgId: string, classification?: InboxClassification): Promise<InboxItem[]> {
  return listInboxItems(orgId, { classification, processed: false });
}

// Afsender og emne for flere mails på én gang (aktivitetsloggen på Agenter-siden).
export async function getInboxSenders(orgId: string, ids: string[]): Promise<Map<string, { fromName: string | null; fromEmail: string | null; subject: string | null }>> {
  if (!ids.length) return new Map();
  const { data, error } = await supabase().from("inbox_items").select("id, from_name, from_email, subject").eq("org_id", orgId).in("id", ids);
  if (error) throw new Error(`Kunne ikke hente mails: ${error.message}`);
  return new Map((data ?? []).map((row) => [row.id as string, { fromName: row.from_name ?? null, fromEmail: row.from_email ?? null, subject: row.subject ?? null }]));
}

// null, hvis elementet ikke findes i organisationen.
export async function getInboxItem(orgId: string, id: string): Promise<InboxItem | null> {
  const { data, error } = await supabase().from("inbox_items").select(COLUMNS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente indbakke-element: ${error.message}`);
  return data ? toItem(data) : null;
}

// Henvendelsen (lead), et tilbud blev oprettet fra (create_quote_from_lead); null for tilbud, der ikke kommer fra indbakken.
// Kundesvar er også koblet til tilbuddet, men er ikke henvendelsen.
export async function getInboxItemByQuote(orgId: string, quoteId: string): Promise<InboxItem | null> {
  const { data, error } = await supabase()
    .from("inbox_items")
    .select(COLUMNS)
    .eq("org_id", orgId)
    .eq("quote_id", quoteId)
    .eq("classification", "lead")
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente indbakke-element: ${error.message}`);
  return data ? toItem(data) : null;
}

// Markerer elementet som håndteret (eller igen som ventende) uden at ændre koblingerne; fx et lead, der ikke skal være en sag,
// eller et kundesvar med et spørgsmål, brugeren har besvaret. null, hvis elementet ikke findes i organisationen.
export async function setInboxItemProcessed(orgId: string, id: string, processed: boolean): Promise<InboxItem | null> {
  const { data, error } = await supabase().from("inbox_items").update({ processed }).eq("org_id", orgId).eq("id", id).select(COLUMNS);
  if (error) throw new Error(`Kunne ikke opdatere indbakke-element: ${error.message}`);
  return data?.[0] ? toItem(data[0]) : null;
}

// Mails om en sag: henvendelsen, sagen blev oprettet fra (project_id), og kundesvar på sagens tilbud (quote_id). Nyeste først.
export async function listInboxItemsForProject(orgId: string, projectId: string, quoteIds: string[]): Promise<InboxItem[]> {
  const queries = [supabase().from("inbox_items").select(COLUMNS).eq("org_id", orgId).eq("project_id", projectId).limit(LIST_LIMIT)];
  if (quoteIds.length) queries.push(supabase().from("inbox_items").select(COLUMNS).eq("org_id", orgId).in("quote_id", quoteIds).limit(LIST_LIMIT));
  const results = await Promise.all(queries);
  const items = new Map<string, InboxItem>();
  for (const { data, error } of results) {
    if (error) throw new Error(`Kunne ikke hente sagens mails: ${error.message}`);
    for (const row of data ?? []) items.set(row.id, toItem(row));
  }
  const time = (i: InboxItem) => i.receivedAt ?? i.createdAt;
  return [...items.values()].sort((a, b) => time(b).localeCompare(time(a)));
}

// Markerer elementet som behandlet og kobler det evt. til den sag og det tilbud, det blev til. null, hvis det ikke findes i organisationen.
// Ny klassificering og nye detaljer for en ubehandlet mail (fx et kundesvar, der viste sig at høre til en tråd med en henvendelse);
// en kobling til et tilbud fjernes.
export async function reclassifyInboxItem(orgId: string, id: string, classification: InboxClassification, parsedData: unknown): Promise<InboxItem | null> {
  const { data, error } = await supabase()
    .from("inbox_items")
    .update({ classification, parsed_data: parsedData, quote_id: null })
    .eq("org_id", orgId)
    .eq("id", id)
    .eq("processed", false)
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke opdatere indbakke-element: ${error.message}`);
  return data?.[0] ? toItem(data[0]) : null;
}

export async function markProcessed(orgId: string, id: string, projectId?: string, quoteId?: string): Promise<InboxItem | null> {
  const patch: Record<string, unknown> = { processed: true };
  if (projectId) patch.project_id = projectId;
  if (quoteId) patch.quote_id = quoteId;
  const { data, error } = await supabase().from("inbox_items").update(patch).eq("org_id", orgId).eq("id", id).select(COLUMNS);
  if (error) throw new Error(`Kunne ikke markere indbakke-element som behandlet: ${error.message}`);
  return data?.[0] ? toItem(data[0]) : null;
}
