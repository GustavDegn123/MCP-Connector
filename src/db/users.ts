import { isPersonalConnector, PERSONAL_CONNECTORS, type PersonalConnector } from "./organizations.js";
import { supabase } from "./supabase.js";
import { deleteUserArtifacts } from "./artifacts.js";

export type Role = "platform_admin" | "org_admin" | "user";

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: Role;
  orgId: string | null;
  organization: {
    id: string;
    name: string;
    slug: string;
    plan: string;
    active: boolean;
    enabledPersonalConnectors: PersonalConnector[];
  } | null;
  active: boolean;
  invitedBy: string | null;
  createdAt: Date | null;
  lastLoginAt: Date | null;
  onboardingCompleted: boolean;
}

export interface ConnectorStatus {
  outlook: boolean;
  slack: { connected: boolean; teamName: string | null };
  google: { connected: boolean };
  economic: { connected: boolean; companyName: string | null };
  dinero: { connected: boolean; organizationName: string | null };
  eregnskab: { connected: boolean; companyName: string | null; demo: boolean };
  ordrestyring: { connected: boolean; companyName: string | null; demo: boolean };
  minuba: { connected: boolean; companyName: string | null; demo: boolean };
  sql: { personal: boolean; shared: boolean; sharedName: string | null };
}

const USER_COLUMNS = "id, email, display_name, role, org_id, active, invited_by, created_at, last_login_at, onboarding_completed, organizations!users_org_id_fkey(id, name, slug, plan, active, enabled_personal_connectors)";

function toUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: (["platform_admin", "org_admin", "user"].includes(row.role) ? row.role : "user") as Role,
    orgId: row.org_id,
    organization: row.organizations
      ? {
          id: row.organizations.id,
          name: row.organizations.name,
          slug: row.organizations.slug,
          plan: row.organizations.plan,
          active: row.organizations.active !== false,
          enabledPersonalConnectors: (row.organizations.enabled_personal_connectors ?? []).filter(isPersonalConnector),
        }
      : null,
    active: row.active !== false,
    invitedBy: row.invited_by,
    createdAt: row.created_at ? new Date(row.created_at) : null,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
    onboardingCompleted: row.onboarding_completed === true,
  };
}

// Adgang kræver en aktiv bruger i en aktiv organisation (platform admins har ingen organisation).
export function hasAccess(user: User | null | undefined): user is User {
  return Boolean(user?.active && (!user.organization || user.organization.active));
}

// Brugeren mangler adgang eller en organisation; routes svarer 403, tools giver beskeden videre til AI'en.
export class OrgAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrgAccessError";
  }
}

export interface OrgContext {
  orgId: string;
  org: NonNullable<User["organization"]>;
  user: User;
}

// Brugeren og dens organisation til alt, der hører til en organisation (sager, tilbud, synkede data). Tager brugerens id (email)
// eller en allerede hentet bruger (fx res.locals.user), så routes ikke slår brugeren op igen. what bruges i fejlbeskeden.
export async function resolveOrg(userIdOrUser: string | User, what = "Funktionen"): Promise<OrgContext> {
  const user = typeof userIdOrUser === "string" ? await getUserByEmail(userIdOrUser) : userIdOrUser;
  if (!hasAccess(user)) throw new OrgAccessError("Brugeren har ikke adgang.");
  if (!user.orgId || !user.organization) throw new OrgAccessError(`${what} kræver, at brugeren tilhører en organisation.`);
  return { orgId: user.orgId, org: user.organization, user };
}

// Brugere uden organisation (fx en platform admin uden org) må alle personlige connectors.
// I en organisation gælder enabled_personal_connectors for alle, også platform admin, så en slået-fra connector stopper for alle.
export function enabledPersonalConnectors(user: User): PersonalConnector[] {
  if (!user.organization) return [...PERSONAL_CONNECTORS];
  return user.organization.enabledPersonalConnectors;
}

const DISABLED_MESSAGES: Record<PersonalConnector, string> = {
  outlook: "Din organisation har ikke aktiveret Outlook-integration.",
  slack: "Din organisation har ikke aktiveret Slack-integration.",
  google: "Din organisation har ikke aktiveret Google Workspace-integration.",
  economic: "Din organisation har ikke aktiveret e-conomic-integration.",
  dinero: "Din organisation har ikke aktiveret Dinero-integration.",
  eregnskab: "Din organisation har ikke aktiveret e-Regnskab-integration.",
  ordrestyring: "Din organisation har ikke aktiveret Ordrestyring.dk-integration.",
  minuba: "Din organisation har ikke aktiveret Minuba-integration.",
};

// Returnerer en forklaring, hvis connectoren ikke er tilladt for brugeren, ellers null.
export async function personalConnectorBlocked(email: string, connector: PersonalConnector): Promise<string | null> {
  const user = await getUserByEmail(email);
  if (!user) return DISABLED_MESSAGES[connector];
  return enabledPersonalConnectors(user).includes(connector) ? null : DISABLED_MESSAGES[connector];
}

export function personalConnectorDisabledMessage(connector: PersonalConnector): string {
  return DISABLED_MESSAGES[connector];
}

// Emails gemmes altid med små bogstaver; user_id i token-tabellerne er emailen.
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function getUserByEmail(email: string): Promise<User | null> {
  const { data, error } = await supabase().from("users").select(USER_COLUMNS).eq("email", normalizeEmail(email)).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente bruger: ${error.message}`);
  return data ? toUser(data) : null;
}

export async function getUserById(id: string): Promise<User | null> {
  const { data, error } = await supabase().from("users").select(USER_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente bruger: ${error.message}`);
  return data ? toUser(data) : null;
}

export async function createUser(email: string, displayName: string | null, role: Role, invitedBy?: string, orgId?: string | null): Promise<User> {
  const { data, error } = await supabase()
    .from("users")
    .insert({ email: normalizeEmail(email), display_name: displayName, role, invited_by: invitedBy ?? null, org_id: orgId ?? null, active: true })
    .select(USER_COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke oprette bruger: ${error.message}`);
  return toUser(data);
}

export async function setOnboardingCompleted(userId: string): Promise<void> {
  const { error } = await supabase().from("users").update({ onboarding_completed: true }).eq("id", userId);
  if (error) throw new Error(`Kunne ikke gemme onboarding: ${error.message}`);
}

export async function updateLastLogin(email: string): Promise<void> {
  const { error } = await supabase()
    .from("users")
    .update({ last_login_at: new Date().toISOString() })
    .eq("email", normalizeEmail(email));
  if (error) throw new Error(`Kunne ikke opdatere last_login_at: ${error.message}`);
}

export async function listUsers(): Promise<User[]> {
  const { data, error } = await supabase().from("users").select(USER_COLUMNS).order("created_at", { ascending: true });
  if (error) throw new Error(`Kunne ikke liste brugere: ${error.message}`);
  return (data ?? []).map(toUser);
}

export async function getUsersByOrg(orgId: string): Promise<User[]> {
  const { data, error } = await supabase().from("users").select(USER_COLUMNS).eq("org_id", orgId).order("created_at");
  if (error) throw new Error(`Kunne ikke liste brugere: ${error.message}`);
  return (data ?? []).map(toUser);
}

export async function updateUserRole(userId: string, role: Role): Promise<User | null> {
  const { data, error } = await supabase().from("users").update({ role }).eq("id", userId).select(USER_COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere rolle: ${error.message}`);
  return data ? toUser(data) : null;
}

export async function updateDisplayName(userId: string, displayName: string | null): Promise<User | null> {
  const { data, error } = await supabase().from("users").update({ display_name: displayName }).eq("id", userId).select(USER_COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere navn: ${error.message}`);
  return data ? toUser(data) : null;
}

// Sletter brugeren, så den mister adgang. Invitationer fra brugeren beholdes uden afsender.
// Fejler (foreign key), hvis brugeren har oprettet en organisation; så må den deaktiveres i stedet.
export async function deleteUser(userId: string): Promise<boolean> {
  // Artefakter peger på brugeren uden ON DELETE CASCADE.
  await deleteUserArtifacts(userId);
  const unlink = await supabase().from("users").update({ invited_by: null }).eq("invited_by", userId);
  if (unlink.error) throw new Error(`Kunne ikke fjerne invitationer: ${unlink.error.message}`);
  const { data, error } = await supabase().from("users").delete().eq("id", userId).select("id, email");
  if (error) throw new Error(error.code === "23503" ? "FOREIGN_KEY" : `Kunne ikke slette bruger: ${error.message}`);
  const deleted = data?.[0];
  if (!deleted) return false;
  // Ubrugte invite- og login-links må ikke overleve brugeren (device_tokens slettes af ON DELETE CASCADE).
  const links = await supabase().from("magic_links").delete().eq("email", deleted.email).not("used", "is", true);
  if (links.error) throw new Error(`Brugeren er slettet, men dens ubrugte magic links kunne ikke slettes: ${links.error.message}`);
  return true;
}

async function setActive(userId: string, active: boolean): Promise<User | null> {
  const { data, error } = await supabase().from("users").update({ active }).eq("id", userId).select(USER_COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere bruger: ${error.message}`);
  return data ? toUser(data) : null;
}

export function deactivateUser(userId: string): Promise<User | null> {
  return setActive(userId, false);
}

export function activateUser(userId: string): Promise<User | null> {
  return setActive(userId, true);
}

// Ét opslag pr. tabel uanset antal brugere.
export async function getConnectorStatus(emails: string[]): Promise<Map<string, ConnectorStatus>> {
  const status = new Map<string, ConnectorStatus>(
    emails.map((email) => [
      email,
      { outlook: false, slack: { connected: false, teamName: null }, google: { connected: false }, economic: { connected: false, companyName: null }, dinero: { connected: false, organizationName: null }, eregnskab: { connected: false, companyName: null, demo: false }, ordrestyring: { connected: false, companyName: null, demo: false }, minuba: { connected: false, companyName: null, demo: false }, sql: { personal: false, shared: false, sharedName: null } },
    ]),
  );
  if (emails.length === 0) return status;

  const [outlook, slack, google, economic, dinero, eregnskab, ordrestyring, minuba, sql] = await Promise.all([
    supabase().from("oauth_tokens").select("user_id").eq("provider", "outlook").in("user_id", emails),
    supabase().from("slack_tokens").select("user_id, team_name, updated_at").in("user_id", emails).order("updated_at", { ascending: true }),
    supabase().from("google_tokens").select("user_id").in("user_id", emails),
    supabase().from("economic_connections").select("user_id, company_name").in("user_id", emails),
    supabase().from("dinero_connections").select("user_id, organization_name").in("user_id", emails),
    supabase().from("eregnskab_connections").select("user_id, api_key, company_name").in("user_id", emails),
    supabase().from("ordrestyring_connections").select("user_id, api_token, company_name").in("user_id", emails),
    supabase().from("minuba_connections").select("user_id, api_key, company_name").in("user_id", emails),
    supabase().from("sql_connections").select("user_id").in("user_id", emails),
  ]);
  for (const result of [outlook, slack, google, economic, dinero, eregnskab, ordrestyring, minuba, sql]) {
    if (result.error) throw new Error(`Kunne ikke hente forbindelser: ${result.error.message}`);
  }

  for (const row of outlook.data ?? []) status.get(row.user_id)!.outlook = true;
  // Sorteret stigende, så den senest forbundne Slack-workspace vinder (samme som getLatestSlackToken).
  for (const row of slack.data ?? []) status.get(row.user_id)!.slack = { connected: true, teamName: row.team_name };
  for (const row of google.data ?? []) status.get(row.user_id)!.google = { connected: true };
  for (const row of economic.data ?? []) status.get(row.user_id)!.economic = { connected: true, companyName: row.company_name };
  for (const row of dinero.data ?? []) status.get(row.user_id)!.dinero = { connected: true, organizationName: row.organization_name };
  // Uden API-nøgle er forbindelsen i demo mode (eksempeldata); nøglen selv forlader aldrig serveren.
  for (const row of eregnskab.data ?? []) status.get(row.user_id)!.eregnskab = { connected: true, companyName: row.company_name, demo: !row.api_key };
  for (const row of ordrestyring.data ?? []) status.get(row.user_id)!.ordrestyring = { connected: true, companyName: row.company_name, demo: !row.api_token };
  for (const row of minuba.data ?? []) status.get(row.user_id)!.minuba = { connected: true, companyName: row.company_name, demo: !row.api_key };
  for (const row of sql.data ?? []) status.get(row.user_id)!.sql.personal = true;

  // Delte SQL-connectors: ét opslag for brugernes org_id og ét for orgernes connectors.
  const orgRows = await supabase().from("users").select("email, org_id").in("email", emails).not("org_id", "is", null);
  if (orgRows.error) throw new Error(`Kunne ikke hente organisationer: ${orgRows.error.message}`);
  const orgIds = [...new Set((orgRows.data ?? []).map((row) => row.org_id as string))];
  if (orgIds.length) {
    // Nyeste først: i Map'en vinder den sidste (ældste), som er den getActiveOrgConnector faktisk bruger.
    const shared = await supabase()
      .from("org_connectors")
      .select("org_id, display_name")
      .in("org_id", orgIds)
      .eq("connector_type", "sql_server")
      .eq("active", true)
      .order("created_at", { ascending: false });
    if (shared.error) throw new Error(`Kunne ikke hente delte forbindelser: ${shared.error.message}`);
    const byOrg = new Map((shared.data ?? []).map((row) => [row.org_id as string, row.display_name as string | null]));
    for (const row of orgRows.data ?? []) {
      if (!byOrg.has(row.org_id)) continue;
      const entry = status.get(row.email)!;
      entry.sql = { personal: entry.sql.personal, shared: true, sharedName: byOrg.get(row.org_id) ?? null };
    }
  }
  return status;
}
