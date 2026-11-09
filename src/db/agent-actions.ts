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
  // Kun reply_draft: hvad agenten mangler at vide.
  missing?: string[];
  // Kun reply_to_question: kundens svar var et spørgsmål eller en forhandling.
  responseType?: "question" | "negotiation";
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

// Oprettet siden since, nyeste først; til agent-siden og til at undgå at forberede samme mail to gange.
export async function listAgentActionsSince(orgId: string, since: string, types?: readonly AgentActionType[]): Promise<AgentAction[]> {
  let query = supabase().from("agent_actions").select(COLUMNS).eq("org_id", orgId).gte("created_at", since);
  if (types) query = query.in("action_type", [...types]);
  const { data, error } = await query.order("created_at", { ascending: false }).range(0, 999);
  if (error) throw new Error(`Kunne ikke hente agent-handlinger: ${error.message}`);
  return (data ?? []).map(toAction);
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
