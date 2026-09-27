import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import sql from "mssql";
import { requireEnv } from "./env.js";
import { getSqlConnection } from "./supabase.js";

export const MAX_ROWS = 100;
export const NOT_CONFIGURED = "Ingen SQL Server-forbindelse konfigureret. Kontakt administrator.";
const REQUEST_TIMEOUT_MS = 30_000;
const CONNECTION_TIMEOUT_MS = 15_000;
const MAX_CELL_LENGTH = 200;

export interface SqlConnectionConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  encrypt: boolean;
}

// --- Kryptering af gemte passwords (AES-256-GCM) ---

function encryptionKey(): Buffer {
  return createHash("sha256").update(requireEnv("SQL_ENCRYPTION_KEY")).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(":");
}

function decryptSecret(stored: string): string {
  const [version, iv, tag, data] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Gemt SQL-password har ukendt format");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

// --- Forbindelser ---

export async function getConnectionConfig(userId: string): Promise<SqlConnectionConfig | null> {
  const row = await getSqlConnection(userId);
  if (!row) return null;
  return {
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
    password: decryptSecret(row.password),
    encrypt: row.encrypt,
  };
}

// Egen pool pr. kald: sql.connect() deler én global pool, som ville blande brugeres forbindelser sammen.
async function withPool<T>(config: SqlConnectionConfig, fn: (pool: sql.ConnectionPool) => Promise<T>): Promise<T> {
  const pool = new sql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.username,
    password: config.password,
    options: { encrypt: config.encrypt, trustServerCertificate: true },
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    pool: { min: 0, max: 1 },
  });
  await pool.connect();
  try {
    return await fn(pool);
  } finally {
    await pool.close().catch(() => {});
  }
}

// Kører én eller flere forespørgsler for brugeren; returnerer NOT_CONFIGURED hvis der ikke er en forbindelse.
export async function withUserPool(userId: string, fn: (pool: sql.ConnectionPool) => Promise<string>): Promise<string> {
  const config = await getConnectionConfig(userId);
  if (!config) return NOT_CONFIGURED;
  return withPool(config, fn);
}

export async function testConnectionConfig(config: SqlConnectionConfig): Promise<{ success: boolean; message: string }> {
  try {
    await withPool(config, (pool) => pool.request().query("SELECT 1 AS test"));
    return { success: true, message: `Forbundet til ${config.database} på ${config.host}` };
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function testConnection(userId: string): Promise<{ success: boolean; message: string }> {
  const config = await getConnectionConfig(userId);
  if (!config) return { success: false, message: NOT_CONFIGURED };
  return testConnectionConfig(config);
}

// --- Read-only-validering ---

// Ordgrænser, så kolonner som created_at eller is_deleted ikke afvises. SELECT INTO og OPENROWSET m.fl. kan skrive
// eller nå andre servere, så de er også blokeret.
const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|drop|alter|create|truncate|exec|execute|merge|grant|revoke|deny|into|openrowset|opendatasource|openquery|openxml|bulk|waitfor|dbcc|shutdown|reconfigure|kill|backup|restore|use|declare|set)\b|\b(?:sp|xp)_/i;

export function validateReadOnlyQuery(query: string): string {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();

  if (!/^(select|with)\b/.test(lower)) {
    throw new Error("Kun SELECT-forespørgsler (evt. med WITH/CTE) er tilladt.");
  }
  if (lower.includes(";")) throw new Error("Semikolon er ikke tilladt – kun én forespørgsel ad gangen.");
  if (lower.includes("--") || lower.includes("/*")) throw new Error("Kommentarer (-- og /* */) er ikke tilladt.");

  const match = lower.match(FORBIDDEN_KEYWORDS);
  if (match) throw new Error(`Forespørgslen indeholder et ikke-tilladt nøgleord: ${match[0].toUpperCase()}`);

  return trimmed;
}

// --- Formatering ---

function formatCell(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) text = "NULL";
  else if (value instanceof Date) text = value.toISOString();
  else if (Buffer.isBuffer(value)) text = `<binær, ${value.length} bytes>`;
  else if (typeof value === "object") text = JSON.stringify(value);
  else text = String(value);

  if (text.length > MAX_CELL_LENGTH) text = `${text.slice(0, MAX_CELL_LENGTH)}…`;
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

// Markdown-tabel; kolonnerækkefølgen tages fra resultatets metadata, så den også virker med 0 rækker.
export function formatTable(result: sql.IResult<Record<string, unknown>>, { truncated = false } = {}): string {
  const rows = result.recordset ?? [];
  const columns = Object.values(result.recordset?.columns ?? {})
    .sort((a, b) => a.index - b.index)
    .map((c) => c.name);
  if (columns.length === 0) return "Forespørgslen returnerede ingen kolonner.";

  const lines = [
    `| ${columns.map((c) => formatCell(c || "(uden navn)")).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((c) => formatCell(row[c])).join(" | ")} |`),
  ];
  const summary = truncated
    ? `${rows.length} rækker vist (resultatet er afkortet til max ${MAX_ROWS}).`
    : `${rows.length} ${rows.length === 1 ? "række" : "rækker"}.`;
  return `${lines.join("\n")}\n\n${summary}`;
}

// --- Read-only forespørgsler ---

export async function executeReadOnlyQuery(userId: string, query: string): Promise<string> {
  const safeQuery = validateReadOnlyQuery(query);

  return withUserPool(userId, async (pool) => {
    // Ekstra sikring ud over valideringen: alt kører i en transaktion, der altid rulles tilbage.
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // SET ROWCOUNT begrænser rækkerne uden at omskrive brugerens SQL (virker også med CTE'er og DISTINCT).
      // Én række ekstra fortæller, om resultatet blev afkortet.
      const result = await transaction.request().query(`SET ROWCOUNT ${MAX_ROWS + 1};\n${safeQuery}`);
      const truncated = (result.recordset?.length ?? 0) > MAX_ROWS;
      if (truncated) result.recordset.splice(MAX_ROWS);
      return formatTable(result, { truncated });
    } finally {
      await transaction.rollback().catch(() => {});
    }
  });
}
