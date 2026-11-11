import type { AgentSlug } from "./agents.js";
import type { PersonalConnector } from "../db/organizations.js";

// Integrationerne på Integrationssiden (chat.html#integrations, /integrations): den eneste kilde til integrationernes navn,
// beskrivelse, kategori og hvilke agenter der bruger dem. API'et (api/integrations-page.ts) lægger organisationens rigtige status
// oven på: forbundet eller ej, seneste synkronisering og antal poster. En ny integration tilføjes her.
//
// connection er den forbindelse, integrationen kører på i dag (db/connections.ts): en personlig connector, "sql" (egen eller
// delt databaseforbindelse) eller "public" (offentlige data uden login). null: findes ikke i platformen endnu (badge "forslag").
// Flere kort kan dele én forbindelse (Microsoft 365 giver både Outlook, OneDrive og SharePoint).

export const CONNECTOR_CATEGORIES = [
  { slug: "okonomi", name: "Økonomi" },
  { slug: "mail", name: "Mail" },
  { slug: "drev", name: "Drev" },
  { slug: "ordrestyring", name: "Ordrestyring" },
  { slug: "lon", name: "Løn" },
  { slug: "leverandorer", name: "Leverandører og priser" },
  { slug: "offentlige-data", name: "Offentlige data" },
  { slug: "underskrift", name: "Underskrift og accept" },
  { slug: "e-faktura", name: "E-faktura" },
  { slug: "kommunikation", name: "Kommunikation" },
  { slug: "data", name: "Data" },
] as const;
export type ConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number]["slug"];

// Hvordan "Tilslut" starter den eksisterende opsætning: OAuth-adressen, e-conomic-dialogen i platformen, eller dialogerne under
// Indstillinger → Forbindelser (API-nøgler og SQL).
export type ConnectFlow = { kind: "url"; href: string } | { kind: "economic-dialog" } | { kind: "settings" };

// Hvad "Synkronisér nu" kører: regnskabssynken (jobs/sync-all.ts) eller salgsagentens scanning af indbakken (jobs/inbox-scan.ts).
// null: systemet læses direkte, når agenterne og chatten bruger det, så der er intet at synkronisere.
export type SyncKind = "accounting" | "inbox" | null;

export interface ConnectorDefinition {
  id: string;
  name: string;
  description: string;
  category: ConnectorCategory;
  usedBy: AgentSlug[];
  // Sortering inden for kategorien; lavest først.
  priority: number;
  connection: PersonalConnector[] | "sql" | "public" | null;
  connect: ConnectFlow | null;
  sync: SyncKind;
}

const SETTINGS: ConnectFlow = { kind: "settings" };
const MICROSOFT: ConnectFlow = { kind: "url", href: "/auth/microsoft/connect" };
const GOOGLE: ConnectFlow = { kind: "url", href: "/auth/google/login" };

// Integrationer, der ikke findes endnu: vises som forslag, og "Tilslut" siger, at opsætningen kommer.
const suggestion = (id: string, name: string, description: string, category: ConnectorCategory, priority: number, usedBy: AgentSlug[] = []): ConnectorDefinition => ({
  id,
  name,
  description,
  category,
  usedBy,
  priority,
  connection: null,
  connect: null,
  sync: null,
});

export const CONNECTOR_DEFINITIONS: readonly ConnectorDefinition[] = [
  // Økonomi
  {
    id: "economic",
    name: "e-conomic",
    description: "Fakturaer, debitorer, kontakter og varer. Bruges til rykkere og økonomitallene på Overblik og i Chat.",
    category: "okonomi",
    usedBy: ["invoicing", "finance", "sync"],
    priority: 1,
    connection: ["economic"],
    connect: { kind: "economic-dialog" },
    sync: "accounting",
  },
  {
    id: "dinero",
    name: "Dinero",
    description: "Bogføring og fakturering for mindre virksomheder: fakturaer, kontakter, produkter og saldobalance.",
    category: "okonomi",
    usedBy: ["invoicing", "finance", "sync"],
    priority: 2,
    connection: ["dinero"],
    connect: { kind: "url", href: "/auth/dinero/login" },
    sync: "accounting",
  },
  {
    id: "eregnskab",
    name: "e-Regnskab",
    description: "Kunder, tilbud, aftaler, fakturaer, tid og lager. Læses direkte, når Finansagenten og Chat spørger.",
    category: "okonomi",
    usedBy: ["finance"],
    priority: 3,
    connection: ["eregnskab"],
    connect: SETTINGS,
    sync: null,
  },
  suggestion("uniconta", "Uniconta", "Regnskab og ERP til voksende virksomheder.", "okonomi", 10, ["finance"]),
  suggestion("billy", "Billy", "Regnskab til de mindste virksomheder.", "okonomi", 11, ["finance"]),
  suggestion("business-central", "Business Central", "Microsofts ERP til større virksomheder.", "okonomi", 12, ["finance"]),

  // Mail
  {
    id: "outlook",
    name: "Outlook",
    description: "Indbakken, Salgsagenten læser: sortering, nye henvendelser og svarudkast. Mails sendes herfra, når du godkender.",
    category: "mail",
    usedBy: ["sales", "quotes", "invoicing"],
    priority: 1,
    connection: ["outlook"],
    connect: MICROSOFT,
    sync: "inbox",
  },
  {
    id: "gmail",
    name: "Gmail",
    description: "Mail via Google Workspace, som Chat kan læse og søge i. Salgsagenten læser kun Outlook i dag.",
    category: "mail",
    usedBy: [],
    priority: 2,
    connection: ["google"],
    connect: GOOGLE,
    sync: null,
  },
  {
    id: "calendar",
    name: "Kalender (Outlook/Google)",
    description: "Besigtigelser og frister i Outlook- eller Google-kalenderen. Følger med Microsoft 365- eller Google-forbindelsen.",
    category: "mail",
    usedBy: [],
    priority: 3,
    connection: ["outlook", "google"],
    connect: MICROSOFT,
    sync: null,
  },

  // Drev
  {
    id: "sharepoint",
    name: "SharePoint",
    description: "Projektmapper og dokumenter i SharePoint. Følger med Microsoft 365-forbindelsen.",
    category: "drev",
    usedBy: [],
    priority: 1,
    connection: ["outlook"],
    connect: MICROSOFT,
    sync: null,
  },
  {
    id: "onedrive",
    name: "OneDrive",
    description: "Filer i OneDrive. Følger med Microsoft 365-forbindelsen.",
    category: "drev",
    usedBy: [],
    priority: 2,
    connection: ["outlook"],
    connect: MICROSOFT,
    sync: null,
  },
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Filer i Google Drive. Følger med Google Workspace-forbindelsen.",
    category: "drev",
    usedBy: [],
    priority: 3,
    connection: ["google"],
    connect: GOOGLE,
    sync: null,
  },

  // Ordrestyring
  {
    id: "ordrestyring",
    name: "Ordrestyring.dk",
    description: "Sager, timer og materialer. Projektagenten opretter sagen her, når et tilbud bliver accepteret.",
    category: "ordrestyring",
    usedBy: ["project"],
    priority: 1,
    connection: ["ordrestyring"],
    connect: SETTINGS,
    sync: null,
  },
  {
    id: "minuba",
    name: "Minuba",
    description: "Ordrer, timer, udgifter og ekstraarbejde for håndværkere. Læses direkte fra Chat og Projekter.",
    category: "ordrestyring",
    usedBy: [],
    priority: 2,
    connection: ["minuba"],
    connect: SETTINGS,
    sync: null,
  },
  suggestion("apacta", "Apacta", "Tidsregistrering og dokumentation fra pladsen.", "ordrestyring", 10, ["project"]),
  suggestion("ajour", "Ajour", "Arbejdssedler og tid.", "ordrestyring", 11, ["project"]),

  // Løn
  suggestion("danlon", "Danløn", "Løndata giver den reelle timepris, så dækningsbidraget passer.", "lon", 1, ["finance"]),
  suggestion("datalon", "Dataløn", "Reel timepris til dækningsbidraget.", "lon", 2, ["finance"]),
  suggestion("prolon", "Proløn", "Reel timepris til dækningsbidraget.", "lon", 3, ["finance"]),

  // Leverandører og priser
  suggestion("solar", "Solar", "Prisfiler og EDI til indkøb og tilbudspriser.", "leverandorer", 1, ["quotes"]),
  suggestion("lemvigh-muller", "Lemvigh-Müller", "Prisfiler og EDI til indkøb og tilbudspriser.", "leverandorer", 2, ["quotes"]),
  suggestion("brodrene-dahl", "Brødrene Dahl", "Prisfiler og EDI til indkøb og tilbudspriser.", "leverandorer", 3, ["quotes"]),
  suggestion("stark", "STARK", "Prisfiler og EDI til indkøb og tilbudspriser.", "leverandorer", 4, ["quotes"]),
  suggestion("molio", "Molio prisdata", "Branchens prisbøger som udgangspunkt, før I har egne erfaringstal.", "leverandorer", 5, ["quotes"]),

  // Offentlige data
  {
    id: "bbr",
    name: "BBR",
    description: "Areal, byggeår og tagtype ud fra en adresse. Offentligt register; kræver ingen opsætning.",
    category: "offentlige-data",
    usedBy: ["quotes"],
    priority: 1,
    connection: "public",
    connect: null,
    sync: null,
  },
  suggestion("cvr", "CVR", "Udfylder kundens firmaoplysninger automatisk ud fra CVR-nummeret.", "offentlige-data", 2, ["sales"]),

  // Underskrift og accept
  suggestion("penneo", "Penneo", "Digital underskrift på tilbud; et underskrevet tilbud står som vundet.", "underskrift", 1, ["quotes"]),
  suggestion("accept-link", "Accept-link", "Eget link, hvor kunden accepterer tilbuddet, så det står som vundet.", "underskrift", 2, ["quotes"]),

  // E-faktura
  suggestion("nemhandel", "NemHandel / Peppol", "E-faktura (OIOUBL/Peppol) til offentlige kunder.", "e-faktura", 1, ["invoicing"]),

  // Kommunikation
  {
    id: "slack",
    name: "Slack",
    description: "Kanaler, søgning og beskeder, som Chat kan læse og skrive i.",
    category: "kommunikation",
    usedBy: [],
    priority: 1,
    connection: ["slack"],
    connect: { kind: "url", href: "/auth/slack/login" },
    sync: null,
  },

  // Data
  {
    id: "sql",
    name: "SQL-database",
    description: "Jeres egen database (SQL Server), som Chat kan stille spørgsmål til. Sættes op under Indstillinger.",
    category: "data",
    usedBy: [],
    priority: 1,
    connection: "sql",
    connect: SETTINGS,
    sync: null,
  },
];

export function connectorDefinition(id: string): ConnectorDefinition | null {
  return CONNECTOR_DEFINITIONS.find((c) => c.id === id) ?? null;
}
