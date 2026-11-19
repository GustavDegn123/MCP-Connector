import { supabase } from "./supabase.js";
import { decryptSecret, encryptSecret } from "../lib/encryption.js";

// De tre prisplaner. En ukendt værdi i databasen (fx de udgåede trial og professional, før supabase/034_plans.sql er kørt)
// behandles som starter.
export const PLANS = ["starter", "pro", "enterprise"] as const;
export type Plan = (typeof PLANS)[number];
export const DEFAULT_PLAN: Plan = "starter";

export function toPlan(value: unknown): Plan {
  return PLANS.includes(value as Plan) ? (value as Plan) : DEFAULT_PLAN;
}

// Prisplanerne: månedspris og grænser. null = ubegrænset (priceDkk null: "kontakt os"). monthlyBudgetDkk er AI-budgettet og
// tilbudLimit tilbud pr. kalendermåned, begge pr. bruger (services/user-budget.ts, services/tier-gating.ts); mailboxLimit er
// forbundne Outlook-postkasser og agentLimit aktive agenter pr. organisation (services/tier-gating.ts). AI-budgettet kan
// overskrives pr. organisation i admin (organizations.monthly_budget_dkk, supabase/036_monthly_budget_override.sql).
export interface PlanFeatures {
  priceDkk: number | null;
  monthlyBudgetDkk: number | null;
  tilbudLimit: number | null;
  mailboxLimit: number | null;
  agentLimit: number | null;
}

export const PLAN_FEATURES: Record<Plan, PlanFeatures> = {
  starter: { priceDkk: 349, monthlyBudgetDkk: 87, tilbudLimit: 20, mailboxLimit: 1, agentLimit: 3 },
  pro: { priceDkk: 599, monthlyBudgetDkk: 150, tilbudLimit: null, mailboxLimit: 3, agentLimit: null },
  enterprise: { priceDkk: null, monthlyBudgetDkk: 500, tilbudLimit: null, mailboxLimit: null, agentLimit: null },
};

export const MAX_BUDGET_OVERRIDE_DKK = 100_000;

// Platformens egen organisation (demo-kontoen) har enterprise og er undtaget fra alle grænser: budget, tilbud, postkasser,
// agenter og token-kvoten. Slug'en bruges, fordi navnet kan ændres i admin og slug'en ikke kan (api/admin.ts: updateOrgSchema).
export const UNLIMITED_ORG_SLUG = "absalo";
const UNLIMITED: PlanFeatures = { priceDkk: null, monthlyBudgetDkk: null, tilbudLimit: null, mailboxLimit: null, agentLimit: null };

export function planFeatures(plan: unknown): PlanFeatures {
  return PLAN_FEATURES[toPlan(plan)];
}

export interface OrgTier {
  plan: Plan;
  features: PlanFeatures;
  // Platformens egen organisation: ingen grænser.
  exempt: boolean;
}

const UNDEFINED_COLUMN = "42703";

// Organisationens eget AI-budget pr. bruger i kr./md, der erstatter planens; null: planens budget. Findes kolonnen ikke endnu
// (migration 036 er ikke kørt), er der ingen overskrivning.
export async function getBudgetOverrideDkk(orgId: string): Promise<number | null> {
  const { data, error } = await supabase().from("organizations").select("monthly_budget_dkk").eq("id", orgId).maybeSingle();
  if (error?.code === UNDEFINED_COLUMN) return null;
  if (error) throw new Error(`Kunne ikke hente organisationens AI-budget: ${error.message}`);
  const value = data?.monthly_budget_dkk;
  return value === null || value === undefined ? null : Number(value);
}

export async function setBudgetOverrideDkk(orgId: string, value: number | null): Promise<void> {
  const { error } = await supabase().from("organizations").update({ monthly_budget_dkk: value }).eq("id", orgId);
  if (error?.code === UNDEFINED_COLUMN) throw new Error("AI-budgettet kan ikke overskrives endnu: databasen mangler kolonnen organizations.monthly_budget_dkk.");
  if (error) throw new Error(`Kunne ikke gemme organisationens AI-budget: ${error.message}`);
}

// Organisationens plan og grænser, eller null hvis organisationen ikke findes. Kaster ved databasefejl.
export async function getOrgTier(orgId: string): Promise<OrgTier | null> {
  const { data, error } = await supabase().from("organizations").select("plan, slug").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente organisationens plan: ${error.message}`);
  if (!data) return null;
  if (data.slug === UNLIMITED_ORG_SLUG) return { plan: "enterprise", features: UNLIMITED, exempt: true };
  const plan = toPlan(data.plan);
  const override = await getBudgetOverrideDkk(orgId);
  const features = override === null ? PLAN_FEATURES[plan] : { ...PLAN_FEATURES[plan], monthlyBudgetDkk: override };
  return { plan, features, exempt: false };
}
export type ConnectorType = "sql_server" | "outlook_shared" | "slack_shared" | "custom_api";

// Connectors som brugerne selv forbinder med deres egen konto; org admin bestemmer hvilke der er tilladt.
export const PERSONAL_CONNECTORS = ["outlook", "slack", "google", "economic", "dinero", "eregnskab", "ordrestyring", "minuba"] as const;
export type PersonalConnector = (typeof PERSONAL_CONNECTORS)[number];

// Brugeren forbinder selv disse, men kun platform admin kan afbryde dem (de hører til organisationens opsætning).
export const ADMIN_MANAGED_CONNECTORS: readonly PersonalConnector[] = ["economic", "dinero", "eregnskab", "ordrestyring", "minuba"];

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

export type OrganizationTheme = Partial<Record<(typeof THEME_FIELDS)[number], string>>;

const ORG_COLUMNS = "id, name, slug, plan, active, created_by, created_at, enabled_personal_connectors";
// faviconUrl: ikon i browserfanen; uden det bruges logoUrl.
// company*-felterne og quote*-felterne er firmaoplysninger og betingelser til tilbuds-PDF'en (lib/quote-pdf.ts).
const THEME_FIELDS = [
  "companyName", "logoUrl", "faviconUrl", "primaryColor", "accentColor", "headerBg", "headerText", "welcomeMessage", "chatPlaceholder",
  "companyAddress", "companyCvr", "companyEmail", "companyPhone", "companyBank", "quoteValidityDays", "quotePaymentTerms",
] as const;
const THEME_FIELD_SET = new Set<string>(THEME_FIELDS);
const MAX_THEME_CHARS = 5000;

function toOrganization(row: any): Organization {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    plan: row.slug === UNLIMITED_ORG_SLUG ? "enterprise" : toPlan(row.plan),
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
  const { data, error } = await supabase()
    .from("organizations")
    .insert({ name, slug, plan, created_by: createdBy })
    .select(ORG_COLUMNS)
    .single();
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

// Orgens egne AI-instruktioner til chat-assistenten; tom streng hvis ingen er sat.
export const MAX_SYSTEM_PROMPT_CHARS = 2000;

export async function getSystemPrompt(orgId: string): Promise<string> {
  const { data, error } = await supabase().from("organizations").select("system_prompt").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente AI-instruktioner: ${error.message}`);
  return data?.system_prompt ?? "";
}

// Returnerer det gemte prompt, eller null hvis organisationen ikke findes.
export async function setSystemPrompt(orgId: string, prompt: string): Promise<string | null> {
  const { data, error } = await supabase()
    .from("organizations")
    .update({ system_prompt: prompt })
    .eq("id", orgId)
    .select("system_prompt")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke gemme AI-instruktioner: ${error.message}`);
  return data ? (data.system_prompt ?? "") : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateTheme(theme: unknown): OrganizationTheme {
  if (!isPlainObject(theme)) throw new Error("Tema skal være et objekt.");
  const keys = Object.keys(theme);
  const unknown = keys.filter((key) => !THEME_FIELD_SET.has(key));
  if (unknown.length) throw new Error(`Ukendte tema-felter: ${unknown.join(", ")}`);
  if (JSON.stringify(theme).length > MAX_THEME_CHARS) throw new Error(`Tema må højst fylde ${MAX_THEME_CHARS} tegn.`);

  const cleaned: OrganizationTheme = {};
  for (const key of THEME_FIELDS) {
    const value = theme[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error(`${key} skal være tekst.`);
    cleaned[key] = value;
  }
  return cleaned;
}

export async function getTheme(orgId: string): Promise<OrganizationTheme> {
  const { data, error } = await supabase().from("organizations").select("theme").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente tema: ${error.message}`);
  return isPlainObject(data?.theme) ? validateTheme(data.theme) : {};
}

export async function setTheme(orgId: string, theme: unknown): Promise<OrganizationTheme | null> {
  const value = validateTheme(theme);
  const { data, error } = await supabase()
    .from("organizations")
    .update({ theme: value })
    .eq("id", orgId)
    .select("theme")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke gemme tema: ${error.message}`);
  return data ? (isPlainObject(data.theme) ? validateTheme(data.theme) : {}) : null;
}

// Per-organisation AI-opsætning. Alle felter er valgfrie; manglende felter falder tilbage til platformens defaults.
// tier er kun til visning i admin: "hosted" = vi ejer keyen, "byo" = kunden ejer keyen.
// Modellen er ikke en del af konfigurationen: platformen vælger den pr. opgavetype (services/model-config.ts).
export const AI_TIERS = ["hosted", "byo"] as const;
export const MIN_AI_MAX_TOKENS = 1024;
export const MAX_AI_MAX_TOKENS = 8192;

export interface AiConfig {
  apiKey?: string;
  maxTokens?: number;
  tier?: (typeof AI_TIERS)[number];
}

// "model" accepteres kun tom (ældre klienter sender model: null) og ignoreres.
const AI_CONFIG_FIELDS = new Set(["apiKey", "model", "maxTokens", "tier"]);

// null eller tom streng fjerner et felt; udeladte felter (undefined) beholder den gemte værdi.
export type AiConfigUpdate = { [K in keyof AiConfig]?: AiConfig[K] | null | "" };

export function validateAiConfig(config: unknown): AiConfigUpdate {
  if (!isPlainObject(config)) throw new Error("AI-konfigurationen skal være et objekt.");
  const unknown = Object.keys(config).filter((key) => !AI_CONFIG_FIELDS.has(key));
  if (unknown.length) throw new Error(`Ukendte felter: ${unknown.join(", ")}`);

  const cleaned: AiConfigUpdate = {};
  const { apiKey, model, maxTokens, tier } = config;
  const cleared = (value: unknown) => value === null || value === "";

  if (apiKey !== undefined) {
    if (cleared(apiKey)) cleaned.apiKey = null;
    else if (typeof apiKey !== "string" || !/^sk-ant-[\w-]{10,250}$/.test(apiKey.trim())) throw new Error('apiKey skal være en Anthropic API key ("sk-ant-...").');
    else cleaned.apiKey = apiKey.trim();
  }
  if (model !== undefined && !cleared(model)) throw new Error("Modellen vælges af platformen ud fra opgaven og kan ikke sættes pr. organisation.");
  if (maxTokens !== undefined) {
    if (cleared(maxTokens)) cleaned.maxTokens = null;
    else if (!Number.isInteger(maxTokens) || (maxTokens as number) < MIN_AI_MAX_TOKENS || (maxTokens as number) > MAX_AI_MAX_TOKENS) {
      throw new Error(`maxTokens skal være et heltal mellem ${MIN_AI_MAX_TOKENS} og ${MAX_AI_MAX_TOKENS}.`);
    } else cleaned.maxTokens = maxTokens as number;
  }
  if (tier !== undefined) {
    if (cleared(tier)) cleaned.tier = null;
    else if (!AI_TIERS.includes(tier as AiConfig["tier"] & string)) throw new Error(`tier skal være en af: ${AI_TIERS.join(", ")}.`);
    else cleaned.tier = tier as AiConfig["tier"];
  }
  return cleaned;
}

// Den gemte form: apiKey er krypteret. Ukendte/ugyldige værdier i databasen ignoreres.
function readStoredAiConfig(raw: unknown): AiConfig {
  if (!isPlainObject(raw)) return {};
  const config: AiConfig = {};
  if (typeof raw.apiKey === "string" && raw.apiKey) config.apiKey = raw.apiKey;
  if (Number.isInteger(raw.maxTokens) && (raw.maxTokens as number) >= MIN_AI_MAX_TOKENS && (raw.maxTokens as number) <= MAX_AI_MAX_TOKENS) config.maxTokens = raw.maxTokens as number;
  if (AI_TIERS.includes(raw.tier as AiConfig["tier"] & string)) config.tier = raw.tier as AiConfig["tier"];
  return config;
}

async function getStoredAiConfig(orgId: string): Promise<AiConfig | null> {
  const { data, error } = await supabase().from("organizations").select("ai_config").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente AI-konfiguration: ${error.message}`);
  return data ? readStoredAiConfig(data.ai_config) : null;
}

// Kun chattens max tokens, uden at dekryptere en gemt nøgle (den bruges ikke: services/ai.ts kalder altid på platformens nøgle).
export async function getAiMaxTokens(orgId: string): Promise<number | undefined> {
  return (await getStoredAiConfig(orgId))?.maxTokens;
}

// Returnerer den dekrypterede konfiguration; tomt objekt hvis intet er sat eller organisationen ikke findes.
export async function getAiConfig(orgId: string): Promise<AiConfig> {
  const stored = (await getStoredAiConfig(orgId)) ?? {};
  // En key der ikke kan dekrypteres giver en fejl frem for stille at falde tilbage til platformens key.
  return stored.apiKey ? { ...stored, apiKey: decryptSecret(stored.apiKey) } : stored;
}

// Fletter opdateringen ind i den gemte konfiguration. Returnerer den dekrypterede konfiguration, eller null hvis organisationen ikke findes.
export async function setAiConfig(orgId: string, update: unknown): Promise<AiConfig | null> {
  const changes = validateAiConfig(update);
  const stored = await getStoredAiConfig(orgId);
  if (!stored) return null;

  const next: Record<string, unknown> = { ...stored };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete next[key];
    else next[key] = key === "apiKey" ? encryptSecret(value as string) : value;
  }

  const { data, error } = await supabase()
    .from("organizations")
    .update({ ai_config: next })
    .eq("id", orgId)
    .select("ai_config")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke gemme AI-konfiguration: ${error.message}`);
  if (!data) return null;
  const saved = readStoredAiConfig(data.ai_config);
  return saved.apiKey ? { ...saved, apiKey: decryptSecret(saved.apiKey) } : saved;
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
