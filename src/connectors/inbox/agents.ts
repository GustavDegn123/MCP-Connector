import { type AgentAction, type AgentActionType, listAgentActionsSince } from "../../db/agent-actions.js";
import { listOrgAuditEntries, type AuditRow } from "../../db/audit.js";
import { getUnprocessedItems, listInboxClassificationsSince } from "../../db/inbox.js";
import { listPricingRules } from "../../db/pricing-rules.js";
import { COMPLETED_STATUS, getProjects } from "../../db/projects.js";
import { getSentQuotes } from "../../db/quote-followups.js";
import { constructionDb, listOutlookMailboxes } from "../../db/supabase.js";
import { listSyncJobs, type SyncJob, today } from "../../db/sync.js";
import { enabledPersonalConnectors, type User } from "../../db/users.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";

// Agent-siden (GET /api/agents): salgsagenten (det autonome job i jobs/inbox-scan.ts, logget i sync.sync_jobs med entity
// "inbox-scan") med status, seneste kørsel og pipeline-tal, estimeringsagenten (et tool i chatten), og en samlet aktivitetslog:
// kørsler, agentens forberedte mails og statusopdateringer (agent_actions) og godkendte handlinger (audit_log).
// Alt filtreres på organisationens org_id.

export const AGENT_KEYS = ["sales", "estimate"] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

// Hvad en linje i aktivitetsloggen handler om; frontenden filtrerer på det.
export type ActivityKind = "scan" | "quote" | "followup" | "reply" | "status" | "reminder" | "estimate";

// Audit-handlingerne pr. agent (tools/audit.ts og godkendelser i inbox/agent-actions.ts) med dansk navn og slags.
const AUDIT_ACTIONS: Record<string, { agent: AgentKey; kind: ActivityKind; title: string }> = {
  "lead.create_quote": { agent: "sales", kind: "quote", title: "Oprettede projekt og tilbud fra en henvendelse" },
  "quote.create": { agent: "sales", kind: "quote", title: "Oprettede et tilbud" },
  "quote.send_email": { agent: "sales", kind: "quote", title: "Sendte tilbud til kunden" },
  "quote.followup": { agent: "sales", kind: "followup", title: "Sendte opfølgning på et tilbud" },
  "quote.lost": { agent: "sales", kind: "status", title: "Markerede et tilbud som tabt" },
  "agent.reply_sent": { agent: "sales", kind: "reply", title: "Sendte svar til en kunde efter godkendelse" },
  "agent.payment_reminder_sent": { agent: "sales", kind: "reminder", title: "Sendte betalingspåmindelse efter godkendelse" },
  "agent.action_rejected": { agent: "sales", kind: "status", title: "En forberedt mail blev afvist" },
  "project.estimate": { agent: "estimate", kind: "estimate", title: "Beregnede et prisestimat" },
};

const ACTION_KINDS: Record<AgentActionType, ActivityKind> = {
  reply_draft: "reply",
  quote_send: "quote",
  followup: "followup",
  reply_to_question: "reply",
  status_update: "status",
  payment_reminder: "reminder",
};

const LOOKBACK_DAYS = 90;
const MAX_AUDIT_ENTRIES = 100;
const MAX_SCANS = 20;
const MAX_ACTIVITY = 80;
const DAY_MS = 86_400_000;

export interface AgentRun {
  at: string;
  summary: string;
  ok: boolean;
}

export interface PipelineStats {
  // Henvendelser, der ikke er håndteret endnu (inkl. dem, hvor agenten venter på kundens svar).
  leadsInProgress: number;
  // Sendte tilbud uden svar.
  quotesAwaitingReply: number;
  followupsSentToday: number;
}

export interface AgentStatus {
  key: AgentKey;
  active: boolean;
  // Hvorfor agenten er inaktiv, og hvad der skal til; null, når den er aktiv.
  reason: string | null;
  lastRun: AgentRun | null;
  // Kun salgsagenten.
  stats?: PipelineStats;
}

export interface ActivityEntry {
  id: string;
  at: string;
  agent: AgentKey;
  kind: ActivityKind;
  title: string;
  detail: string | null;
  ok: boolean;
  project: { id: string; title: string } | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// "Scannede 3 mails, fandt 1 lead, forberedte 1 tilbud og 1 opfølgning" ud fra jobbet og det, der blev gemt i dets tidsvindue.
function runSummary(job: SyncJob, items: { classification: string; createdAt: string }[], actions: AgentAction[]): string {
  if (job.status === "running") return "Kører…";
  const start = job.startedAt ?? job.createdAt;
  const end = job.completedAt ?? new Date().toISOString();
  const within = (at: string) => at >= start && at <= end;
  const leads = items.filter((i) => i.classification === "lead" && within(i.createdAt)).length;
  const made = actions.filter((a) => within(a.createdAt));
  const count = (...types: AgentActionType[]) => made.filter((a) => types.includes(a.actionType)).length;
  const prepared = [
    [count("quote_send"), "tilbud", "tilbud"],
    [count("reply_draft", "reply_to_question"), "svar", "svar"],
    [count("followup"), "opfølgning", "opfølgninger"],
    [count("payment_reminder"), "betalingspåmindelse", "betalingspåmindelser"],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, one, many]) => plural(n as number, one as string, many as string));
  const statuses = count("status_update");

  const parts: string[] = [];
  if (job.recordsSynced) parts.push(`Scannede ${plural(job.recordsSynced, "mail", "mails")}`, `fandt ${plural(leads, "lead", "leads")}`);
  if (prepared.length) parts.push(`forberedte ${prepared.length > 1 ? `${prepared.slice(0, -1).join(", ")} og ${prepared.at(-1)}` : prepared[0]}`);
  if (statuses) parts.push(`${plural(statuses, "statusopdatering", "statusopdateringer")}`);
  if (job.status === "failed") return parts.length ? `${parts.join(", ")}, men nogle mails fejlede` : "Kørslen fejlede";
  if (!parts.length) return "Ingen nye mails";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function scanEntries(jobs: SyncJob[], items: { classification: string; createdAt: string }[], actions: AgentAction[]): ActivityEntry[] {
  return jobs.map((job) => ({
    id: `scan-${job.id}`,
    at: job.completedAt ?? job.startedAt ?? job.createdAt,
    agent: "sales",
    kind: "scan",
    title: "Kørte salgs-pipelinen",
    detail: runSummary(job, items, actions),
    ok: job.status !== "failed",
    project: null,
  }));
}

const ACTION_STATE = { pending_approval: "Venter på godkendelse", approved: "Godkendt og sendt", rejected: "Afvist" } as const;

function actionTitle(action: AgentAction): string {
  const to = action.draft.to;
  switch (action.actionType) {
    case "quote_send":
      return `Oprettede tilbud til ${to}`;
    case "reply_draft":
      return `Skrev svar til ${to}, der beder om flere oplysninger`;
    case "reply_to_question":
      return action.draft.responseType === "negotiation" ? `Skrev svar på ${to}s ønske om at forhandle` : `Skrev svar på et spørgsmål fra ${to}`;
    case "followup":
      return `Skrev opfølgning ${action.draft.followupNumber ?? ""} til ${to}`.replace("  ", " ");
    case "payment_reminder":
      return `Skrev betalingspåmindelse til ${to}${action.draft.invoice?.number ? ` (faktura ${action.draft.invoice.number})` : ""}`;
    case "status_update":
      return action.draft.subject;
  }
}

function actionEntry(action: AgentAction, project: { id: string; title: string } | null): ActivityEntry {
  return {
    id: `action-${action.id}`,
    at: action.createdAt,
    agent: "sales",
    kind: ACTION_KINDS[action.actionType],
    title: actionTitle(action),
    detail: action.actionType === "status_update" ? action.draft.body : ACTION_STATE[action.status],
    ok: true,
    project,
  };
}

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

// Projekt eller tilbud, handlingen gjaldt: fra toolets output (create_quote_from_lead) eller input (quote_id, project_id).
function auditReferences(row: AuditRow): { projectId?: string; quoteId?: string } {
  const input = row.input ?? {};
  const output = (row.output ?? {}) as Record<string, unknown>;
  return {
    projectId: str(output.projectId) ?? str(input.project_id) ?? str(input.projectId),
    quoteId: str(output.quoteId) ?? str(input.quote_id) ?? str(input.quoteId),
  };
}

// Kort forklaring fra toolets svar, hvis det har en.
function auditDetail(row: AuditRow): string | null {
  const output = (row.output ?? {}) as Record<string, unknown>;
  const text = str(output.message) ?? str(output.text)?.split("\n")[0];
  return text ? (text.length > 160 ? `${text.slice(0, 160)}…` : text) : null;
}

// Projektet (id og titel) for hver reference: tilbud slås op til deres projekt, og alt filtreres på organisationen.
async function projectsFor(orgId: string, refs: { projectId?: string; quoteId?: string }[]): Promise<({ id: string; title: string } | null)[]> {
  const quoteIds = [...new Set(refs.flatMap((r) => (r.quoteId && !r.projectId ? [r.quoteId] : [])))];
  const quoteProjects = new Map<string, string>();
  if (quoteIds.length) {
    const { data, error } = await constructionDb().from("quotes").select("id, project_id").eq("org_id", orgId).in("id", quoteIds);
    if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
    for (const q of data ?? []) quoteProjects.set(q.id as string, q.project_id as string);
  }
  const projectIds = refs.map((r) => r.projectId ?? (r.quoteId ? quoteProjects.get(r.quoteId) : undefined));
  const wanted = new Set(projectIds.filter((id): id is string => Boolean(id)));
  const titles = new Map((wanted.size ? await getProjects(orgId) : []).filter((p) => wanted.has(p.id)).map((p) => [p.id, p.title]));
  return projectIds.map((id) => (id && titles.has(id) ? { id, title: titles.get(id)! } : null));
}

const danishDate = (iso: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date(iso));

async function followupsSentToday(orgId: string): Promise<number> {
  const { data, error } = await constructionDb()
    .from("quote_followups")
    .select("sent_at")
    .eq("org_id", orgId)
    .gte("sent_at", new Date(Date.now() - 2 * DAY_MS).toISOString());
  if (error) throw new Error(`Kunne ikke hente opfølgninger: ${error.message}`);
  const now = today();
  return (data ?? []).filter((row) => row.sent_at && danishDate(row.sent_at as string) === now).length;
}

async function pipelineStats(orgId: string): Promise<PipelineStats> {
  const [leads, sent, followups] = await Promise.all([getUnprocessedItems(orgId, "lead"), getSentQuotes(orgId), followupsSentToday(orgId)]);
  return { leadsInProgress: leads.length, quotesAwaitingReply: sent.length, followupsSentToday: followups };
}

async function agentStatuses(user: User, orgId: string, lastRuns: Map<AgentKey, AgentRun>): Promise<AgentStatus[]> {
  const outlookEnabled = enabledPersonalConnectors(user).includes("outlook");
  const [mailboxes, rules, completed, stats] = await Promise.all([
    outlookEnabled ? listOutlookMailboxes().then((all) => all.filter((m) => m.orgId === orgId).length) : Promise.resolve(0),
    listPricingRules(orgId),
    getProjects(orgId, { status: COMPLETED_STATUS }).then((p) => p.length),
    pipelineStats(orgId),
  ]);
  const salesActive = mailboxes > 0;
  const estimateActive = rules.length > 0 || completed > 0;
  return [
    {
      key: "sales",
      active: salesActive,
      reason: salesActive ? null : outlookEnabled ? "Ingen i organisationen har forbundet en Outlook-indbakke." : "Din organisation har ikke slået Outlook til.",
      lastRun: lastRuns.get("sales") ?? null,
      stats,
    },
    {
      key: "estimate",
      active: estimateActive,
      reason: estimateActive ? null : "Tilføj prisregler eller importér afsluttede projekter, så der er noget at regne ud fra.",
      lastRun: lastRuns.get("estimate") ?? null,
    },
  ];
}

export async function getAgentsPage(user: User, orgId: string): Promise<{ agents: AgentStatus[]; activity: ActivityEntry[] }> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS);
  const [audit, scans, actions] = await Promise.all([
    listOrgAuditEntries(orgId, Object.keys(AUDIT_ACTIONS), since, MAX_AUDIT_ENTRIES),
    listSyncJobs(orgId, "outlook", "inbox-scan", MAX_SCANS),
    listAgentActionsSince(orgId, since.toISOString()),
  ]);
  const oldestScan = scans.at(-1);
  const [items, projects] = await Promise.all([
    oldestScan ? listInboxClassificationsSince(orgId, oldestScan.startedAt ?? oldestScan.createdAt) : Promise.resolve([]),
    projectsFor(orgId, [
      ...audit.map(auditReferences),
      ...actions.map((a) => ({ projectId: a.relatedIds.project_id, quoteId: a.relatedIds.quote_id })),
    ]),
  ]);

  const auditEntries: ActivityEntry[] = audit.map((row, i) => {
    const def = AUDIT_ACTIONS[row.action]!;
    return { id: row.id, at: row.created_at, agent: def.agent, kind: def.kind, title: def.title, detail: auditDetail(row), ok: true, project: projects[i] ?? null };
  });
  const actionEntries = actions.map((action, i) => actionEntry(action, projects[audit.length + i] ?? null));
  const runs = scanEntries(scans, items, actions);
  const activity = [...runs, ...actionEntries, ...auditEntries].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_ACTIVITY);

  // Seneste kørsel: salgsagentens seneste job (også tomme, så man kan se, at den kører), estimeringens seneste estimat.
  const lastRuns = new Map<AgentKey, AgentRun>();
  const lastScan = runs[0];
  if (lastScan) lastRuns.set("sales", { at: lastScan.at, summary: lastScan.detail ?? lastScan.title, ok: lastScan.ok });
  const lastEstimate = auditEntries.find((e) => e.agent === "estimate");
  if (lastEstimate) lastRuns.set("estimate", { at: lastEstimate.at, summary: lastEstimate.title, ok: true });
  return { agents: await agentStatuses(user, orgId, lastRuns), activity };
}

// Tekst til "Kør nu"-svaret for salgsagenten: hvad hvert trin nåede.
export function manualScanSummary(result: {
  scanned: number;
  leads: number;
  failed: number;
  quotes_drafted?: number;
  replies_drafted?: number;
  answers_drafted?: number;
  quotes_accepted?: number;
  quotes_rejected?: number;
  followups_drafted?: number;
  quotes_lost?: number;
  reminders_drafted?: number;
}): string {
  const parts: string[] = [];
  if (result.scanned || result.failed) parts.push(`Scannede ${plural(result.scanned, "mail", "mails")}`, `fandt ${plural(result.leads, "lead", "leads")}`);
  const replies = (result.replies_drafted ?? 0) + (result.answers_drafted ?? 0);
  if (result.quotes_drafted) parts.push(`forberedte ${plural(result.quotes_drafted, "tilbud", "tilbud")}`);
  if (replies) parts.push(`skrev ${plural(replies, "svar", "svar")}`);
  if (result.quotes_accepted) parts.push(`${plural(result.quotes_accepted, "tilbud", "tilbud")} accepteret`);
  if (result.quotes_rejected) parts.push(`${plural(result.quotes_rejected, "tilbud", "tilbud")} afvist`);
  if (result.followups_drafted) parts.push(`skrev ${plural(result.followups_drafted, "opfølgning", "opfølgninger")}`);
  if (result.quotes_lost) parts.push(`${plural(result.quotes_lost, "tilbud", "tilbud")} markeret som tabt`);
  if (result.reminders_drafted) parts.push(`skrev ${plural(result.reminders_drafted, "betalingspåmindelse", "betalingspåmindelser")}`);
  if (result.failed) parts.push(`${plural(result.failed, "mail", "mails")} fejlede`);
  if (!parts.length) return "Ingen nye mails og intet at følge op på";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
