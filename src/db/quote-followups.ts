import { constructionDb } from "./supabase.js";

// Opfølgning på sendte tilbud: antal og tidspunkt for opfølgninger og årsagen, hvis tilbuddet er tabt (kolonner på construction.quotes),
// plus en log over hver opfølgning (construction.quote_followups). Kolonnerne læses kun her, så tilbudsopslagene i quotes.ts
// ikke afhænger af migration 021. Serveren bruger service-nøglen, så alle opslag filtrerer på org_id.

export const MAX_FOLLOWUPS = 3;

export interface QuoteFollowupState {
  id: string;
  projectId: string;
  status: string;
  sentAt: string | null;
  followupCount: number;
  lastFollowupAt: string | null;
  lostReason: string | null;
}

const COLUMNS = "id, project_id, status, sent_at, followup_count, last_followup_at, lost_reason";

function toState(row: any): QuoteFollowupState {
  return {
    id: row.id,
    projectId: row.project_id,
    status: row.status ?? "udkast",
    sentAt: row.sent_at,
    followupCount: row.followup_count ?? 0,
    lastFollowupAt: row.last_followup_at,
    lostReason: row.lost_reason,
  };
}

// Organisationens sendte tilbud (status "sendt"), senest sendte først.
export async function getSentQuotes(orgId: string): Promise<QuoteFollowupState[]> {
  const { data, error } = await constructionDb()
    .from("quotes")
    .select(COLUMNS)
    .eq("org_id", orgId)
    .eq("status", "sendt")
    .order("sent_at", { ascending: false, nullsFirst: false });
  if (error) throw new Error(`Kunne ikke hente sendte tilbud: ${error.message}`);
  return (data ?? []).map(toState);
}

export interface FollowupLogEntry {
  quoteId: string;
  followupNumber: number;
  sentAt: string;
}

// Loggen over sendte opfølgninger for de givne tilbud, ældste først.
export async function getFollowupLog(orgId: string, quoteIds: string[]): Promise<FollowupLogEntry[]> {
  if (!quoteIds.length) return [];
  const { data, error } = await constructionDb()
    .from("quote_followups")
    .select("quote_id, followup_number, sent_at")
    .eq("org_id", orgId)
    .in("quote_id", quoteIds)
    .order("sent_at", { ascending: true });
  if (error) throw new Error(`Kunne ikke hente opfølgninger: ${error.message}`);
  return (data ?? []).map((row: any) => ({ quoteId: row.quote_id, followupNumber: row.followup_number, sentAt: row.sent_at }));
}

// null, hvis tilbuddet ikke findes i organisationen.
export async function getFollowupState(orgId: string, quoteId: string): Promise<QuoteFollowupState | null> {
  const { data, error } = await constructionDb().from("quotes").select(COLUMNS).eq("org_id", orgId).eq("id", quoteId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
  return data ? toState(data) : null;
}

// Tæller opfølgningen op og logger den. Opdateringen kræver, at tælleren stadig står på det forrige nummer,
// så to samtidige opfølgninger ikke får samme nummer.
export async function recordFollowup(orgId: string, quoteId: string, followupNumber: number, messagePreview: string): Promise<QuoteFollowupState> {
  const now = new Date().toISOString();
  const { data, error } = await constructionDb()
    .from("quotes")
    .update({ followup_count: followupNumber, last_followup_at: now })
    .eq("org_id", orgId)
    .eq("id", quoteId)
    .eq("followup_count", followupNumber - 1)
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke registrere opfølgningen: ${error.message}`);
  if (!data?.length) throw new Error("Tilbuddets opfølgninger er ændret imens; opfølgningen er sendt, men ikke registreret.");

  const { error: logError } = await constructionDb().from("quote_followups").insert({
    org_id: orgId,
    quote_id: quoteId,
    followup_number: followupNumber,
    sent_at: now,
    method: "email",
    message_preview: messagePreview.slice(0, 500),
  });
  if (logError) throw new Error(`Kunne ikke logge opfølgningen: ${logError.message}`);
  return toState(data[0]);
}

// Tilbuddet er tabt: status "afvist" med årsagen (eller uden). null, hvis tilbuddet ikke findes i organisationen.
export async function markQuoteLost(orgId: string, quoteId: string, reason: string | null): Promise<QuoteFollowupState | null> {
  const { data, error } = await constructionDb()
    .from("quotes")
    .update({ status: "afvist", lost_reason: reason })
    .eq("org_id", orgId)
    .eq("id", quoteId)
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke markere tilbuddet som tabt: ${error.message}`);
  return data?.[0] ? toState(data[0]) : null;
}
