import { supabase } from "./supabase.js";

// Audit-log over skrivende handlinger (fakturaer, rykkere, mails osv.) som juridisk dokumentation.
// Fejl her må aldrig blokere eller ses af brugeren: handlingen er allerede udført, når der logges.

export interface AuditEntry {
  org_id?: string | null;
  user_id: string;
  connector: string;
  action: string;
  tool_name: string;
  description?: string;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  confirmed?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AuditRow extends AuditEntry {
  id: string;
  created_at: string;
}

export async function logAudit(entry: AuditEntry): Promise<void> {
  try {
    const { error } = await supabase().from("audit_log").insert(entry);
    if (error) console.error("Audit log fejl:", error.message);
  } catch (err) {
    console.error("Audit log fejl:", err);
  }
}

export async function listAuditEntries(userId: string, since: Date, connector?: string, limit = 100): Promise<AuditRow[]> {
  let query = supabase()
    .from("audit_log")
    .select("id, created_at, org_id, user_id, connector, action, tool_name, description, input, output, confirmed, metadata")
    .eq("user_id", userId)
    .gte("created_at", since.toISOString());
  if (connector) query = query.eq("connector", connector);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(`Kunne ikke hente audit-loggen: ${error.message}`);
  return (data ?? []) as AuditRow[];
}

// Organisationens poster for de givne handlinger, nyeste først (agent-siden).
export async function listOrgAuditEntries(orgId: string, actions: string[], since: Date, limit = 100): Promise<AuditRow[]> {
  if (!actions.length) return [];
  const { data, error } = await supabase()
    .from("audit_log")
    .select("id, created_at, org_id, user_id, connector, action, tool_name, description, input, output, confirmed, metadata")
    .eq("org_id", orgId)
    .in("action", actions)
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Kunne ikke hente audit-loggen: ${error.message}`);
  return (data ?? []) as AuditRow[];
}

// --- Sanitering: credentials fjernes, lange strenge afkortes ---

const SECRET_KEYS = ["password", "token", "secret", "access_token", "refresh_token", "api_key", "cookie"];
const MAX_STRING_CHARS = 2000;
const MAX_DEPTH = 10;

// "accessToken", "X-Api-Key" og "agreementGrantToken" fanges også: nøglen normaliseres før sammenligning.
function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, "");
  return SECRET_KEYS.some((secret) => normalized.includes(secret.replace(/_/g, "")));
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRING_CHARS ? `${value.slice(0, MAX_STRING_CHARS)}… [afkortet, ${value.length} tegn]` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[for dybt indlejret]";
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!isSecretKey(key)) copy[key] = sanitizeValue(child, depth + 1);
  }
  return copy;
}

// Returnerer en ny kopi; originalen ændres ikke.
export function sanitizeForAudit<T>(obj: T): T {
  return sanitizeValue(obj, 0) as T;
}
