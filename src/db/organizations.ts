import { supabase } from "./supabase.js";
import { decryptSecret, encryptSecret } from "../lib/encryption.js";

export type Plan = "trial" | "starter" | "professional" | "enterprise";
export type ConnectorType = "sql_server" | "outlook_shared" | "slack_shared" | "custom_api";

// Connectors som brugerne selv forbinder med deres egen konto; org admin bestemmer hvilke der er tilladt.
export const PERSONAL_CONNECTORS = ["outlook", "slack", "google", "github"] as const;
export type PersonalConnector = (typeof PERSONAL_CONNECTORS)[number];

export function isPersonalConnector(value: unknown): value is PersonalConnector {
  return PERSONAL_CONNECTORS.includes(value as PersonalConnector);
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  plan: Plan;
  active: boolean;
  createdBy: string | null;
  createdAt: Date | null;
  enabledPersonalConnectors: PersonalConnector[];
  userCount?: number;
  connectorCount?: number;
}

export interface OrgConnector {
  id: string;
  orgId: string;
  connectorType: ConnectorType;
  displayName: string | null;
  config: Record<string, unknown>;
  active: boolean;
}

const ORG_COLUMNS = "id, name, slug, plan, active, created_by, created_at, enabled_personal_connectors";

function toOrganization(row: any): Organization {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    plan: row.plan,
    active: row.active !== false,
    createdBy: row.created_by,
    createdAt: row.created_at ? new Date(row.created_at) : null,
    enabledPersonalConnectors: (row.enabled_personal_connectors ?? []).filter(isPersonalConnector),
  };
}

function decryptConfig(config: Record<string, unknown>): Record<string, unknown> {
  return typeof config.password === "string" ? { ...config, password: decryptSecret(config.password) } : config;
}

export async function createOrganization(name: string, slug: string, plan: Plan, createdBy: string): Promise<Organization> {
  const { data, error } = await supabase().from("organizations").insert({ name, slug, plan, created_by: createdBy }).select(ORG_COLUMNS).single();
  if (error) throw new Error(`Kunne ikke oprette organisation: ${error.message}`);
  return toOrganization(data);
}

export async function getOrganization(orgId: string): Promise<Organization | null> {
  const { data, error } = await supabase().from("organizations").select(ORG_COLUMNS).eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente organisation: ${error.message}`);
  return data ? toOrganization(data) : null;
}

export async function getOrganizationBySlug(slug: string): Promise<Organization | null> {
  const { data, error } = await supabase().from("organizations").select(ORG_COLUMNS).eq("slug", slug).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente organisation: ${error.message}`);
  return data ? toOrganization(data) : null;
}

export async function listOrganizations(): Promise<Organization[]> {
  const { data, error } = await supabase().from("organizations").select(`${ORG_COLUMNS}, users!users_org_id_fkey(count), org_connectors(count)`).order("created_at");
  if (error) throw new Error(`Kunne ikke liste organisationer: ${error.message}`);
  return (data ?? []).map((row: any) => ({ ...toOrganization(row), userCount: row.users?.[0]?.count ?? 0, connectorCount: row.org_connectors?.[0]?.count ?? 0 }));
}

export async function updateOrganization(orgId: string, updates: Partial<Pick<Organization, "name" | "plan" | "active">>): Promise<Organization | null> {
  const { data, error } = await supabase().from("organizations").update(updates).eq("id", orgId).select(ORG_COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere organisation: ${error.message}`);
  return data ? toOrganization(data) : null;
}

export async function getEnabledPersonalConnectors(orgId: string): Promise<PersonalConnector[]> {
  return (await getOrganization(orgId))?.enabledPersonalConnectors ?? [];
}

export async function setEnabledPersonalConnectors(orgId: string, connectors: string[]): Promise<PersonalConnector[] | null> {
  const invalid = connectors.filter((c) => !isPersonalConnector(c));
  if (invalid.length) throw new Error(`Ukendte connectors: ${invalid.join(", ")}`);
  // Fast rækkefølge og ingen dubletter, uanset hvad klienten sender.
  const value = PERSONAL_CONNECTORS.filter((c) => connectors.includes(c));

  const { data, error } = await supabase()
    .from("organizations")
    .update({ enabled_personal_connectors: value })
    .eq("id", orgId)
    .select("enabled_personal_connectors")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere connectors: ${error.message}`);
  return data ? (data.enabled_personal_connectors ?? []).filter(isPersonalConnector) : null;
}

export async function addOrgConnector(orgId: string, connectorType: ConnectorType, displayName: string | null, config: Record<string, unknown>): Promise<OrgConnector> {
  const stored = typeof config.password === "string" ? { ...config, password: encryptSecret(config.password) } : config;
  const { data, error } = await supabase().from("org_connectors").insert({ org_id: orgId, connector_type: connectorType, display_name: displayName, config: stored }).select("id, org_id, connector_type, display_name, config, active").single();
  if (error) throw new Error(`Kunne ikke tilføje connector: ${error.message}`);
  return { id: data.id, orgId: data.org_id, connectorType: data.connector_type, displayName: data.display_name, config: decryptConfig(data.config ?? {}), active: data.active !== false };
}

export async function getOrgConnectors(orgId: string): Promise<Omit<OrgConnector, "config">[]> {
  const { data, error } = await supabase().from("org_connectors").select("id, org_id, connector_type, display_name, active").eq("org_id", orgId).order("created_at");
  if (error) throw new Error(`Kunne ikke hente connectors: ${error.message}`);
  return (data ?? []).map((row) => ({ id: row.id, orgId: row.org_id, connectorType: row.connector_type, displayName: row.display_name, active: row.active !== false }));
}

export async function getOrgConnector(connectorId: string): Promise<OrgConnector | null> {
  const { data, error } = await supabase().from("org_connectors").select("id, org_id, connector_type, display_name, config, active").eq("id", connectorId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente connector: ${error.message}`);
  return data ? { id: data.id, orgId: data.org_id, connectorType: data.connector_type, displayName: data.display_name, config: decryptConfig(data.config ?? {}), active: data.active !== false } : null;
}

export async function getActiveOrgConnector(orgId: string, connectorType: ConnectorType): Promise<OrgConnector | null> {
  const { data, error } = await supabase().from("org_connectors").select("id").eq("org_id", orgId).eq("connector_type", connectorType).eq("active", true).order("created_at").limit(1).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente connector: ${error.message}`);
  return data ? getOrgConnector(data.id) : null;
}

export async function removeOrgConnector(connectorId: string): Promise<boolean> {
  const { data, error } = await supabase().from("org_connectors").delete().eq("id", connectorId).select("id");
  if (error) throw new Error(`Kunne ikke slette connector: ${error.message}`);
  return (data ?? []).length > 0;
}
