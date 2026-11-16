import { createClient as createSupabaseClient, type SupabaseClient } from "@supabase/supabase-js";
import { encryptSecret, readStoredToken, sha256Hex } from "../lib/encryption.js";
import { requireEnv } from "../lib/env.js";
import { logWarning } from "../lib/log.js";

export type Provider = "outlook";

export interface OAuthTokens {
  userId: string;
  provider: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string | null;
  redirectUris: string[];
  clientName: string | null;
}

export interface OAuthCode {
  code: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  expiresAt: Date;
  used: boolean;
}

export interface McpToken {
  token: string;
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: Date;
}

let client: SupabaseClient | undefined;

// Oprettes først ved brug, så serveren kan starte (fx /health) uden Supabase-nøgle.
export function supabase(): SupabaseClient {
  client ??= createSupabaseClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

// Sager og tilbud (customers, projects, quotes, quote_items) ligger i construction-schemaet,
// synkroniserede data fra eksterne systemer i sync-schemaet. Begge skal være eksponeret i Supabase' Data API.
export const constructionDb = () => supabase().schema("construction");
export const syncDb = () => supabase().schema("sync");

// --- OAuth-tokens: krypteres ved skrivning (lib/encryption.ts) ---

// Tokens fra før krypteringen læses som klartekst og krypteres i baggrunden. Opdateringen sker kun, hvis rækken stadig har
// de samme klartekst-værdier, så en samtidig token-fornyelse ikke overskrives. Slack-tokens fornyes aldrig, så uden dette
// ville de blive liggende i klartekst.
export function encryptPlaintextTokens(table: string, match: Record<string, string>, plaintext: Record<string, string>): void {
  if (!Object.keys(plaintext).length) return;
  const values = Object.fromEntries(Object.entries(plaintext).map(([column, value]) => [column, encryptSecret(value)]));
  let query = supabase().from(table).update(values);
  for (const [column, value] of Object.entries({ ...match, ...plaintext })) query = query.eq(column, value);
  void Promise.resolve(query).then(
    ({ error }) => error && logWarning(`Klartekst-tokens i ${table} kunne ikke krypteres`, new Error(error.message)),
    (err: unknown) => logWarning(`Klartekst-tokens i ${table} kunne ikke krypteres`, err),
  );
}

// Læser de krypterede kolonner; klartekst-værdier krypteres i baggrunden.
export function readTokenColumns<K extends string>(table: string, match: Record<string, string>, row: Record<K, string>): Record<K, string> {
  const values = {} as Record<K, string>;
  const plaintext: Record<string, string> = {};
  for (const [column, stored] of Object.entries(row) as [K, string][]) {
    const token = readStoredToken(stored);
    values[column] = token.value;
    if (token.plaintext) plaintext[column] = stored;
  }
  encryptPlaintextTokens(table, match, plaintext);
  return values;
}

// --- Microsoft-tokens (oauth_tokens) ---

export async function getTokens(userId: string, provider: string): Promise<OAuthTokens | null> {
  const { data, error } = await supabase()
    .from("oauth_tokens")
    .select("user_id, provider, access_token, refresh_token, expires_at")
    .eq("user_id", userId)
    .eq("provider", provider)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente tokens: ${error.message}`);
  if (!data) return null;

  const tokens = readTokenColumns(
    "oauth_tokens",
    { user_id: data.user_id, provider: data.provider },
    { access_token: data.access_token as string, refresh_token: data.refresh_token as string },
  );
  return {
    userId: data.user_id,
    provider: data.provider,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: new Date(data.expires_at),
  };
}

export async function upsertTokens(
  userId: string,
  provider: string,
  accessToken: string,
  refreshToken: string,
  expiresAt: Date,
): Promise<void> {
  const { error } = await supabase()
    .from("oauth_tokens")
    .upsert(
      {
        user_id: userId,
        provider,
        access_token: encryptSecret(accessToken),
        refresh_token: encryptSecret(refreshToken),
        expires_at: expiresAt.toISOString(),
      },
      { onConflict: "user_id,provider" },
    );

  if (error) throw new Error(`Kunne ikke gemme tokens: ${error.message}`);
}

// --- OAuth-klienter (oauth_clients) ---

export async function createClient(oauthClient: OAuthClient): Promise<void> {
  const { error } = await supabase().from("oauth_clients").insert({
    client_id: oauthClient.clientId,
    client_secret: oauthClient.clientSecret,
    redirect_uris: oauthClient.redirectUris,
    client_name: oauthClient.clientName,
  });

  if (error) throw new Error(`Kunne ikke oprette klient: ${error.message}`);
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  const { data, error } = await supabase()
    .from("oauth_clients")
    .select("client_id, client_secret, redirect_uris, client_name")
    .eq("client_id", clientId)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente klient: ${error.message}`);
  if (!data) return null;

  return {
    clientId: data.client_id,
    clientSecret: data.client_secret,
    redirectUris: data.redirect_uris ?? [],
    clientName: data.client_name,
  };
}

// --- Authorization codes (oauth_codes) ---

export async function createCode(code: Omit<OAuthCode, "used">): Promise<void> {
  const { error } = await supabase().from("oauth_codes").insert({
    code: code.code,
    client_id: code.clientId,
    user_id: code.userId,
    redirect_uri: code.redirectUri,
    code_challenge: code.codeChallenge,
    code_challenge_method: code.codeChallengeMethod,
    expires_at: code.expiresAt.toISOString(),
    used: false,
  });

  if (error) throw new Error(`Kunne ikke gemme auth code: ${error.message}`);
}

export async function getCode(code: string): Promise<OAuthCode | null> {
  const { data, error } = await supabase()
    .from("oauth_codes")
    .select("code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at, used")
    .eq("code", code)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente auth code: ${error.message}`);
  if (!data) return null;

  return {
    code: data.code,
    clientId: data.client_id,
    userId: data.user_id,
    redirectUri: data.redirect_uri,
    codeChallenge: data.code_challenge,
    codeChallengeMethod: data.code_challenge_method,
    expiresAt: new Date(data.expires_at),
    used: data.used === true,
  };
}

// Atomisk: returnerer kun true for den første, der markerer koden – beskytter mod dobbelt indløsning.
export async function markCodeUsed(code: string): Promise<boolean> {
  const { data, error } = await supabase()
    .from("oauth_codes")
    .update({ used: true })
    .eq("code", code)
    .not("used", "is", true)
    .select("code");

  if (error) throw new Error(`Kunne ikke markere auth code som brugt: ${error.message}`);
  return (data ?? []).length > 0;
}

// --- MCP-login med magic link (oauth_pending) ---

// Claudes oprindelige /oauth/authorize-parametre, som skal bruges når auth code udstedes.
export interface OAuthParams {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope?: string;
}

export interface OAuthPending {
  email: string;
  params: OAuthParams;
}

function toOAuthPending(row: { email: string; oauth_params: OAuthParams } | undefined): OAuthPending | null {
  return row ? { email: row.email, params: row.oauth_params } : null;
}

// tokenHash: kun en hash gemmes, som i magic_links.
export async function createOAuthPending(tokenHash: string, email: string, params: OAuthParams, expiresAt: Date): Promise<void> {
  const { error } = await supabase().from("oauth_pending").insert({
    token: tokenHash,
    email,
    oauth_params: params,
    used: false,
    expires_at: expiresAt.toISOString(),
  });

  if (error) throw new Error(`Kunne ikke gemme OAuth-anmodning: ${error.message}`);
}

// Atomisk: kun den første, der bruger magic linket, får rækken. Udløbet forlænges, så brugeren
// har tid til at forbinde services bagefter.
export async function consumeOAuthPending(tokenHash: string, newExpiresAt: Date): Promise<OAuthPending | null> {
  const { data, error } = await supabase()
    .from("oauth_pending")
    .update({ used: true, expires_at: newExpiresAt.toISOString() })
    .eq("token", tokenHash)
    .not("used", "is", true)
    .gt("expires_at", new Date().toISOString())
    .select("email, oauth_params");

  if (error) throw new Error(`Kunne ikke verificere login-link: ${error.message}`);
  return toOAuthPending(data?.[0]);
}

// Kun allerede brugte (dvs. indloggede) anmodninger kan bruges på connection-siden.
export async function getOAuthPending(tokenHash: string): Promise<OAuthPending | null> {
  const { data, error } = await supabase()
    .from("oauth_pending")
    .select("email, oauth_params")
    .eq("token", tokenHash)
    .eq("used", true)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente OAuth-anmodning: ${error.message}`);
  return toOAuthPending(data ?? undefined);
}

// Atomisk afslutning: kun ét kald får rækken, så der udstedes højst én auth code pr. login.
export async function deleteOAuthPending(tokenHash: string): Promise<OAuthPending | null> {
  const { data, error } = await supabase()
    .from("oauth_pending")
    .delete()
    .eq("token", tokenHash)
    .eq("used", true)
    .gt("expires_at", new Date().toISOString())
    .select("email, oauth_params");

  if (error) throw new Error(`Kunne ikke afslutte OAuth-anmodning: ${error.message}`);
  return toOAuthPending(data?.[0]);
}

// --- Vores egne tokens (mcp_tokens) ---
// Kolonnen token gemmer SHA-256-hashen af tokenet (de skal kun sammenlignes), så et læk af tabellen ikke giver adgang.
// Rækker fra før hashingen har tokenet i klartekst (en UUID); de findes stadig, indtil scripts/re-encrypt-config.ts har
// hashet dem. Kalderne ser altid det rå token: McpToken.token er det token, der blev slået op.

// Klartekst-opslaget gælder kun det gamle tokenformat (UUID). Ellers kunne en lækket hash selv bruges som token, fordi
// den står ordret i kolonnen; en hash (64 hex-tegn) er aldrig en UUID.
const LEGACY_MCP_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mcpTokenKeys = (token: string) => (LEGACY_MCP_TOKEN.test(token) ? [sha256Hex(token), token] : [sha256Hex(token)]);

export async function createMcpToken(token: McpToken): Promise<void> {
  const { error } = await supabase().from("mcp_tokens").insert({
    token: sha256Hex(token.token),
    client_id: token.clientId,
    user_id: token.userId,
    scopes: token.scopes,
    expires_at: token.expiresAt.toISOString(),
  });

  if (error) throw new Error(`Kunne ikke gemme MCP-token: ${error.message}`);
}

export async function getMcpToken(token: string): Promise<McpToken | null> {
  const { data, error } = await supabase()
    .from("mcp_tokens")
    .select("client_id, user_id, scopes, expires_at")
    .in("token", mcpTokenKeys(token))
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente MCP-token: ${error.message}`);
  if (!data) return null;

  return {
    token,
    clientId: data.client_id,
    userId: data.user_id,
    scopes: data.scopes ?? [],
    expiresAt: new Date(data.expires_at),
  };
}

// Returnerer true hvis tokenet fandtes – bruges til atomisk rotation af refresh tokens.
export async function deleteMcpToken(token: string): Promise<boolean> {
  const { data, error } = await supabase()
    .from("mcp_tokens")
    .delete()
    .in("token", mcpTokenKeys(token))
    .select("token");

  if (error) throw new Error(`Kunne ikke slette MCP-token: ${error.message}`);
  return (data ?? []).length > 0;
}

// --- SQL Server-forbindelser (sql_connections) ---

// password er krypteret (se connectors/sql/connection.ts); denne fil ser kun ciphertext.
export interface SqlConnectionRow {
  userId: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  encrypt: boolean;
}

export async function getSqlConnection(userId: string): Promise<SqlConnectionRow | null> {
  const { data, error } = await supabase()
    .from("sql_connections")
    .select("user_id, host, port, database, username, password, encrypt")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente SQL-forbindelse: ${error.message}`);
  if (!data) return null;

  return {
    userId: data.user_id,
    host: data.host,
    port: data.port ?? 1433,
    database: data.database,
    username: data.username,
    password: data.password,
    encrypt: data.encrypt !== false,
  };
}

export async function upsertSqlConnection(row: SqlConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("sql_connections")
    .upsert(
      {
        user_id: row.userId,
        host: row.host,
        port: row.port,
        database: row.database,
        username: row.username,
        password: row.password,
        encrypt: row.encrypt,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" },
    );

  if (error) throw new Error(`Kunne ikke gemme SQL-forbindelse: ${error.message}`);
}

export async function deleteSqlConnection(userId: string): Promise<boolean> {
  const { data, error } = await supabase()
    .from("sql_connections")
    .delete()
    .eq("user_id", userId)
    .select("user_id");

  if (error) throw new Error(`Kunne ikke slette SQL-forbindelse: ${error.message}`);
  return (data ?? []).length > 0;
}

// --- e-conomic-forbindelser (economic_connections) ---

// Tokens er krypteret (se connectors/economic/auth.ts); denne fil ser kun ciphertext.
export interface EconomicConnectionRow {
  userId: string;
  appSecretToken: string;
  agreementGrantToken: string;
  companyName: string | null;
}

export async function getEconomicConnection(userId: string): Promise<EconomicConnectionRow | null> {
  const { data, error } = await supabase()
    .from("economic_connections")
    .select("user_id, app_secret_token, agreement_grant_token, company_name")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente e-conomic-forbindelse: ${error.message}`);
  if (!data) return null;

  return {
    userId: data.user_id,
    appSecretToken: data.app_secret_token,
    agreementGrantToken: data.agreement_grant_token,
    companyName: data.company_name,
  };
}

export async function upsertEconomicConnection(row: EconomicConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("economic_connections")
    .upsert(
      {
        user_id: row.userId,
        app_secret_token: row.appSecretToken,
        agreement_grant_token: row.agreementGrantToken,
        company_name: row.companyName,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" },
    );

  if (error) throw new Error(`Kunne ikke gemme e-conomic-forbindelse: ${error.message}`);
}

export async function deleteEconomicConnection(userId: string): Promise<boolean> {
  const { data, error } = await supabase()
    .from("economic_connections")
    .delete()
    .eq("user_id", userId)
    .select("user_id");

  if (error) throw new Error(`Kunne ikke slette e-conomic-forbindelse: ${error.message}`);
  return (data ?? []).length > 0;
}

// --- Dinero-forbindelser (dinero_connections) ---

// API-nøglen er krypteret (se connectors/dinero/auth.ts); denne fil ser kun ciphertext.
export interface DineroConnectionRow {
  userId: string;
  apiKey: string;
  organizationId: string;
  organizationName: string | null;
}

export async function getDineroConnection(userId: string): Promise<DineroConnectionRow | null> {
  const { data, error } = await supabase()
    .from("dinero_connections")
    .select("user_id, api_key, organization_id, organization_name")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente Dinero-forbindelse: ${error.message}`);
  if (!data) return null;
  return { userId: data.user_id, apiKey: data.api_key, organizationId: data.organization_id, organizationName: data.organization_name };
}

export async function upsertDineroConnection(row: DineroConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("dinero_connections")
    .upsert(
      {
        user_id: row.userId,
        api_key: row.apiKey,
        organization_id: row.organizationId,
        organization_name: row.organizationName,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" },
    );

  if (error) throw new Error(`Kunne ikke gemme Dinero-forbindelse: ${error.message}`);
}

// --- Regnskabssystemer pr. organisation (til sync-jobbene) ---

// Connectors, hvis data synkroniseres til sync-schemaet.
export type SyncConnector = "dinero" | "economic";
const CONNECTION_TABLES: Record<SyncConnector, string> = { dinero: "dinero_connections", economic: "economic_connections" };

// Brugere tæller med, medmindre de er deaktiveret (active er nullable; null = aktiv, som i db/users.ts).
async function activeOrgUserEmails(orgId: string): Promise<string[]> {
  const { data, error } = await supabase().from("users").select("email").eq("org_id", orgId).or("active.is.null,active.eq.true");
  if (error) throw new Error(`Kunne ikke hente organisationens brugere: ${error.message}`);
  return (data ?? []).map((row) => row.email as string);
}

// Organisationen er aktiv og har slået connectoren til (samme regel som for brugernes egne tools).
async function orgAllowsConnector(orgId: string, connector: SyncConnector): Promise<boolean> {
  const { data, error } = await supabase().from("organizations").select("active, enabled_personal_connectors").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente organisation: ${error.message}`);
  return Boolean(data && data.active !== false && ((data.enabled_personal_connectors ?? []) as string[]).includes(connector));
}

// Organisationens Dinero-forbindelse: den senest opdaterede blandt organisationens aktive brugeres forbindelser.
// null, hvis orgen er inaktiv, ikke har Dinero slået til, eller ingen aktiv bruger har forbundet Dinero.
// Nøglen kan kun hentes via en bruger i netop denne organisation. otherDineroOrganizations > 0 betyder,
// at brugerne har forbundet forskellige Dinero-organisationer; kun den nyeste synkroniseres.
export async function getOrgDineroConnection(orgId: string): Promise<(DineroConnectionRow & { otherDineroOrganizations: number }) | null> {
  if (!(await orgAllowsConnector(orgId, "dinero"))) return null;
  const emails = await activeOrgUserEmails(orgId);
  if (!emails.length) return null;
  const { data, error } = await supabase()
    .from("dinero_connections")
    .select("user_id, api_key, organization_id, organization_name")
    .in("user_id", emails)
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`Kunne ikke hente Dinero-forbindelse: ${error.message}`);
  const [latest, ...rest] = data ?? [];
  if (!latest) return null;
  return {
    userId: latest.user_id,
    apiKey: latest.api_key,
    organizationId: latest.organization_id,
    organizationName: latest.organization_name,
    otherDineroOrganizations: new Set(rest.map((row) => row.organization_id).filter((id) => id !== latest.organization_id)).size,
  };
}

// Organisationer, der har mindst én aktiv bruger med en forbindelse til connectoren, og som har connectoren slået til.
export async function listOrgIdsWithConnection(connector: SyncConnector): Promise<string[]> {
  const { data: connections, error } = await supabase().from(CONNECTION_TABLES[connector]).select("user_id");
  if (error) throw new Error(`Kunne ikke hente ${connector}-forbindelser: ${error.message}`);
  const emails = [...new Set((connections ?? []).map((row) => row.user_id as string))];
  if (!emails.length) return [];
  const { data: users, error: usersError } = await supabase()
    .from("users")
    .select("org_id")
    .in("email", emails)
    .not("org_id", "is", null)
    .or("active.is.null,active.eq.true");
  if (usersError) throw new Error(`Kunne ikke hente brugere: ${usersError.message}`);
  const orgIds = [...new Set((users ?? []).map((row) => row.org_id as string))];
  if (!orgIds.length) return [];
  const { data: orgs, error: orgsError } = await supabase()
    .from("organizations")
    .select("id")
    .in("id", orgIds)
    .eq("active", true)
    .contains("enabled_personal_connectors", [connector])
    .order("created_at", { ascending: true });
  if (orgsError) throw new Error(`Kunne ikke hente organisationer: ${orgsError.message}`);
  return (orgs ?? []).map((row) => row.id as string);
}

// Organisationens e-conomic-forbindelse efter samme regel som getOrgDineroConnection: den senest opdaterede blandt
// organisationens aktive brugeres forbindelser, kun med e-conomic slået til. otherAgreements > 0 betyder, at brugerne
// har forbundet forskellige e-conomic-aftaler (målt på firmanavn); kun den nyeste synkroniseres.
export async function getOrgEconomicConnection(orgId: string): Promise<(EconomicConnectionRow & { otherAgreements: number }) | null> {
  if (!(await orgAllowsConnector(orgId, "economic"))) return null;
  const emails = await activeOrgUserEmails(orgId);
  if (!emails.length) return null;
  const { data, error } = await supabase()
    .from("economic_connections")
    .select("user_id, app_secret_token, agreement_grant_token, company_name")
    .in("user_id", emails)
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`Kunne ikke hente e-conomic-forbindelse: ${error.message}`);
  const [latest, ...rest] = data ?? [];
  if (!latest) return null;
  return {
    userId: latest.user_id,
    appSecretToken: latest.app_secret_token,
    agreementGrantToken: latest.agreement_grant_token,
    companyName: latest.company_name,
    otherAgreements: new Set(rest.map((row) => row.company_name).filter((name) => name !== latest.company_name)).size,
  };
}

// --- Slack user tokens (slack_tokens) ---

// accessToken er i klartekst her; krypteringen sker i upsert/get.
export interface SlackTokenRow {
  userId: string;
  teamId: string;
  teamName: string | null;
  accessToken: string;
}

// En bruger kan have flere workspaces (unik på user_id + team_id); den senest forbundne bruges.
export async function getLatestSlackToken(userId: string): Promise<SlackTokenRow | null> {
  const { data, error } = await supabase()
    .from("slack_tokens")
    .select("user_id, team_id, team_name, access_token")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`Kunne ikke hente Slack-token: ${error.message}`);
  if (!data) return null;

  const { access_token } = readTokenColumns(
    "slack_tokens",
    { user_id: data.user_id, team_id: data.team_id },
    { access_token: data.access_token as string },
  );
  return { userId: data.user_id, teamId: data.team_id, teamName: data.team_name, accessToken: access_token };
}

export async function upsertSlackToken(row: SlackTokenRow): Promise<void> {
  const { error } = await supabase()
    .from("slack_tokens")
    .upsert(
      {
        user_id: row.userId,
        team_id: row.teamId,
        team_name: row.teamName,
        access_token: encryptSecret(row.accessToken),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,team_id" },
    );

  if (error) throw new Error(`Kunne ikke gemme Slack-token: ${error.message}`);
}

// --- Indbakke-agenten (jobs/inbox-scan.ts) ---

export interface OutlookMailbox {
  orgId: string;
  // Brugerens email, som i oauth_tokens.user_id.
  userId: string;
}

// Postkasser, der skal scannes: aktive brugere med en Outlook-forbindelse i aktive organisationer, der har Outlook slået til.
export async function listOutlookMailboxes(): Promise<OutlookMailbox[]> {
  const { data: tokens, error } = await supabase().from("oauth_tokens").select("user_id").eq("provider", "outlook");
  if (error) throw new Error(`Kunne ikke hente Outlook-forbindelser: ${error.message}`);
  const emails = [...new Set((tokens ?? []).map((row) => row.user_id as string))];
  if (!emails.length) return [];
  const { data: users, error: usersError } = await supabase()
    .from("users")
    .select("email, org_id")
    .in("email", emails)
    .not("org_id", "is", null)
    .or("active.is.null,active.eq.true");
  if (usersError) throw new Error(`Kunne ikke hente brugere: ${usersError.message}`);
  const orgIds = [...new Set((users ?? []).map((row) => row.org_id as string))];
  if (!orgIds.length) return [];
  const { data: orgs, error: orgsError } = await supabase()
    .from("organizations")
    .select("id")
    .in("id", orgIds)
    .eq("active", true)
    .contains("enabled_personal_connectors", ["outlook"]);
  if (orgsError) throw new Error(`Kunne ikke hente organisationer: ${orgsError.message}`);
  const allowed = new Set((orgs ?? []).map((row) => row.id as string));
  return (users ?? [])
    .filter((row) => allowed.has(row.org_id as string))
    .map((row) => ({ orgId: row.org_id as string, userId: row.email as string }));
}
