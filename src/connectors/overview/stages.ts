import { addDays, daysBetween, today } from "../../lib/listing.js";

// Hvor en handel (en henvendelse og/eller et tilbud) står i salgsagentens flow, udledt af den samlede tilstand, ikke af én
// status, der kan komme ud af trit:
// - tilbuddet (construction.quotes: udkast, sendt, accepteret, afvist) og sagen (status, kobling til sagssystemet),
// - salgsagentens handlinger (agent_actions): ventende tilbudsmail, sendte svar til kunden, en tråd, kunden har lukket,
// - kundens svar på tilbuddet, som agenten har klassificeret (inbox_items, quote_response: accepted, rejected, question,
//   negotiation, unclear).
//
// Kolonnerne:
//   lead         Ny henvendelse: intet er sendt til kunden endnu (højst et svar-udkast, der venter på godkendelse).
//   in_progress  I gang: vi har svaret kunden, og dialogen kører, men der er intet tilbud til godkendelse eller sendt.
//   approval     Til godkendelse: et tilbudsudkast venter på godkendelse (samme tilbud som Godkendelser > Tilbud).
//   sent         Sendt: tilbuddet er sendt; vi venter på kunden.
//   negotiation  Forhandling: kundens seneste svar på det sendte tilbud er et ønske om ændringer.
//   won          Vundet: tilbuddet er accepteret, eller sagen er oprettet i sagssystemet eller sat i gang.
//   lost         Tabt: kunden har takket nej, tilbuddet er afvist, eller der har ikke været respons i lostAfterDays dage.

export const QUOTE_STAGES = ["lead", "in_progress", "approval", "sent", "negotiation", "won", "lost"] as const;
export type QuoteStage = (typeof QUOTE_STAGES)[number];

export type CustomerResponse = "accepted" | "rejected" | "question" | "negotiation" | "unclear";

export interface DealState {
  // Det repræsentative tilbud; null for en henvendelse uden tilbud.
  quoteStatus: string | null;
  projectStatus: string | null;
  // Sagen er oprettet i sagssystemet (projects.external_ref): sker, når et tilbud accepteres.
  hasErpProject: boolean;
  // En tilbudsmail (quote_send) venter på godkendelse.
  pendingQuoteSend: boolean;
  // Mails til kunden, der er godkendt og sendt (svar på henvendelsen eller på spørgsmål).
  sentReplies: number;
  // Kundens seneste klassificerede svar på tilbuddet.
  latestResponse: CustomerResponse | null;
  // Kunden har lukket henvendelsen ("ikke interesseret") i tråden.
  declined: boolean;
  // Tilbuddet blev sendt, og seneste aktivitet (afsendelse, kundesvar, sendt opfølgning eller svar), ISO-tidspunkter.
  sentAt: string | null;
  lastActivityAt: string | null;
}

// Antal dage uden respons efter et sendt tilbud, før det tæller som tabt. Kan sættes med OVERVIEW_LOST_AFTER_DAYS.
export const DEFAULT_LOST_AFTER_DAYS = 30;

export function lostAfterDays(): number {
  const configured = Number(process.env.OVERVIEW_LOST_AFTER_DAYS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_LOST_AFTER_DAYS;
}

// Sager i disse statusser er accepteret og lever videre som projekt.
const WON_PROJECT_STATUSES = new Set(["accepteret", "i_gang", "afsluttet"]);

// Vundet: et accepteret tilbud eller en sag, der er oprettet i sagssystemet eller er accepteret, sat i gang eller afsluttet,
// uanset hvad tilbuddets egen status siger (den kan være "sendt", hvis accepten skete uden for agenten). Projekter-siden
// (api/projects-page.ts) bruger samme regel: kun vundne handler er projekter.
export function isWonDeal(state: Pick<DealState, "quoteStatus" | "projectStatus" | "hasErpProject">): boolean {
  return state.quoteStatus === "accepteret" || state.hasErpProject || (state.projectStatus !== null && WON_PROJECT_STATUSES.has(state.projectStatus));
}

export function resolveQuoteStage(state: DealState, { now = today(), lostAfter = lostAfterDays() } = {}): QuoteStage {
  // Vundet først, så en accept vinder over alt andet.
  if (isWonDeal(state)) return "won";
  if (state.quoteStatus === "afvist" || state.declined || state.projectStatus === "annulleret") return "lost";

  if (state.quoteStatus === "sendt") {
    if (state.latestResponse === "rejected") return "lost";
    if (state.latestResponse === "negotiation") return "negotiation";
    const last = (state.lastActivityAt ?? state.sentAt)?.slice(0, 10);
    if (last && daysBetween(last, now) >= lostAfter) return "lost";
    return "sent";
  }

  if (state.quoteStatus !== null) {
    // Et udkast: venter det på godkendelse, står det der; ellers arbejdes der stadig på det.
    return state.pendingQuoteSend ? "approval" : "in_progress";
  }
  // Ingen tilbud endnu: har vi svaret kunden, kører dialogen.
  return state.sentReplies > 0 ? "in_progress" : "lead";
}

// Hvornår en afgjort handel blev afgjort (til periodefilteret): vundne ved accept, tabte ved seneste aktivitet eller, når de
// er tabt på grund af manglende respons, den dag grænsen blev nået.
export function staleSince(state: DealState, lostAfter = lostAfterDays()): string | null {
  const last = (state.lastActivityAt ?? state.sentAt)?.slice(0, 10);
  return last ? addDays(last, lostAfter) : null;
}
