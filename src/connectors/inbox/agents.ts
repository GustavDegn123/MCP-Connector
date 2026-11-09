import { listOrgAuditEntries, type AuditRow } from "../../db/audit.js";
import { listInboxClassificationsSince } from "../../db/inbox.js";
import { listPricingRules } from "../../db/pricing-rules.js";
import { COMPLETED_STATUS, getProjects } from "../../db/projects.js";
import { constructionDb, listOutlookMailboxes } from "../../db/supabase.js";
import { listSyncJobs, type SyncJob } from "../../db/sync.js";
import { enabledPersonalConnectors, getConnectorStatus, type User } from "../../db/users.js";

// Agent-siden (GET /api/agents): organisationens fire agenter med status og seneste kørsel, og en samlet aktivitetslog.
// Indbakke-agenten er et baggrundsjob (sync.sync_jobs, entity "inbox-scan"); tilbud, opfølgning og estimering er tools,
// der køres fra chatten med brugerens bekræftelse og logges i audit_log. Alt filtreres på organisationens org_id.

export const AGENT_KEYS = ["inbox", "quote", "followup", "estimate"] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

// Audit-handlingerne, der hører til hver agent (tools/audit.ts og godkendelser af agentens handlinger, inbox/agent-actions.ts),
// og deres danske navn i loggen.
const AGENT_ACTIONS: Record<AgentKey, Record<string, string>> = {
  inbox: { "agent.reply_sent": "Sendte svar til en kunde efter godkendelse", "agent.action_rejected": "En forberedt mail blev afvist" },
  quote: { "lead.create_quote": "Oprettede projekt og tilbud fra en henvendelse", "quote.create": "Oprettede et tilbud", "quote.send_email": "Sendte tilbud til kunden" },
  followup: { "quote.followup": "Sendte opfølgning på et tilbud", "quote.lost": "Markerede et tilbud som tabt" },
  estimate: { "project.estimate": "Beregnede et prisestimat" },
};
const ACTION_AGENT = new Map(Object.entries(AGENT_ACTIONS).flatMap(([agent, actions]) => Object.keys(actions).map((a) => [a, agent as AgentKey])));

const LOOKBACK_DAYS = 90;
const MAX_AUDIT_ENTRIES = 100;
const MAX_SCANS = 20;
const MAX_ACTIVITY = 60;

export interface AgentRun {
  at: string;
  summary: string;
  ok: boolean;
}

export interface AgentStatus {
  key: AgentKey;
  active: boolean;
  // Hvorfor agenten er inaktiv, og hvad der skal til; null, når den er aktiv.
  reason: string | null;
  lastRun: AgentRun | null;
}

export interface ActivityEntry {
  id: string;
  at: string;
  agent: AgentKey;
  title: string;
  detail: string | null;
  ok: boolean;
  project: { id: string; title: string } | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// "Scannede 10 mails, fandt 2 leads" ud fra jobbet og de leads, der blev gemt i dets tidsvindue.
function scanSummary(job: SyncJob, leads: number): string {
  if (job.status === "running") return "Scanner indbakken…";
  if (job.status === "failed") return job.recordsSynced ? `Scannede ${plural(job.recordsSynced, "mail", "mails")}, men nogle mails fejlede` : "Scanningen fejlede";
  if (!job.recordsSynced) return "Ingen nye mails";
  return `Scannede ${plural(job.recordsSynced, "mail", "mails")}, fandt ${plural(leads, "lead", "leads")}`;
}

function scanEntries(jobs: SyncJob[], items: { classification: string; createdAt: string }[]): ActivityEntry[] {
  return jobs.map((job) => {
    const start = job.startedAt ?? job.createdAt;
    const end = job.completedAt ?? new Date().toISOString();
    const leads = items.filter((i) => i.classification === "lead" && i.createdAt >= start && i.createdAt <= end).length;
    return {
      id: `scan-${job.id}`,
      at: job.completedAt ?? start,
      agent: "inbox",
      title: "Scannede indbakken",
      detail: scanSummary(job, leads),
      ok: job.status !== "failed",
      project: null,
    };
  });
}

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

// Projekt eller tilbud, handlingen gjaldt: fra toolets output (create_quote_from_lead) eller input (quote_id, project_id).
function references(row: AuditRow): { projectId?: string; quoteId?: string } {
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

// Projektets titel for hver handling: tilbud slås op til deres projekt, og alt filtreres på organisationen.
async function projectsFor(orgId: string, rows: AuditRow[]): Promise<Map<string, { id: string; title: string }>> {
  const refs = rows.map(references);
  const quoteIds = [...new Set(refs.flatMap((r) => (r.quoteId && !r.projectId ? [r.quoteId] : [])))];
  const quoteProjects = new Map<string, string>();
  if (quoteIds.length) {
    const { data, error } = await constructionDb().from("quotes").select("id, project_id").eq("org_id", orgId).in("id", quoteIds);
    if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
    for (const q of data ?? []) quoteProjects.set(q.id as string, q.project_id as string);
  }
  const wanted = new Set(refs.map((r) => r.projectId ?? (r.quoteId ? quoteProjects.get(r.quoteId) : undefined)).filter((id): id is string => Boolean(id)));
  const titles = new Map((wanted.size ? await getProjects(orgId) : []).filter((p) => wanted.has(p.id)).map((p) => [p.id, p.title]));
  const result = new Map<string, { id: string; title: string }>();
  rows.forEach((row, i) => {
    const ref = refs[i]!;
    const projectId = ref.projectId ?? (ref.quoteId ? quoteProjects.get(ref.quoteId) : undefined);
    const title = projectId ? titles.get(projectId) : undefined;
    if (projectId && title) result.set(row.id, { id: projectId, title });
  });
  return result;
}

async function agentStatuses(user: User, orgId: string, lastRuns: Map<AgentKey, AgentRun>): Promise<AgentStatus[]> {
  const outlookEnabled = enabledPersonalConnectors(user).includes("outlook");
  const [mailboxes, status, rules, completed] = await Promise.all([
    outlookEnabled ? listOutlookMailboxes().then((all) => all.filter((m) => m.orgId === orgId).length) : Promise.resolve(0),
    getConnectorStatus([user.email]).then((s) => s.get(user.email)),
    listPricingRules(orgId),
    getProjects(orgId, { status: COMPLETED_STATUS }).then((p) => p.length),
  ]);
  const outlookConnected = outlookEnabled && Boolean(status?.outlook);
  const outlookReason = outlookEnabled ? "Forbind din Outlook for at sende mails til kunderne." : "Din organisation har ikke slået Outlook til.";

  const states: Record<AgentKey, { active: boolean; reason: string }> = {
    inbox: { active: mailboxes > 0, reason: outlookEnabled ? "Ingen i organisationen har forbundet en Outlook-indbakke." : "Din organisation har ikke slået Outlook til." },
    quote: { active: outlookConnected, reason: outlookReason },
    followup: { active: outlookConnected, reason: outlookReason },
    estimate: { active: rules.length > 0 || completed > 0, reason: "Tilføj prisregler eller importér afsluttede projekter, så der er noget at regne ud fra." },
  };
  return AGENT_KEYS.map((key) => ({ key, active: states[key].active, reason: states[key].active ? null : states[key].reason, lastRun: lastRuns.get(key) ?? null }));
}

export async function getAgentsPage(user: User, orgId: string): Promise<{ agents: AgentStatus[]; activity: ActivityEntry[] }> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
  const [audit, scans] = await Promise.all([
    listOrgAuditEntries(orgId, [...ACTION_AGENT.keys()], since, MAX_AUDIT_ENTRIES),
    listSyncJobs(orgId, "outlook", "inbox-scan", MAX_SCANS),
  ]);
  const oldestScan = scans.at(-1);
  const [items, projects] = await Promise.all([
    oldestScan ? listInboxClassificationsSince(orgId, oldestScan.startedAt ?? oldestScan.createdAt) : Promise.resolve([]),
    projectsFor(orgId, audit),
  ]);

  const auditEntries: ActivityEntry[] = audit.map((row) => {
    const agent = ACTION_AGENT.get(row.action)!;
    return {
      id: row.id,
      at: row.created_at,
      agent,
      title: AGENT_ACTIONS[agent][row.action] ?? row.action,
      detail: auditDetail(row),
      ok: true,
      project: projects.get(row.id) ?? null,
    };
  });
  const activity = [...scanEntries(scans, items), ...auditEntries].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_ACTIVITY);

  // Seneste kørsel pr. agent; indbakke-agentens tomme scanninger tæller også, så man kan se, at den kører. Dens godkendelser
  // er brugerens handlinger, ikke kørsler.
  const lastRuns = new Map<AgentKey, AgentRun>();
  for (const entry of [...scanEntries(scans, items), ...auditEntries.filter((e) => e.agent !== "inbox")].sort((a, b) => b.at.localeCompare(a.at))) {
    if (!lastRuns.has(entry.agent)) lastRuns.set(entry.agent, { at: entry.at, summary: entry.agent === "inbox" ? entry.detail ?? entry.title : entry.title, ok: entry.ok });
  }
  return { agents: await agentStatuses(user, orgId, lastRuns), activity };
}

// Tekst til "Kør nu"-svaret for indbakke-agenten.
export function manualScanSummary(result: { scanned: number; leads: number; pending_actions?: number; failed: number }): string {
  if (!result.scanned && !result.failed) return "Ingen nye mails";
  const parts = [`Scannede ${plural(result.scanned, "mail", "mails")}`, `fandt ${plural(result.leads, "lead", "leads")}`];
  if (result.pending_actions) parts.push(`${plural(result.pending_actions, "handling venter", "handlinger venter")} på godkendelse`);
  if (result.failed) parts.push(`${plural(result.failed, "mail", "mails")} fejlede`);
  return parts.join(", ");
}
