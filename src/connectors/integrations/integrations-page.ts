import { AGENT_DEFINITIONS, type AgentSlug } from "../../config/agents.js";
import { CONNECTOR_CATEGORIES, CONNECTOR_DEFINITIONS, type ConnectFlow, type ConnectorDefinition, type SyncKind } from "../../config/connectors.js";
import { type ConnectorStatus, enabledPersonalConnectors, type User } from "../../db/users.js";
import { supabase, syncDb } from "../../db/supabase.js";
import { getLatestSyncJobs, listSyncJobsPage, type SyncJob } from "../../db/sync.js";
import type { PersonalConnector } from "../../db/organizations.js";
import { connectorConnected, orgConnectorStatuses } from "../agents/agents-page.js";

// Integrationssiden (chat.html#integrations, api/integrations-page.ts): integrationerne fra config/connectors.ts med
// organisationens rigtige status. En integration er aktiv, når organisationen har slået systemet til, og mindst én aktiv bruger
// har forbundet det (forbindelserne er personlige); BBR er offentligt og altid aktivt. Seneste synkronisering og antal poster
// kommer fra sync.sync_jobs og de synkroniserede tabeller; systemer, der læses direkte, har ingen. Alt filtreres på org_id.

export type IntegrationStatus = "active" | "inactive";
// Aktive integrationer har intet badge; de viser synkroniseringsstatus i stedet.
export type IntegrationBadge = "planlagt" | "forslag" | null;

export interface IntegrationView {
  id: string;
  name: string;
  description: string;
  category: string;
  status: IntegrationStatus;
  badge: IntegrationBadge;
  lastSync: string | null;
  // Seneste synkronisering fejlede.
  lastSyncFailed: boolean;
  recordCount: number | null;
  usedBy: AgentSlug[];
  usedByNames: string[];
  // Kontoen, forbindelsen går til (firmanavn, Slack-workspace …); null, hvis den ikke er forbundet eller ikke har et navn.
  account: string | null;
  connect: ConnectFlow | null;
  // false: organisationen har ikke slået systemet til, eller det findes ikke endnu (unavailableReason siger hvorfor).
  canConnect: boolean;
  unavailableReason: string | null;
  sync: SyncKind;
  // Læses direkte, når agenterne og Chat bruger det (ingen synkronisering).
  liveRead: boolean;
}

const AGENT_NAMES = new Map(AGENT_DEFINITIONS.map((a) => [a.slug, a.name]));

type OrgStatuses = { user: User; status: ConnectorStatus }[];

function accountName(connector: PersonalConnector, status: ConnectorStatus): string | null {
  const demo = (s: { demo: boolean; companyName: string | null }) => (s.companyName ? `${s.companyName}${s.demo ? " · demo" : ""}` : null);
  switch (connector) {
    case "outlook":
      return "Microsoft 365";
    case "google":
      return "Google Workspace";
    case "slack":
      return status.slack?.teamName ?? null;
    case "economic":
      return status.economic?.companyName ?? null;
    case "dinero":
      return status.dinero?.organizationName ?? null;
    case "eregnskab":
      return status.eregnskab ? demo(status.eregnskab) : null;
    case "ordrestyring":
      return status.ordrestyring ? demo(status.ordrestyring) : null;
    case "minuba":
      return status.minuba ? demo(status.minuba) : null;
  }
}

// Hvem i organisationen der har forbundet integrationens system, og kontoens navn.
function connectionOf(def: ConnectorDefinition, statuses: OrgStatuses, enabled: Set<PersonalConnector>): { connected: boolean; account: string | null; by: User[] } {
  if (def.connection === "public") return { connected: true, account: "Offentligt register", by: [] };
  if (def.connection === "sql") {
    const by = statuses.filter((s) => s.status.sql?.personal || s.status.sql?.shared);
    const shared = statuses.find((s) => s.status.sql?.shared)?.status.sql.sharedName ?? null;
    return { connected: by.length > 0, account: shared ?? (by.length ? "Egen forbindelse" : null), by: by.map((s) => s.user) };
  }
  if (!def.connection) return { connected: false, account: null, by: [] };
  const connectors = def.connection.filter((c) => enabled.has(c));
  const by = statuses.filter((s) => connectors.some((c) => connectorConnected(s.status, c)));
  const first = connectors.find((c) => by.some((s) => connectorConnected(s.status, c)));
  const account = first ? (by.map((s) => accountName(first, s.status)).find(Boolean) ?? null) : null;
  return { connected: by.length > 0, account, by: by.map((s) => s.user) };
}

// Seneste synkronisering og antal poster for integrationer, der synkroniseres.
interface SyncFacts {
  lastSync: string | null;
  lastSyncFailed: boolean;
  recordCount: number | null;
}

async function countRows(query: PromiseLike<{ count: number | null; error: { message: string } | null }>): Promise<number> {
  const { count, error } = await query;
  if (error) throw new Error(`Kunne ikke tælle poster: ${error.message}`);
  return count ?? 0;
}

async function accountingRecords(orgId: string, source: string): Promise<number> {
  const counts = await Promise.all(
    (["contacts", "invoices", "products"] as const).map((table) => countRows(syncDb().from(table).select("id", { count: "exact", head: true }).eq("org_id", orgId).eq("source", source))),
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

function latestJob(jobs: SyncJob[], connector: string, entities?: string[]): { completed: SyncJob | undefined; latest: SyncJob | undefined } {
  const mine = jobs.filter((j) => j.connector === connector && (!entities || entities.includes(j.entity))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { completed: mine.find((j) => j.status === "completed"), latest: mine[0] };
}

async function syncFacts(orgId: string, def: ConnectorDefinition, jobs: SyncJob[]): Promise<SyncFacts> {
  if (def.sync === "accounting") {
    const { completed, latest } = latestJob(jobs, def.id, ["contacts", "invoices", "products"]);
    return { lastSync: completed?.completedAt ?? completed?.createdAt ?? null, lastSyncFailed: latest?.status === "failed", recordCount: await accountingRecords(orgId, def.id) };
  }
  if (def.sync === "inbox") {
    const { completed, latest } = latestJob(jobs, "outlook", ["inbox-scan"]);
    const records = await countRows(supabase().from("inbox_items").select("id", { count: "exact", head: true }).eq("org_id", orgId));
    return { lastSync: completed?.completedAt ?? completed?.createdAt ?? null, lastSyncFailed: latest?.status === "failed", recordCount: records };
  }
  return { lastSync: null, lastSyncFailed: false, recordCount: null };
}

const NOT_ENABLED = "Jeres organisation har ikke slået systemet til. Kontakt en administrator.";
const COMING = "Integrationen findes ikke endnu.";

async function integrationView(orgId: string, def: ConnectorDefinition, statuses: OrgStatuses, enabled: Set<PersonalConnector>, jobs: SyncJob[]): Promise<IntegrationView & { connectedBy: User[] }> {
  const connection = connectionOf(def, statuses, enabled);
  const implemented = def.connection !== null;
  const allowed = !Array.isArray(def.connection) || def.connection.some((c) => enabled.has(c));
  const facts = connection.connected ? await syncFacts(orgId, def, jobs) : { lastSync: null, lastSyncFailed: false, recordCount: null };
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    category: def.category,
    status: connection.connected ? "active" : "inactive",
    badge: connection.connected ? null : implemented ? "planlagt" : "forslag",
    ...facts,
    usedBy: def.usedBy,
    usedByNames: def.usedBy.map((slug) => AGENT_NAMES.get(slug) ?? slug),
    account: connection.account,
    connect: def.connect,
    canConnect: implemented && allowed && def.connect !== null && !connection.connected,
    unavailableReason: !implemented ? COMING : allowed ? null : NOT_ENABLED,
    sync: def.sync,
    liveRead: connection.connected && def.sync === null,
    connectedBy: connection.by,
  };
}

// Kun integrationer, organisationen har slået til (enabled_personal_connectors), vises. BBR (offentligt) og SQL (styres af
// org_connectors og brugerens egen forbindelse) er ikke personlige connectors og vises altid; planlagte forslag uden
// implementering (connection: null) vises ikke.
export function integrationVisible(def: ConnectorDefinition, enabled: ReadonlySet<PersonalConnector>): boolean {
  if (def.connection === "public" || def.connection === "sql") return true;
  return Array.isArray(def.connection) && def.connection.some((c) => enabled.has(c));
}

async function orgContext(user: User, orgId: string) {
  const [statuses, jobs] = await Promise.all([orgConnectorStatuses(orgId), getLatestSyncJobs(orgId)]);
  return { statuses, jobs, enabled: new Set(enabledPersonalConnectors(user)) };
}

const withoutUsers = ({ connectedBy: _by, ...view }: IntegrationView & { connectedBy: User[] }): IntegrationView => view;

export async function getIntegrationsPage(user: User, orgId: string) {
  const { statuses, jobs, enabled } = await orgContext(user, orgId);
  const visible = CONNECTOR_DEFINITIONS.filter((def) => integrationVisible(def, enabled));
  const views = await Promise.all(visible.map((def) => integrationView(orgId, def, statuses, enabled, jobs).then(withoutUsers)));
  const byPriority = (a: IntegrationView, b: IntegrationView) =>
    CONNECTOR_DEFINITIONS.find((d) => d.id === a.id)!.priority - CONNECTOR_DEFINITIONS.find((d) => d.id === b.id)!.priority;
  // Kun kategorier med mindst én integration.
  const categories = CONNECTOR_CATEGORIES.map((category) => ({ name: category.name, slug: category.slug, connectors: views.filter((v) => v.category === category.slug).sort(byPriority) })).filter(
    (category) => category.connectors.length > 0,
  );
  return {
    categories,
    summary: {
      total: views.length,
      active: views.filter((v) => v.status === "active").length,
      planned: views.filter((v) => v.badge === "planlagt").length,
      suggested: views.filter((v) => v.badge === "forslag").length,
    },
  };
}

// "Administrér": integrationen med hvem der har forbundet den, og de seneste synkroniseringer. null for en ukendt integration.
export async function getIntegrationDetail(user: User, orgId: string, id: string) {
  const def = CONNECTOR_DEFINITIONS.find((d) => d.id === id);
  if (!def) return null;
  const { statuses, jobs, enabled } = await orgContext(user, orgId);
  if (!integrationVisible(def, enabled)) return null;
  const view = await integrationView(orgId, def, statuses, enabled, jobs);
  const history =
    def.sync === "accounting"
      ? await listSyncJobsPage(orgId, [def.id], ["contacts", "invoices", "products"], { limit: 10 })
      : def.sync === "inbox"
        ? await listSyncJobsPage(orgId, ["outlook"], ["inbox-scan"], { limit: 10 })
        : [];
  return {
    ...withoutUsers(view),
    connectedBy: view.connectedBy.map((u) => u.displayName?.trim() || u.email),
    history: history.map((job) => ({ at: job.startedAt ?? job.createdAt, entity: job.entity, status: job.status, records: job.recordsSynced, error: job.error })),
  };
}
