import type { PersonalConnector } from "../db/organizations.js";
import { enabledPersonalConnectors, getConnectorStatus, getUserByEmail, hasAccess } from "../db/users.js";

// Foreslåede spørgsmål pr. connector. Tilføj en nøgle her, når en ny connector kommer til.
// "cross" bruges, når brugeren har mindst to systemer forbundet; "web" når intet er forbundet.
export const SUGGESTIONS: Record<PersonalConnector | "sql" | "cross" | "web", string[]> = {
  outlook: ["Hvad har jeg i kalenderen i morgen?", "Opsummér mine ulæste mails fra i dag"],
  google: ["Hvad har jeg i Google Kalender i morgen?", "Opsummér mine seneste mails i Gmail"],
  slack: ["Hvad er der sket i mine Slack-kanaler i dag?"],
  github: ["Hvilke pull requests venter på review?"],
  economic: ["Hvilke fakturaer er forfaldne?", "Hvem er vores største kunder i år?"],
  dinero: ["Hvilke fakturaer er forfaldne i Dinero?", "Vis saldobalancen for i år"],
  resights: ["Vis alle handler i 2300 det seneste år", "Hvem ejer Vestergade 12, 8000 Aarhus C?"],
  sql: ["Hvilke tabeller er der i databasen?"],
  cross: ["Find kontaktinfo på ejeren af Vestergade 12", "Find alt vi har om vores største kunde"],
  web: ["Opsummér nyhederne på https://www.dr.dk", "Hvad kan du hjælpe mig med?"],
};

export interface SuggestedQuestion {
  text: string;
  connector: string;
}

const MAX_SUGGESTIONS = 4;

// Forbundne systemer, som brugerens organisation også tillader (det samme som tools faktisk kan bruge).
export async function activeConnectors(userId: string): Promise<(PersonalConnector | "sql")[]> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return [];
  const status = (await getConnectorStatus([user.email])).get(user.email);
  if (!status) return [];
  const connected: Record<PersonalConnector, boolean> = {
    outlook: status.outlook,
    google: status.google.connected,
    slack: status.slack.connected,
    github: status.github.connected,
    economic: status.economic.connected,
    dinero: status.dinero.connected,
    resights: status.resights.connected,
  };
  const active: (PersonalConnector | "sql")[] = enabledPersonalConnectors(user).filter((c) => connected[c]);
  if (status.sql.personal || status.sql.shared) active.push("sql");
  return active;
}

// Ét forslag fra hver forbundet connector på skift, et spørgsmål på tværs ved flere systemer, og web som fallback.
export function pickSuggestions(connectors: string[]): SuggestedQuestion[] {
  const keys = connectors.filter((c): c is keyof typeof SUGGESTIONS => c in SUGGESTIONS);
  const picked: SuggestedQuestion[] = [];
  // "cross-system" er tool-gruppens nøgle, så forslaget får samme ikon som kilden "Søgning på tværs".
  if (keys.length >= 2) picked.push({ text: SUGGESTIONS.cross[0], connector: "cross-system" });
  for (let round = 0; picked.length < MAX_SUGGESTIONS && keys.some((k) => SUGGESTIONS[k][round]); round++) {
    for (const key of keys) {
      const text = SUGGESTIONS[key][round];
      if (text && picked.length < MAX_SUGGESTIONS) picked.push({ text, connector: key });
    }
  }
  if (picked.length === 0) return SUGGESTIONS.web.map((text) => ({ text, connector: "web" }));
  return picked;
}

export async function suggestedQuestions(userId: string): Promise<SuggestedQuestion[]> {
  return pickSuggestions(await activeConnectors(userId));
}
