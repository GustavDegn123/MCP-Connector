import { supabase } from "./supabase.js";

export type Role = "admin" | "user";

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: Role;
  active: boolean;
  invitedBy: string | null;
  createdAt: Date | null;
  lastLoginAt: Date | null;
}

export interface ConnectorStatus {
  outlook: boolean;
  slack: { connected: boolean; teamName: string | null };
  sql: boolean;
}

const USER_COLUMNS = "id, email, display_name, role, active, invited_by, created_at, last_login_at";

function toUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role === "admin" ? "admin" : "user",
    active: row.active !== false,
    invitedBy: row.invited_by,
    createdAt: row.created_at ? new Date(row.created_at) : null,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
  };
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

export async function createUser(email: string, displayName: string | null, role: Role, invitedBy?: string): Promise<User> {
  const { data, error } = await supabase()
    .from("users")
    .insert({ email: normalizeEmail(email), display_name: displayName, role, invited_by: invitedBy ?? null, active: true })
    .select(USER_COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke oprette bruger: ${error.message}`);
  return toUser(data);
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

// Tre opslag i alt (ét pr. tabel) uanset antal brugere.
export async function getConnectorStatus(emails: string[]): Promise<Map<string, ConnectorStatus>> {
  const status = new Map<string, ConnectorStatus>(
    emails.map((email) => [email, { outlook: false, slack: { connected: false, teamName: null }, sql: false }]),
  );
  if (emails.length === 0) return status;

  const [outlook, slack, sql] = await Promise.all([
    supabase().from("oauth_tokens").select("user_id").eq("provider", "outlook").in("user_id", emails),
    supabase().from("slack_tokens").select("user_id, team_name, updated_at").in("user_id", emails).order("updated_at", { ascending: true }),
    supabase().from("sql_connections").select("user_id").in("user_id", emails),
  ]);
  for (const result of [outlook, slack, sql]) {
    if (result.error) throw new Error(`Kunne ikke hente forbindelser: ${result.error.message}`);
  }

  for (const row of outlook.data ?? []) status.get(row.user_id)!.outlook = true;
  // Sorteret stigende, så den senest forbundne Slack-workspace vinder (samme som getLatestSlackToken).
  for (const row of slack.data ?? []) status.get(row.user_id)!.slack = { connected: true, teamName: row.team_name };
  for (const row of sql.data ?? []) status.get(row.user_id)!.sql = true;
  return status;
}
