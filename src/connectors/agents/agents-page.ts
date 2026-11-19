import * as z from "zod/v4";
import { AGENT_DEFINITIONS, type AgentDefinition, type AgentLink, type AgentSlug, agentDefinition, UPCOMING_AGENTS } from "../../config/agents.js";
import { type AgentAction, countPendingByType, listAgentActionsPage, listAgentActionsSince } from "../../db/agent-actions.js";
import { AGENT_SCHEDULES, AGENT_TASKS, type AgentSettings, getAgentSettings, isPaused, MAX_APPROVAL_THRESHOLD, MAX_SIGNATURE_CHARS, setAgentSettings, SYNC_INTERVALS } from "../../db/agent-settings.js";
import { getInboxSenders, listInboxClassificationsSince } from "../../db/inbox.js";
import { PERSONAL_CONNECTORS, type PersonalConnector } from "../../db/organizations.js";
import { listSyncJobsPage, type SyncJob } from "../../db/sync.js";
import { type ConnectorStatus, enabledPersonalConnectors, getConnectorStatus, getUsersByOrg, type User } from "../../db/users.js";
import { lastAccountingSync, isSyncRunning } from "../../jobs/sync-all.js";
import { approvalThreshold } from "../quotes/quote-page.js";
import { amountFormat } from "../inbox/quote-email.js";
import { runSummary } from "../inbox/agents.js";
import { checkAgentLimit, TierLimitError } from "../../services/index.js";

// Agenter-siden (/agents og /agents/:slug, api/agents-page.ts): agenterne fra config/agents.ts med status, hvor de er aktive,
// ventende godkendelser, seneste aktivitet, aktivitetslog og indstillinger. Alt, der vises om aktivitet, kommer fra
// agent_actions og sync.sync_jobs og filtreres på organisationens org_id; intet er demo-data.

export class AgentPageError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type AgentStatus = "active" | "paused" | "not_configured";

export const SYSTEM_NAMES: Record<PersonalConnector, string> = {
  outlook: "Outlook",
  slack: "Slack",
  google: "Google",
  economic: "e-conomic",
  dinero: "Dinero",
  eregnskab: "e-Regnskab",
  ordrestyring: "Ordrestyring.dk",
  minuba: "Minuba",
};

export const CONNECTIONS_HREF = "#integrations";
export const ACTIVITY_PAGE_SIZE = 50;

export interface ActivityEntry {
  id: string;
  at: string;
  title: string;
  // Kort tekst til "Sidst aktiv" på oversigten.
  short: string;
  input: string | null;
  output: string | null;
  why: string | null;
  // pending/approved/rejected: en handling til godkendelse; done/failed/running: en kørsel eller en statusopdatering.
  state: "pending" | "approved" | "rejected" | "done" | "failed" | "running";
  href: string | null;
}

// ---------- Forbindelser ----------

const isConnected = (status: ConnectorStatus | undefined, connector: PersonalConnector) =>
  connector === "outlook" ? Boolean(status?.outlook) : Boolean((status?.[connector] as { connected?: boolean } | undefined)?.connected);

// Forbindelserne hos organisationens aktive brugere (forbindelserne er personlige).
export async function orgConnectorStatuses(orgId: string): Promise<{ user: User; status: ConnectorStatus }[]> {
  const users = (await getUsersByOrg(orgId)).filter((u) => u.active !== false);
  if (!users.length) return [];
  const statuses = await getConnectorStatus(users.map((u) => u.email));
  return users.flatMap((user) => {
    const status = statuses.get(user.email);
    return status ? [{ user, status }] : [];
  });
}

export const connectorConnected = isConnected;

// Forbundet i organisationen: organisationen har slået systemet til, og mindst én aktiv bruger har forbundet det.
export async function orgConnections(user: User, orgId: string): Promise<Record<PersonalConnector, boolean>> {
  const enabled = new Set(enabledPersonalConnectors(user));
  const statuses = (await orgConnectorStatuses(orgId)).map((s) => s.status);
  return Object.fromEntries(PERSONAL_CONNECTORS.map((c) => [c, enabled.has(c) && statuses.some((s) => isConnected(s, c))])) as Record<PersonalConnector, boolean>;
}

const orList = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} eller ${names.at(-1)}` : (names[0] ?? ""));

function systemGroups(def: AgentDefinition, connections: Record<PersonalConnector, boolean>) {
  return def.systems.map((group) => ({
    satisfied: group.some((c) => connections[c]),
    systems: group.map((c) => ({ key: c, name: SYSTEM_NAMES[c], connected: connections[c] })),
  }));
}

function agentStatus(def: AgentDefinition, connections: Record<PersonalConnector, boolean>, settings: AgentSettings): { status: AgentStatus; reason: string | null } {
  const missing = def.systems.filter((group) => !group.some((c) => connections[c]));
  if (missing.length) return { status: "not_configured", reason: `Forbind ${missing.map((group) => orList(group.map((c) => SYSTEM_NAMES[c]))).join(" og ")}.` };
  if (def.pausable && isPaused(settings, def.slug)) return { status: "paused", reason: null };
  return { status: "active", reason: null };
}

// ---------- Aktivitet ----------

const kr = (amount: number) => `${amountFormat.format(amount)} kr.`;
const APPROVAL_STATE = { pending_approval: "pending", approved: "approved", rejected: "rejected" } as const;
const ENTITY_NAMES: Record<string, string> = { contacts: "kontakter", invoices: "fakturaer", products: "produkter" };
const JOB_SYSTEMS: Record<string, string> = { dinero: "Dinero", economic: "e-conomic", outlook: "Outlook" };

type Sender = { fromName: string | null; fromEmail: string | null; subject: string | null };

function mailFrom(sender: Sender | undefined, fallback: string): string {
  if (!sender) return fallback;
  const who = sender.fromName || sender.fromEmail || "ukendt afsender";
  return sender.subject ? `Mail fra ${who}: "${sender.subject}"` : `Mail fra ${who}`;
}

// Navnet på modtageren til titlen: kundens navn fra mailen, ellers mailadressen.
const recipient = (action: AgentAction, sender: Sender | undefined) => sender?.fromName || action.draft.to || "kunden";

function stateText(action: AgentAction): string {
  if (action.status === "pending_approval") return "venter på din godkendelse";
  if (action.status === "approved") return action.actionType === "status_update" ? "udført" : "godkendt og sendt";
  return action.rejectedReason ? `afvist: ${action.rejectedReason}` : "afvist";
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function actionActivity(action: AgentAction, sender: Sender | undefined): ActivityEntry {
  const entry = describeAction(action, sender);
  return { ...entry, short: entry.title };
}

function describeAction(action: AgentAction, sender: Sender | undefined): Omit<ActivityEntry, "short"> {
  const d = action.draft;
  const who = recipient(action, sender);
  const base = { id: `action-${action.id}`, at: action.createdAt, state: APPROVAL_STATE[action.status] as ActivityEntry["state"], href: null as string | null };
  const pendingHref = (tab: string) => (action.status === "pending_approval" ? `/chat#approvals/${tab}` : null);
  switch (action.actionType) {
    case "reply_draft":
      return {
        ...base,
        title: `Skrev opklarende svar til ${who}`,
        input: mailFrom(sender, "Ny henvendelse"),
        output: capital(`svar med spørgsmål til kunden, ${stateText(action)}`),
        why: d.missing?.length ? `Henvendelsen manglede: ${d.missing.join(", ")}` : "Henvendelsen manglede oplysninger til et tilbud",
        href: pendingHref("mail"),
      };
    case "reply_to_question":
      return {
        ...base,
        title: d.responseType === "negotiation" ? `Skrev svar på ${who}s ønske om at forhandle` : `Skrev svar på spørgsmål fra ${who}`,
        input: mailFrom(sender, "Kundens svar på tilbuddet"),
        output: capital(`svar til kunden, ${stateText(action)}`),
        why: d.responseType === "negotiation" ? "Kunden vil forhandle om tilbuddet" : "Kunden spurgte til tilbuddet",
        href: pendingHref("mail"),
      };
    case "status_update":
      return {
        ...base,
        state: "done",
        title: d.subject || "Opdaterede tilbuddets status",
        input: mailFrom(sender, "Kundens svar på tilbuddet"),
        output: d.body || null,
        why: "Kundens svar ændrer tilbuddets status; det kræver ikke godkendelse",
      };
    case "quote_send": {
      const target = action.relatedIds.lead_id ?? action.relatedIds.quote_id;
      const total = typeof d.totalExclVat === "number" ? `Tilbud på ${kr(d.totalExclVat)} ekskl. moms` : "Tilbud med PDF";
      const why =
        d.priceSource === "calculated"
          ? "Prisen er beregnet ud fra jeres prisregler og tidligere sager"
          : d.priceSource === "ai_estimate"
            ? "Der var ingen prisregel eller sammenlignelige sager, så prisen er et AI-skøn, der skal rettes"
            : d.priceSource === "user"
              ? "Mængder og pris er sat på tilbudssiden"
              : null;
      return {
        ...base,
        title: `Udarbejdede tilbud til ${who}`,
        input: mailFrom(sender, "Henvendelse i tilbudspipelinen"),
        output: `${total}, ${stateText(action)}`,
        why,
        href: target ? `/quotes/${target}` : pendingHref("quote"),
      };
    }
    case "followup":
      return {
        ...base,
        title: `Skrev ${d.followupNumber ? `opfølgning ${d.followupNumber}` : "opfølgning"} til ${who}`,
        input: `Sendt tilbud til ${d.to || who} uden svar`,
        output: capital(`opfølgningsmail, ${stateText(action)}`),
        why: "Kunden har ikke svaret på tilbuddet",
        href: action.relatedIds.quote_id ? `/quotes/${action.relatedIds.lead_id ?? action.relatedIds.quote_id}` : pendingHref("quote"),
      };
    case "payment_reminder": {
      const inv = d.invoice;
      return {
        ...base,
        title: `Skrev rykker${inv?.number ? ` for faktura ${inv.number}` : ""} til ${who}`,
        input: inv ? `Faktura${inv.number ? ` ${inv.number}` : ""}${typeof inv.amount === "number" ? ` på ${kr(inv.amount)}` : ""}, forfalden ${inv.dueDate}` : "Forfalden faktura fra regnskabssystemet",
        output: capital(`betalingspåmindelse, ${stateText(action)}`),
        why: inv ? `Fakturaen er ${inv.daysOverdue} dage over forfald` : "Fakturaen er over forfald",
        href: pendingHref("billing"),
      };
    }
  }
}

const jobState = (job: SyncJob): ActivityEntry["state"] => (job.status === "failed" ? "failed" : job.status === "running" || job.status === "pending" ? "running" : "done");

function jobActivity(job: SyncJob, scanSummary: string | null): ActivityEntry {
  const system = JOB_SYSTEMS[job.connector] ?? job.connector;
  if (job.entity === "inbox-scan") {
    return {
      id: `job-${job.id}`,
      at: job.createdAt,
      title: "Scannede indbakken",
      short: scanSummary ?? "Scannede indbakken",
      input: "Nye mails i organisationens Outlook-indbakker",
      output: scanSummary,
      why: job.status === "failed" ? job.error : null,
      state: jobState(job),
      href: null,
    };
  }
  const entity = ENTITY_NAMES[job.entity] ?? job.entity;
  return {
    id: `job-${job.id}`,
    at: job.createdAt,
    title: `Synkroniserede ${entity} fra ${system}`,
    short: `Synkroniserede ${entity} fra ${system}`,
    input: `${capital(entity)} i ${system}`,
    output: job.status === "completed" ? `${job.recordsSynced} ${entity} opdateret i ABSALO` : job.status === "failed" ? "Synkroniseringen fejlede" : "Kører…",
    why: job.status === "failed" ? job.error : null,
    state: jobState(job),
    href: null,
  };
}

// Opsummeringen af salgsagentens kørsler: mails og handlinger i hver kørsels tidsvindue.
async function scanSummaries(orgId: string, jobs: SyncJob[]): Promise<Map<string, string>> {
  const scans = jobs.filter((j) => j.entity === "inbox-scan");
  if (!scans.length) return new Map();
  const oldest = scans.map((j) => j.startedAt ?? j.createdAt).sort()[0]!;
  const [items, actions] = await Promise.all([listInboxClassificationsSince(orgId, oldest), listAgentActionsSince(orgId, oldest)]);
  return new Map(scans.map((job) => [job.id, runSummary(job, items, actions)]));
}

// Én side af agentens aktivitet, nyeste først: handlinger og kørsler før before.
export async function agentActivity(orgId: string, def: AgentDefinition, options: { before?: string; limit?: number } = {}): Promise<{ entries: ActivityEntry[]; hasMore: boolean }> {
  const limit = options.limit ?? ACTIVITY_PAGE_SIZE;
  const connectors = def.jobs.map((j) => j.connector);
  const entities = [...new Set(def.jobs.flatMap((j) => j.entities))];
  const [actions, jobs] = await Promise.all([
    listAgentActionsPage(orgId, def.actionTypes, { before: options.before, limit: limit + 1 }),
    listSyncJobsPage(orgId, connectors, entities, { before: options.before, limit: limit + 1 }),
  ]);
  type Item = { at: string; action?: AgentAction; job?: SyncJob };
  const page: Item[] = [...actions.map((a): Item => ({ at: a.createdAt, action: a })), ...jobs.map((j): Item => ({ at: j.createdAt, job: j }))]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit + 1);
  const shown = page.slice(0, limit);
  const shownActions = shown.flatMap((e) => (e.action ? [e.action] : []));
  const shownJobs = shown.flatMap((e) => (e.job ? [e.job] : []));
  const [senders, summaries] = await Promise.all([
    getInboxSenders(orgId, [...new Set(shownActions.flatMap((a) => (a.inboxItemId ? [a.inboxItemId] : [])))]),
    scanSummaries(orgId, shownJobs),
  ]);
  const entries = shown.map((e) =>
    e.action ? actionActivity(e.action, e.action.inboxItemId ? senders.get(e.action.inboxItemId) : undefined) : jobActivity(e.job!, summaries.get(e.job!.id) ?? null),
  );
  return { entries, hasMore: page.length > limit };
}

// ---------- Oversigt og detalje ----------

export interface AgentSummary {
  slug: AgentSlug;
  name: string;
  tone: AgentDefinition["tone"];
  description: string;
  status: AgentStatus;
  reason: string | null;
  activeOn: AgentLink[];
  pendingCount: number;
  approvalsHref: string | null;
  lastActivity: { at: string; text: string } | null;
  configurable: boolean;
  runnable: boolean;
  runEndpoint: string | null;
  setupHref: string;
  // Forbundne systemer blandt dem, agenten bruger ("Synkroniserer med Dinero…").
  connectedSystems: string[];
}

const configurable = (def: AgentDefinition) => def.pausable || def.approvalThreshold || def.syncInterval || def.slug === "sales";

async function summaryOf(orgId: string, def: AgentDefinition, connections: Record<PersonalConnector, boolean>, settings: AgentSettings, pending: Map<string, number>): Promise<AgentSummary> {
  const latest = (await agentActivity(orgId, def, { limit: 1 })).entries[0];
  return {
    slug: def.slug,
    name: def.name,
    tone: def.tone,
    description: def.description,
    ...agentStatus(def, connections, settings),
    activeOn: def.activeOn,
    pendingCount: def.actionTypes.reduce((sum, type) => sum + (pending.get(type) ?? 0), 0),
    approvalsHref: def.approvalsTab ? `/chat#approvals/${def.approvalsTab}` : null,
    lastActivity: latest ? { at: latest.at, text: latest.short } : null,
    configurable: configurable(def),
    runnable: def.runnable,
    runEndpoint: def.runEndpoint ?? null,
    setupHref: CONNECTIONS_HREF,
    connectedSystems: [...new Set(def.systems.flat())].filter((c) => connections[c]).map((c) => SYSTEM_NAMES[c]),
  };
}

const canEdit = (user: User) => user.role !== "user";

export async function getAgentsOverview(user: User, orgId: string) {
  const [connections, settings, pending] = await Promise.all([orgConnections(user, orgId), getAgentSettings(orgId), countPendingByType(orgId)]);
  const agents = await Promise.all(AGENT_DEFINITIONS.map((def) => summaryOf(orgId, def, connections, settings, pending)));
  const sync = agents.find((a) => a.slug === "sync");
  return { agents, lastSync: sync ? await lastSyncView(orgId) : null, upcoming: UPCOMING_AGENTS, canEdit: canEdit(user) };
}

async function lastSyncView(orgId: string) {
  const last = await lastAccountingSync(orgId);
  return { at: last?.at ?? null, status: last?.status ?? null, running: await isSyncRunning(orgId) };
}

function settingsView(def: AgentDefinition, settings: AgentSettings) {
  return {
    active: !isPaused(settings, def.slug),
    canPause: def.pausable,
    pauseNote: def.pauseNote,
    // Kun "Handler med godkendelse" findes; automatik for lavrisiko kommer senere.
    autonomy: "approval" as const,
    approvalThreshold:
      def.slug === "quotes"
        ? { value: settings.quoteApprovalThreshold, default: approvalThreshold(null), enforced: false }
        : def.slug === "invoicing"
          ? { value: settings.invoiceApprovalThreshold, default: null, enforced: false }
          : null,
    syncInterval: def.syncInterval ? settings.syncInterval : null,
    sales: def.slug === "sales" ? { tasks: settings.tasks, schedule: settings.schedule, signature: settings.signature } : null,
  };
}

export async function getAgentDetail(user: User, orgId: string, slug: AgentSlug) {
  const def = agentDefinition(slug);
  const [connections, settings, pending, activity] = await Promise.all([orgConnections(user, orgId), getAgentSettings(orgId), countPendingByType(orgId), agentActivity(orgId, def)]);
  const summary = await summaryOf(orgId, def, connections, settings, pending);
  return {
    ...summary,
    tasks: def.tasks,
    activity: activity.entries,
    activityHasMore: activity.hasMore,
    settings: settingsView(def, settings),
    systems: systemGroups(def, connections),
    lastSync: def.slug === "sync" ? await lastSyncView(orgId) : null,
    canEdit: canEdit(user),
  };
}

// ---------- Indstillinger ----------

export const agentSettingsPatch = z
  .object({
    active: z.boolean(),
    autonomy: z.literal("approval"),
    approvalThreshold: z.number().int().positive().max(MAX_APPROVAL_THRESHOLD).nullable(),
    syncInterval: z.enum(SYNC_INTERVALS),
    tasks: z.object(Object.fromEntries(AGENT_TASKS.map((task) => [task, z.boolean()])) as Record<(typeof AGENT_TASKS)[number], z.ZodBoolean>),
    schedule: z.enum(AGENT_SCHEDULES),
    signature: z.string().trim().max(MAX_SIGNATURE_CHARS).nullable().transform((v) => v || null),
  })
  .partial()
  .strict();
export type AgentSettingsPatch = z.output<typeof agentSettingsPatch>;

// Hvilke felter agenten har; et felt, agenten ikke har, afvises.
function allowed(def: AgentDefinition, key: keyof AgentSettingsPatch): boolean {
  switch (key) {
    case "active":
      return def.pausable;
    case "autonomy":
      return true;
    case "approvalThreshold":
      return def.approvalThreshold;
    case "syncInterval":
      return def.syncInterval;
    case "tasks":
    case "schedule":
    case "signature":
      return def.slug === "sales";
  }
}

export async function updateAgentSettings(orgId: string, slug: AgentSlug, patch: AgentSettingsPatch): Promise<AgentSettings> {
  const def = agentDefinition(slug);
  const invalid = (Object.keys(patch) as (keyof AgentSettingsPatch)[]).filter((key) => !allowed(def, key));
  if (invalid.length) throw new AgentPageError(`${def.name} har ikke indstillingen ${invalid.join(", ")}.`, 400);
  const current = await getAgentSettings(orgId);
  // En pauset agent, der sættes aktiv, tæller mod planens grænse for aktive agenter (services/tier-gating.ts).
  if (patch.active && isPaused(current, slug)) {
    try {
      await checkAgentLimit(orgId);
    } catch (err) {
      if (err instanceof TierLimitError) throw new AgentPageError(err.message, err.status);
      throw err;
    }
  }
  const next: AgentSettings = { ...current, paused: { ...current.paused } };
  if (patch.active !== undefined) {
    if (patch.active) delete next.paused[slug];
    else next.paused[slug] = true;
  }
  if (patch.approvalThreshold !== undefined) {
    if (slug === "quotes") next.quoteApprovalThreshold = patch.approvalThreshold;
    else next.invoiceApprovalThreshold = patch.approvalThreshold;
  }
  if (patch.syncInterval) next.syncInterval = patch.syncInterval;
  if (patch.tasks) next.tasks = patch.tasks;
  if (patch.schedule) next.schedule = patch.schedule;
  if (patch.signature !== undefined) next.signature = patch.signature;
  const saved = await setAgentSettings(orgId, next);
  if (!saved) throw new AgentPageError("Organisationen findes ikke.", 404);
  return saved;
}
