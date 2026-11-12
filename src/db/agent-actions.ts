import { supabase } from "./supabase.js";

// Handlinger, salgsagenten har forberedt (public.agent_actions). Agenten må selv oprette kunde, sag og tilbud og opdatere status,
// men alt, der sendes til en kunde, ligger her som udkast, indtil en bruger godkender det. status_update er kun en notifikation
// om noget, agenten har gjort selv (accept, afslag, tabt tilbud): den oprettes som godkendt af AUTO_APPROVER.
// Serveren bruger service-nøglen, så alle opslag og ændringer filtrerer på org_id.

export const AGENT_ACTION_TYPES = ["reply_draft", "quote_send", "followup", "reply_to_question", "status_update", "payment_reminder"] as const;
export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];
export const AGENT_ACTION_STATUSES = ["pending_approval", "approved", "rejected"] as const;
export type AgentActionStatus = (typeof AGENT_ACTION_STATUSES)[number];
export const AUTO_APPROVER = "salgsagent";

export interface AgentActionDraft {
  to: string;
  subject: string;
  body: string;
  // Kun quote_send: PDF'ens filnavn og tilbuddets beløb til forhåndsvisningen.
  attachment?: string;
  totalExclVat?: number;
  // Kun quote_send: hvor prisen kommer fra. calculated: prisregler og historik; ai_estimate: Claudes skøn, som brugeren skal
  // rette; user: rettet af brugeren i køen. Vises kun for brugeren, aldrig for kunden.
  priceSource?: "calculated" | "ai_estimate" | "user";
  // Kun reply_draft: hvad agenten mangler at vide.
  missing?: string[];
  // Kun reply_to_question: hvad kunden svarede på tilbuddet (Claudes læsning).
  responseType?: "question" | "negotiation" | "accepted" | "rejected" | "unclear";
  // Kun reply_to_question: kunden ser ud til at acceptere eller afvise, men agenten var ikke sikker nok til at registrere det selv.
  // Godkendes udkastet, sendes svaret, og afgørelsen registreres (tilbud og sag får ny status).
  decision?: "accepted" | "rejected";
  // Kun followup: opfølgningens nummer.
  followupNumber?: number;
  // Kun payment_reminder.
  invoice?: { number: string | null; amount: number | null; currency: string; dueDate: string; daysOverdue: number };
}

export interface AgentActionRelated {
  lead_id?: string;
  customer_id?: string;
  project_id?: string;
  quote_id?: string;
  // sync.invoices.id (payment_reminder).
  invoice_id?: string;
  // Svar i en tråd med en henvendelse (jobs/lead-thread.ts): agentens forrige, sendte mail i tråden. lead_id er altid den
  // oprindelige henvendelse, så alle handlinger i tråden hænger sammen.
  previous_action_id?: string;
}

export interface AgentAction {
  id: string;
  orgId: string;
  mailboxUser: string | null;
  inboxItemId: string | null;
  actionType: AgentActionType;
  status: AgentActionStatus;
  relatedIds: AgentActionRelated;
  draft: AgentActionDraft;
  error: string | null;
  rejectedReason: string | null;
  createdAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectedAt: string | null;
  rejectedBy: string | null;
}

export interface AgentActionInput {
  mailboxUser: string | null;
  inboxItemId: string | null;
  actionType: AgentActionType;
  relatedIds: AgentActionRelated;
  draft: AgentActionDraft;
}

// Et status_update kan ikke godkendes eller afvises; det står som udført af agenten selv.
const notification = (type: AgentActionType) =>
  type === "status_update" ? { status: "approved", approved_at: new Date().toISOString(), approved_by: AUTO_APPROVER } : { status: "pending_approval" };

const COLUMNS =
  "id, org_id, mailbox_user, inbox_item_id, action_type, status, related_ids, draft_content, error, rejected_reason, created_at, approved_at, approved_by, rejected_at, rejected_by";
const LIST_LIMIT = 100;

function toAction(row: any): AgentAction {
  return {
    id: row.id,
    orgId: row.org_id,
    mailboxUser: row.mailbox_user ?? null,
    inboxItemId: row.inbox_item_id ?? null,
    actionType: row.action_type,
    status: row.status,
    relatedIds: row.related_ids ?? {},
    draft: row.draft_content,
    error: row.error ?? null,
    rejectedReason: row.rejected_reason ?? null,
    createdAt: row.created_at,
    approvedAt: row.approved_at ?? null,
    approvedBy: row.approved_by ?? null,
    rejectedAt: row.rejected_at ?? null,
    rejectedBy: row.rejected_by ?? null,
  };
}

export async function createAgentAction(orgId: string, input: AgentActionInput): Promise<AgentAction> {
  const { data, error } = await supabase()
    .from("agent_actions")
    .insert({
      org_id: orgId,
      mailbox_user: input.mailboxUser,
      inbox_item_id: input.inboxItemId,
      action_type: input.actionType,
      ...notification(input.actionType),
      related_ids: input.relatedIds,
      draft_content: input.draft,
    })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke gemme agent-handling: ${error.message}`);
  return toAction(data);
}

// Nyeste først.
export async function listAgentActions(orgId: string, filter: { status?: AgentActionStatus } = {}): Promise<AgentAction[]> {
  let query = supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId);
  if (filter.status) query = query.eq("status", filter.status);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(LIST_LIMIT);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  return (data ?? []).map(toAction);
}

// Oprettet siden since, nyeste først; til aktivitetsloggen og til at undgå at forberede samme mail to gange.
export async function listAgentActionsSince(orgId: string, since: string, types?: readonly AgentActionType[]): Promise<AgentAction[]> {
  let query = supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).gte("created_at", since);
  if (types) query = query.in("action_type", [...types]);
  const { data, error } = await query.order("created_at", { ascending: false }).range(0, 999);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  return (data ?? []).map(toAction);
}

// Én side af aktivitetsloggen på Agenter-siden: typernes handlinger oprettet før before, nyeste først.
// Alle handlinger (uanset status), der hører til disse mails i indbakken; til at se, hvilke kundesvar agenten aldrig har behandlet.
export async function listAgentActionsForInboxItems(orgId: string, inboxItemIds: string[]): Promise<AgentAction[]> {
  if (!inboxItemIds.length) return [];
  const { data, error } = await supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).in("inbox_item_id", inboxItemIds);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  return (data ?? []).map(toAction);
}

export async function listAgentActionsPage(orgId: string, types: readonly AgentActionType[], options: { before?: string; limit: number }): Promise<AgentAction[]> {
  if (!types.length) return [];
  let query = supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).in("action_type", [...types]);
  if (options.before) query = query.lt("created_at", options.before);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(options.limit);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  return (data ?? []).map(toAction);
}

// Ventende handlinger pr. type (antal til godkendelse på Agenter-siden).
export async function countPendingByType(orgId: string): Promise<Map<AgentActionType, number>> {
  const { data, error } = await supabase().from("agent_actions").select("action_type").eq("org_id", orgId).eq("status", "pending_approval").range(0, 9999);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  const counts = new Map<AgentActionType, number>();
  for (const row of data ?? []) counts.set(row.action_type as AgentActionType, (counts.get(row.action_type as AgentActionType) ?? 0) + 1);
  return counts;
}

// Godkendt eller afvist siden since (til tallene i agentActionStats); statusopdateringer er godkendt af agenten selv og tælles ikke.
export async function listDecidedSince(orgId: string, since: string): Promise<AgentAction[]> {
  const decided = (column: "approved_at" | "rejected_at") =>
    supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).gte(column, since).range(0, 999);
  const [approved, rejected] = await Promise.all([decided("approved_at"), decided("rejected_at")]);
  for (const result of [approved, rejected]) if (result.error) throw new Error(`Kunne ikke hente agent-handlinger: ${result.error.message}`);
  return [...(approved.data ?? []), ...(rejected.data ?? [])].map(toAction).filter((a) => a.actionType !== "status_update");
}

// Brugerens rettelse af udkastet (tekst, og for tilbud prisen). Kun en ventende handling kan rettes; null ellers (eller hvis den
// ikke findes).
export async function updateAgentActionDraft(orgId: string, id: string, patch: Partial<AgentActionDraft>): Promise<AgentAction | null> {
  const current = await getAgentAction(orgId, id);
  if (!current || current.status !== "pending_approval" || current.actionType === "status_update") return null;
  const { data, error } = await supabase()
    .from("agent_actions")
    .update({ draft_content: { ...current.draft, ...patch } })
    .eq("org_id", orgId)
    .eq("id", id)
    .eq("status", "pending_approval")
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke gemme udkastet: ${error.message}`);
  return data?.[0] ? toAction(data[0]) : null;
}

export async function getAgentAction(orgId: string, id: string): Promise<AgentAction | null> {
  const { data, error } = await supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente agent-handling: ${error.message}`);
  return data ? toAction(data) : null;
}

// Skifter kun en ventende handling, så to samtidige godkendelser ikke sender mailen to gange: den ene får null.
async function decide(orgId: string, id: string, patch: Record<string, unknown>): Promise<AgentAction | null> {
  const { data, error } = await supabase()
    .from("agent_actions")
    .update(patch)
    .eq("org_id", orgId)
    .eq("id", id)
    .eq("status", "pending_approval")
    .select(COLUMNS);
  if (error) throw new Error(`Kunne ikke opdatere agent-handling: ${error.message}`);
  return data?.[0] ? toAction(data[0]) : null;
}

export function claimForApproval(orgId: string, id: string, by: string): Promise<AgentAction | null> {
  return decide(orgId, id, { status: "approved", approved_at: new Date().toISOString(), approved_by: by, error: null });
}

export function rejectAgentAction(orgId: string, id: string, by: string, reason: string | null): Promise<AgentAction | null> {
  return decide(orgId, id, { status: "rejected", rejected_at: new Date().toISOString(), rejected_by: by, rejected_reason: reason });
}

// Afsendelsen fejlede efter godkendelsen: handlingen venter igen, med fejlen, så brugeren kan prøve igen.
export async function releaseAfterFailure(orgId: string, id: string, message: string): Promise<void> {
  const { error } = await supabase()
    .from("agent_actions")
    .update({ status: "pending_approval", approved_at: null, approved_by: null, error: message })
    .eq("org_id", orgId)
    .eq("id", id);
  if (error) throw new Error(`Kunne ikke opdatere agent-handling: ${error.message}`);
}
