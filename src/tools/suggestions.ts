import type { PersonalConnector } from "../db/organizations.js";
import { enabledPersonalConnectors, getConnectorStatus, getUserByEmail, hasAccess } from "../db/users.js";

// Foreslåede spørgsmål pr. connector. Tilføj en nøgle her, når en ny connector kommer til.
// "cross" bruges, når der er mindst to systemer. Der er bevidst ingen generiske standardforslag.
export const SUGGESTIONS: Record<PersonalConnector | "sql" | "cross", string[]> = {
  outlook: ["Hvad har jeg i kalenderen i morgen?", "Opsummér mine ulæste mails fra kunder og underentreprenører"],
  google: ["Hvad har jeg i Google Kalender i morgen?", "Opsummér mine seneste mails i Gmail"],
  slack: ["Hvad er der sket i mine Slack-kanaler i dag?"],
  economic: ["Hvilke fakturaer er forfaldne?", "Hvem er vores største kunder i år?"],
  dinero: ["Vis saldobalancen for i år", "Hvilke fakturaer er forfaldne i Dinero?"],
  eregnskab: ["Hvilke aftaler er i gang i e-Regnskab?", "Hvor mange tilbud har vi vundet i år?"],
  ordrestyring: ["Giv mig et overblik over vores sager i Ordrestyring", "Hvilke fakturaer er forfaldne i Ordrestyring?"],
  minuba: ["Hvor meget ekstraarbejde har vi registreret i Minuba?", "Hvilke Minuba-ordrer er ikke faktureret endnu?"],
  sql: ["Hvilke tabeller er der i databasen?"],
  cross: ["Find alt vi har om vores største kunde", "Hvilke kunder har forfaldne fakturaer, og hvad har vi skrevet med dem?"],
};

export interface SuggestedQuestion {
  text: string;
  connector: string;
}

const MAX_SUGGESTIONS = 4;

type SuggestionConnector = PersonalConnector | "sql";

// Forbundne systemer, som brugerens organisation også tillader (det samme som tools faktisk kan bruge).
export async function activeConnectors(userId: string): Promise<SuggestionConnector[]> {
  return (await connectorState(userId)).connected;
}

// connected: hvad brugeren har forbundet; available: hvad organisationen har sat op (slået til eller delt SQL).
async function connectorState(userId: string): Promise<{ connected: SuggestionConnector[]; available: SuggestionConnector[] }> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return { connected: [], available: [] };
  const enabled = enabledPersonalConnectors(user);
  const status = (await getConnectorStatus([user.email])).get(user.email);
  if (!status) return { connected: [], available: enabled };
  const connected: Record<PersonalConnector, boolean> = {
    outlook: status.outlook,
    google: status.google.connected,
    slack: status.slack.connected,
    economic: status.economic.connected,
    dinero: status.dinero.connected,
    eregnskab: status.eregnskab.connected,
    ordrestyring: status.ordrestyring.connected,
    minuba: status.minuba.connected,
  };
  const active: SuggestionConnector[] = enabled.filter((c) => connected[c]);
  if (status.sql.personal || status.sql.shared) active.push("sql");
  return { connected: active, available: status.sql.shared ? [...enabled, "sql"] : enabled };
}

// Forretningssystemerne først, så forslagene matcher det, platformen typisk bruges til; Google efter Microsoft,
// så to næsten ens kalenderforslag ikke fylder, når begge er slået til.
const PRIORITY: string[] = ["economic", "dinero", "eregnskab", "ordrestyring", "minuba", "outlook", "sql", "slack", "google"];

// Ét forslag fra hver connector på skift (i prioriteret rækkefølge) og et spørgsmål på tværs ved flere systemer.
export function pickSuggestions(connectors: string[]): SuggestedQuestion[] {
  const keys = connectors
    .filter((c): c is keyof typeof SUGGESTIONS => c in SUGGESTIONS && c !== "cross")
    .sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b));
  const picked: SuggestedQuestion[] = [];
  // "cross-system" er tool-gruppens nøgle, så forslaget får samme ikon som kilden "Søgning på tværs".
  if (keys.length >= 2) picked.push({ text: SUGGESTIONS.cross[0], connector: "cross-system" });
  for (let round = 0; picked.length < MAX_SUGGESTIONS && keys.some((k) => SUGGESTIONS[k][round]); round++) {
    for (const key of keys) {
      const text = SUGGESTIONS[key][round];
      if (text && picked.length < MAX_SUGGESTIONS) picked.push({ text, connector: key });
    }
  }
  return picked;
}

// Fra brugerens forbundne systemer; har brugeren intet forbundet, fra det organisationen har sat op
// (et klik fører så til at forbinde systemet). Tom liste, hvis der intet er.
export async function suggestedQuestions(userId: string): Promise<SuggestedQuestion[]> {
  const { connected, available } = await connectorState(userId);
  return pickSuggestions(connected.length ? connected : available);
}
