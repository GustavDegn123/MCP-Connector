import type { PersonalConnector } from "./organizations.js";
import { supabase } from "./supabase.js";
import { normalizeEmail } from "./users.js";

// Personlige forbindelser pr. connector. user_id er brugerens email i alle token-tabellerne.
// Dinero har ingen tabel: den bruger én fælles virksomhedskonto fra env.
const TABLES: Record<Exclude<PersonalConnector, "dinero">, { table: string; provider?: string }> = {
  outlook: { table: "oauth_tokens", provider: "outlook" },
  slack: { table: "slack_tokens" },
  google: { table: "google_tokens" },
  github: { table: "github_tokens" },
  economic: { table: "economic_connections" },
  resights: { table: "resights_connections" },
};

export type ConnectedAt = Partial<Record<PersonalConnector, string>>;

// Hvornår hver forbindelse blev oprettet (created_at; updated_at ændres ved hver token-fornyelse).
// Slack kan have flere workspaces; den senest opdaterede vinder, som i getConnectorStatus.
export async function getConnectedAt(email: string): Promise<ConnectedAt> {
  const userId = normalizeEmail(email);
  const entries = await Promise.all(
    (Object.entries(TABLES) as [keyof typeof TABLES, (typeof TABLES)[keyof typeof TABLES]][]).map(async ([connector, { table, provider }]) => {
      let query = supabase().from(table).select("created_at, updated_at").eq("user_id", userId);
      if (provider) query = query.eq("provider", provider);
      const { data, error } = await query.order("updated_at", { ascending: false }).limit(1);
      if (error) throw new Error(`Kunne ikke hente ${connector}-forbindelse: ${error.message}`);
      const row = data?.[0];
      return [connector, row?.created_at ?? null] as const;
    }),
  );
  return Object.fromEntries(entries.filter(([, date]) => date)) as ConnectedAt;
}

// Sletter brugerens tokens for connectoren (alle Slack-workspaces). Returnerer om der var noget at slette.
export async function deletePersonalConnection(email: string, connector: PersonalConnector): Promise<boolean> {
  if (connector === "dinero") return false;
  const { table, provider } = TABLES[connector];
  let query = supabase().from(table).delete().eq("user_id", normalizeEmail(email));
  if (provider) query = query.eq("provider", provider);
  const { data, error } = await query.select("user_id");
  if (error) throw new Error(`Kunne ikke afbryde ${connector}: ${error.message}`);
  return (data ?? []).length > 0;
}
