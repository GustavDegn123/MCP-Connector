import type { AgentActionType } from "../db/agent-actions.js";
import type { PersonalConnector } from "../db/organizations.js";

// Agenterne på Agenter-siden (/agents og /agents/:slug). Den eneste kilde til agenternes navn, beskrivelse, opgaver og hvor de
// er synlige: API'et (api/agents-page.ts) sender det hele til siden (public/js/agents.js). En ny agent tilføjes her.
//
// actionTypes er de agent_actions-typer, agenten står bag (db/agent-actions.ts); de styrer aktivitetslog, seneste aktivitet og
// antal ventende godkendelser. jobs er kørsler i sync.sync_jobs, der også hører til agenten (salgsagentens scanninger og
// datasynkroniseringens kørsler). systems er de forbindelser, agenten kræver: hver gruppe skal have mindst én forbundet.

export const AGENT_SLUGS = ["sales", "quotes", "invoicing", "project", "finance", "sync"] as const;
export type AgentSlug = (typeof AGENT_SLUGS)[number];

export const isAgentSlug = (value: string): value is AgentSlug => (AGENT_SLUGS as readonly string[]).includes(value);

export interface AgentLink {
  label: string;
  href: string;
}

export interface AgentDefinition {
  slug: AgentSlug;
  name: string;
  // Farven på agentens cirkel (samme toner som Godkendelser: mail, lead, active, done, finance, lost).
  tone: "mail" | "lead" | "active" | "done" | "finance" | "lost";
  description: string;
  activeOn: AgentLink[];
  tasks: { day1: string[]; additions: string[]; later: string[] };
  actionTypes: AgentActionType[];
  jobs: { connector: string; entities: string[] }[];
  // Godkendelser-fanen, agentens ventende handlinger står under.
  approvalsTab: "mail" | "quote" | "billing" | null;
  systems: PersonalConnector[][];
  // Kan køres manuelt ("Kør nu").
  runnable: boolean;
  runEndpoint?: string;
  // Kan pauses; pausen har en virkning i pipelinen (se pauseNote).
  pausable: boolean;
  // Hvad pausen gør, vist ved Aktiv/Pauset-knappen.
  pauseNote: string;
  // Har "Kræv ledergodkendelse over".
  approvalThreshold: boolean;
  // Har synkroniseringsinterval.
  syncInterval: boolean;
}

const APPROVALS = (tab: "mail" | "quote" | "billing") => `/chat#approvals/${tab}`;

export const AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  {
    slug: "sales",
    name: "Salgsagenten",
    tone: "mail",
    description: "Læser jeres indbakke, finder nye henvendelser og opretter leads. Udarbejder svar og opklarende spørgsmål til kunden.",
    activeOn: [
      { label: "Godkendelser → Mail", href: APPROVALS("mail") },
      { label: "Overblik → Tilbud (Ny henvendelse, I gang)", href: "/overview?tab=quotes" },
    ],
    tasks: {
      day1: [
        "Sortere indkommende mails og finde nye kundehenvendelser",
        "Trække leadoplysninger ud: kunde, adresse, opgave, omfang, frist",
        "Oprette ny henvendelse i tilbudspipelinen",
        "Udarbejde udkast til svar, som du godkender før det sendes",
      ],
      additions: [
        'Spotte ekstraarbejde i mails ("kan I også lave X?") og markere som mulig ændringsordre',
        "Route leverandørdokumenter (fakturaer, ordrebekræftelser) til det rigtige projekt",
        "Genkende kundens svar på sendt tilbud og flytte det til Forhandling",
      ],
      later: ["Automatiske svar på lavrisiko-henvendelser, når nøjagtigheden er høj nok"],
    },
    // Opklarende svar på henvendelser, svar på kundens spørgsmål og statusopdateringer (accept, afslag, tabt).
    actionTypes: ["reply_draft", "reply_to_question", "status_update"],
    jobs: [{ connector: "outlook", entities: ["inbox-scan"] }],
    approvalsTab: "mail",
    systems: [["outlook"]],
    runnable: true,
    runEndpoint: "/api/agents/sales/run",
    pausable: true,
    pauseNote: "Når agenten er pauset, behandler den ikke nye henvendelser. Eksisterende godkendelser påvirkes ikke.",
    approvalThreshold: false,
    syncInterval: false,
  },
  {
    slug: "quotes",
    name: "Tilbudsagenten",
    tone: "lead",
    description: "Beregner mængder og priser ud fra udbudsmateriale og jeres erfaringstal. Analyserer kontrakt, skriver tilbudsbrev med forbehold.",
    activeOn: [
      { label: "Godkendelser → Tilbud", href: APPROVALS("quote") },
      { label: "Overblik → Tilbud (Til godkendelse)", href: "/overview?tab=quotes" },
      { label: "Tilbudssiden", href: "/overview?tab=quotes" },
    ],
    tasks: {
      day1: [
        "Beregne mængder ud fra beskrivelse og tegninger",
        "Slå enhedspriser op i prislister og erfaringsdata",
        "Analysere kontrakt og finde risici (dagbøder, sikkerhed, farlige stoffer)",
        "Generere forbehold baseret på fund",
        "Skrive tilbudsbrev klar til afsendelse",
      ],
      additions: ["Foreslå underentreprenører baseret på tidligere samarbejder og priser", "Sammenligne mængder med lignende afsluttede projekter"],
      later: ["Automatisk genberegning når kunden beder om ændringer i forhandling"],
    },
    // Tilbudsmails og opfølgning på tilbud, kunden ikke har svaret på.
    actionTypes: ["quote_send", "followup"],
    jobs: [],
    approvalsTab: "quote",
    // Tilbuddene laves af henvendelser, salgsagenten finder i indbakken.
    systems: [["outlook"]],
    runnable: false,
    pausable: true,
    pauseNote:
      "Når agenten er pauset, følger den ikke op på sendte tilbud. Nye henvendelser bliver stadig til tilbudsudkast, så længe Salgsagenten er aktiv. Eksisterende godkendelser påvirkes ikke.",
    approvalThreshold: true,
    syncInterval: false,
  },
  {
    slug: "invoicing",
    name: "Faktureringsagenten",
    tone: "active",
    description: "Opretter fakturakladder ud fra kontraktform, betalingsplan og registrerede timer. Du godkender før de sendes.",
    activeOn: [{ label: "Godkendelser → Fakturering", href: APPROVALS("billing") }],
    tasks: {
      day1: [
        "Oprette a conto-fakturaer ved milepæle i betalingsplanen",
        "Oprette regningsarbejde-fakturaer ud fra registrerede timer",
        "Holde styr på faktureret vs. udført arbejde",
      ],
      additions: ["Sende automatiske rykkere på forfaldne fakturaer", "Markere projekter med ubalance mellem udført og faktureret"],
      later: ["Automatisk fakturering for gentagne ydelser (serviceaftaler)"],
    },
    // Rykkere for forfaldne fakturaer fra regnskabssystemet.
    actionTypes: ["payment_reminder"],
    jobs: [],
    approvalsTab: "billing",
    // Fakturaerne kommer fra regnskabssystemet; rykkerne sendes fra Outlook.
    systems: [["dinero", "economic"], ["outlook"]],
    runnable: false,
    pausable: true,
    pauseNote: "Når agenten er pauset, skriver den ikke rykkere for forfaldne fakturaer. Eksisterende godkendelser påvirkes ikke.",
    approvalThreshold: true,
    syncInterval: false,
  },
  {
    slug: "project",
    name: "Projektagenten",
    tone: "done",
    description: "Opretter projekt i ERP når et tilbud vindes. Følger budget mod faktisk forbrug og leverer efterkalkulation.",
    activeOn: [
      { label: "Projektsiden", href: "/chat#projects" },
      { label: "Overblik → Tilbud (Vundet → Projekt)", href: "/overview?tab=quotes" },
    ],
    tasks: {
      day1: [
        "Oprette projekt i ERP-systemet når et tilbud accepteres",
        "Synkronisere projektdata mellem ABSALO og ERP",
        "Vise projektfremgang og budget på Projektsiden",
      ],
      additions: ["Advare når budgettet er ved at blive overskredet", "Generere efterkalkulation ved projektafslutning"],
      later: ["Automatisk faseopdatering baseret på registreringer i ERP"],
    },
    // Sagen i ERP oprettes uden godkendelse og logges ikke som en agent-handling endnu.
    actionTypes: [],
    jobs: [],
    approvalsTab: null,
    // Kun Ordrestyring.dk kan skrives til i dag (jobs/sync-external.ts).
    systems: [["ordrestyring"]],
    runnable: false,
    pausable: true,
    pauseNote: "Når agenten er pauset, oprettes accepterede tilbud ikke som sager i ERP-systemet. Sagen oprettes stadig i ABSALO.",
    approvalThreshold: false,
    syncInterval: false,
  },
  {
    slug: "finance",
    name: "Finansagenten",
    tone: "finance",
    description: "Henter og samler tal fra ERP og regnskab. Driver Overblik-sidens økonomi-tab og besvarer spørgsmål i Chat.",
    activeOn: [
      { label: "Overblik → Økonomi", href: "/overview" },
      { label: "Chat (økonomispørgsmål)", href: "/chat" },
    ],
    tasks: {
      day1: [
        "Hente omsætning, dækningsbidrag og dækningsgrad fra regnskabssystemet",
        "Hente forfaldne fordringer og udestående fakturaer",
        "Besvare økonomispørgsmål i Chat med reelle tal",
      ],
      additions: ["Sammenligne tal på tværs af perioder og afdelinger", "Spotte uregelmæssigheder og advare proaktivt"],
      later: ["Budget vs. faktisk analyse med automatiske anbefalinger"],
    },
    // Svarer i chatten og på Overblik; laver intet, der skal godkendes.
    actionTypes: [],
    jobs: [],
    approvalsTab: null,
    systems: [["dinero", "economic", "eregnskab"]],
    runnable: false,
    pausable: false,
    pauseNote: "Finansagenten svarer kun, når du spørger, og kan ikke pauses.",
    approvalThreshold: false,
    syncInterval: false,
  },
  {
    slug: "sync",
    name: "Datasynkronisering",
    tone: "lost",
    description: "Holder data i sync mellem jeres systemer (ERP, regnskab, mail) og ABSALO. Kører automatisk og kan trigges manuelt.",
    activeOn: [{ label: "Integrationer", href: "#integrations" }],
    tasks: {
      day1: [
        "Synkronisere kunder, projekter og sager fra ERP",
        "Hente fakturaer og økonomidata fra regnskabssystemet",
        "Holde kontaktoplysninger opdateret på tværs af systemer",
      ],
      additions: ["Advare når en synkronisering fejler eller data er inkonsistent"],
      later: ["To-vejs sync: ændringer i ABSALO skrives tilbage til ERP"],
    },
    actionTypes: [],
    // Kontakter, fakturaer og produkter fra regnskabssystemerne (jobs/sync-all.ts).
    jobs: [
      { connector: "dinero", entities: ["contacts", "invoices", "products"] },
      { connector: "economic", entities: ["contacts", "invoices", "products"] },
    ],
    approvalsTab: null,
    systems: [["dinero", "economic"]],
    runnable: true,
    runEndpoint: "/api/agents/sync/run",
    pausable: true,
    pauseNote: "Når synkroniseringen er pauset, hentes der ikke nye data automatisk. Data, der allerede er hentet, bliver liggende.",
    approvalThreshold: false,
    syncInterval: true,
  },
];

export function agentDefinition(slug: AgentSlug): AgentDefinition {
  return AGENT_DEFINITIONS.find((a) => a.slug === slug)!;
}

// "Der kommer flere agenter snart" nederst på oversigten.
export const UPCOMING_AGENTS: readonly { key: string; name: string; description: string }[] = [
  { key: "tenders", name: "Udbud", description: "Holder øje med udbudsportaler og vurderer om et udbud er værd at byde på." },
  { key: "purchasing", name: "Automatisk indkøb", description: "Bestiller materialer hos jeres leverandører når et tilbud er vundet." },
  { key: "quality", name: "Kvalitetssikring", description: "Samler KS-dokumentation og mangler fra underentreprenører til afleveringsmappen." },
  { key: "safety", name: "Arbejdsmiljø", description: "Laver sikkerhedsplaner, samler nærved-ulykker og minder om tilsyn." },
  { key: "staffing", name: "Mandskab og planlægning", description: "Planlægger bemanding på tværs af projekter og holder styr på kurser og certifikater." },
  { key: "service", name: "Service og reklamation", description: "Tager sig af reklamationer og garantisager efter aflevering." },
  { key: "liquidity", name: "Likviditet", description: "Varsler hvis pengene kommer til at mangle ud fra tilbud, fakturaplaner og ubetalte fakturaer." },
];
