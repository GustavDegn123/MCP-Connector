import { type AgentAction, listAgentActionsSince } from "../../db/agent-actions.js";
import { getCustomers } from "../../db/customers.js";
import { type InboxItem, listInboxItems } from "../../db/inbox.js";
import { round } from "../../db/project-stats.js";
import { type ExternalRef, getProjectExternalRefs, getProjects, type Project } from "../../db/projects.js";
import { getAllQuotesWithItems, quotedPrice, type QuoteWithItems, representativeQuote } from "../../db/quotes.js";
import { addDays, today } from "../../lib/listing.js";
import { logWarning } from "../../lib/log.js";
import { type PeriodKey, type PeriodRange, periodRange } from "./economy.js";
import { caseMatches, isFiltered, matchingProjectIds, NO_FILTER, type OverviewFilter } from "./filters.js";
import { type ErpCase, loadErpData, SOURCE_NAMES } from "./sources.js";
import { type CustomerResponse, type DealState, lostAfterDays, type QuoteStage, resolveQuoteStage, staleSince } from "./stages.js";

// Tilbud-fanen på Overblik (GET /api/overview/quotes): salgsagentens handler som en pipeline, med nøgletal.
// En handel er en sag med tilbud eller en henvendelse, der endnu ikke er blevet til et tilbud. Kolonnen afgøres af
// resolveQuoteStage (stages.ts) ud fra den samlede tilstand: tilbuddet og sagen (inkl. koblingen til sagssystemet),
// salgsagentens handlinger og kundens klassificerede svar. Alt læses ved hvert kald, så en ny kørsel af agenten ses ved næste
// indlæsning af Overblik. Tilbud i Ordrestyring.dk (sager med status "Tilbud") kommer med, når brugeren har en rigtig
// forbindelse. Vundne og tabte handler vises for den valgte periode; de aktive faser vises altid.

export const PIPELINE_PHASES: readonly { key: QuoteStage; label: string }[] = [
  { key: "lead", label: "Ny henvendelse" },
  { key: "in_progress", label: "I gang" },
  { key: "approval", label: "Til godkendelse" },
  { key: "sent", label: "Sendt" },
  { key: "negotiation", label: "Forhandling" },
  { key: "won", label: "Vundet" },
  { key: "lost", label: "Tabt" },
];
export type PipelinePhase = QuoteStage;
const ACTIVE: ReadonlySet<PipelinePhase> = new Set(["in_progress", "approval", "sent", "negotiation"]);

export interface PipelineCard {
  id: string;
  phase: PipelinePhase;
  source: "absalo" | "inbox" | "ordrestyring";
  // Tilbudsnummer eller sagsnummer, hvis systemet har et.
  number: string | null;
  title: string;
  customer: string | null;
  // DKK ekskl. moms; null uden pris.
  amount: number | null;
  // Sagens frist (YYYY-MM-DD).
  deadline: string | null;
  // Salgsagenten har lavet tilbuddet (sagen kom fra indbakken).
  byAgent: boolean;
  projectId: string | null;
  createdAt: string | null;
  sentAt: string | null;
  // Vundet: handlen lever videre som projekt; erpCase er sagen i sagssystemet, fx "Ordrestyring.dk 2026-010".
  convertedToProject: boolean;
  erpCase: string | null;
  // Hvornår en vundet eller tabt handel blev afgjort (YYYY-MM-DD), til periodefilteret.
  decidedOn: string | null;
}

export interface QuotesInput {
  projects: Project[];
  quotes: QuoteWithItems[];
  customers: Map<string, string>;
  // Salgsagentens handlinger (alle statusser) for perioden og lidt før.
  actions: AgentAction[];
  // Henvendelser (classification lead) og kundesvar på tilbud (quote_response).
  leads: InboxItem[];
  responses: InboxItem[];
  externalRefs: Map<string, ExternalRef>;
  erpQuotes: ErpCase[];
}

const SENT_MAIL_TYPES = new Set(["reply_draft", "reply_to_question", "followup"]);
const latest = (...dates: (string | null | undefined)[]) => dates.filter((d): d is string => Boolean(d)).sort().at(-1) ?? null;

function responseOf(item: InboxItem): CustomerResponse | null {
  const type = (item.parsedData as { response_type?: unknown } | null)?.response_type;
  return type === "accepted" || type === "rejected" || type === "question" || type === "negotiation" || type === "unclear" ? type : null;
}

// Handlingernes og svarenes bidrag til tilstanden: sendte mails, ventende tilbudsmail, lukket tråd og seneste aktivitet.
export function stateFrom(actions: AgentAction[], responses: InboxItem[], base: Pick<DealState, "quoteStatus" | "projectStatus" | "hasErpProject" | "sentAt">, quoteIds: Set<string>): DealState {
  const approved = actions.filter((a) => a.status === "approved" && SENT_MAIL_TYPES.has(a.actionType));
  const ordered = [...responses].sort((a, b) => (a.receivedAt ?? a.createdAt).localeCompare(b.receivedAt ?? b.createdAt));
  const latestResponse = ordered.length ? responseOf(ordered.at(-1)!) : null;
  // En forhandling kan også ses af agentens svar-udkast, når klassificeringen ikke er gemt på kundesvaret.
  const negotiating = actions.some((a) => a.actionType === "reply_to_question" && a.draft.responseType === "negotiation" && a.status !== "rejected" && a.relatedIds.quote_id && quoteIds.has(a.relatedIds.quote_id));
  return {
    ...base,
    pendingQuoteSend: actions.some((a) => a.actionType === "quote_send" && a.status === "pending_approval" && a.relatedIds.quote_id && quoteIds.has(a.relatedIds.quote_id)),
    sentReplies: approved.filter((a) => a.actionType !== "followup").length,
    latestResponse: latestResponse ?? (negotiating ? "negotiation" : null),
    // Kun en tråd uden tilbud kan lukkes sådan (lead-thread.ts: statusopdatering uden quote_id).
    declined: actions.some((a) => a.actionType === "status_update" && !a.relatedIds.quote_id && a.relatedIds.lead_id),
    lastActivityAt: latest(base.sentAt, ...approved.map((a) => a.approvedAt), ...ordered.map((r) => r.receivedAt ?? r.createdAt)),
  };
}

export interface Deal {
  card: Omit<PipelineCard, "phase" | "decidedOn">;
  state: DealState;
  acceptedAt: string | null;
}

// Handlerne: én pr. sag med tilbud og én pr. henvendelse, der ikke (endnu) er blevet til en sag.
export function buildDeals(input: QuotesInput): Deal[] {
  const quotesByProject = new Map<string, QuoteWithItems[]>();
  for (const q of input.quotes) quotesByProject.set(q.quote.projectId, [...(quotesByProject.get(q.quote.projectId) ?? []), q]);
  // Henvendelsen, en handling hører til: tråden (lead_id) eller mailen, den svarer på.
  const leadOf = (a: AgentAction) => a.relatedIds.lead_id ?? a.inboxItemId;
  const leadsByProject = new Map<string, Set<string>>();
  for (const lead of input.leads) if (lead.projectId) leadsByProject.set(lead.projectId, (leadsByProject.get(lead.projectId) ?? new Set()).add(lead.id));
  const deals: Deal[] = [];

  for (const project of input.projects) {
    const projectQuotes = quotesByProject.get(project.id) ?? [];
    const quote = representativeQuote(projectQuotes);
    if (!quote) continue;
    const quoteIds = new Set(projectQuotes.map((q) => q.quote.id));
    const leadIds = leadsByProject.get(project.id) ?? new Set<string>();
    const actions = input.actions.filter(
      (a) => a.relatedIds.project_id === project.id || (a.relatedIds.quote_id && quoteIds.has(a.relatedIds.quote_id)) || leadIds.has(leadOf(a) ?? ""),
    );
    for (const a of actions) if (a.relatedIds.lead_id) leadIds.add(a.relatedIds.lead_id);
    const responses = input.responses.filter((r) => r.quoteId && quoteIds.has(r.quoteId));
    const ref = input.externalRefs.get(project.id) ?? null;
    const state = stateFrom(actions, responses, { quoteStatus: quote.quote.status, projectStatus: project.status, hasErpProject: Boolean(ref), sentAt: quote.quote.sentAt }, quoteIds);
    deals.push({
      card: {
        id: quote.quote.id,
        source: "absalo",
        number: null,
        title: project.title,
        customer: project.customerId ? (input.customers.get(project.customerId) ?? null) : null,
        amount: round(quotedPrice(quote)),
        deadline: project.deadline,
        byAgent: project.source === "inbox",
        projectId: project.id,
        createdAt: quote.quote.createdAt,
        sentAt: quote.quote.sentAt,
        convertedToProject: false,
        erpCase: ref ? `${SOURCE_NAMES[ref.system] ?? ref.system} ${ref.caseNumber ?? ref.caseId}` : null,
      },
      state,
      acceptedAt: quote.quote.acceptedAt ?? ref?.syncedAt ?? project.completedAt,
    });
  }

  // Svar fra kunden i en tråd gemmes som nye henvendelser; de hører til trådens første henvendelse og er ikke handler i sig selv.
  const replies = new Set(input.actions.filter((a) => a.relatedIds.lead_id && a.inboxItemId && a.inboxItemId !== a.relatedIds.lead_id).map((a) => a.inboxItemId!));
  for (const lead of input.leads) {
    if (lead.projectId || lead.quoteId || replies.has(lead.id)) continue;
    const actions = input.actions.filter((a) => leadOf(a) === lead.id);
    // En behandlet henvendelse uden handlinger er klaret uden for agenten (fx i chatten) og er ikke en handel her.
    if (lead.processed && !actions.length) continue;
    const state = stateFrom(actions, [], { quoteStatus: null, projectStatus: null, hasErpProject: false, sentAt: null }, new Set());
    deals.push({
      card: {
        id: lead.id,
        source: "inbox",
        number: null,
        title: lead.subject || "Henvendelse uden emne",
        customer: lead.fromName || lead.fromEmail || null,
        amount: null,
        deadline: null,
        byAgent: false,
        projectId: null,
        createdAt: lead.receivedAt ?? lead.createdAt,
        sentAt: null,
        convertedToProject: false,
        erpCase: null,
      },
      state,
      acceptedAt: null,
    });
  }
  return deals;
}

export function pipelineCards(input: QuotesInput, range: Pick<PeriodRange, "from" | "to">, now = today()): PipelineCard[] {
  const lostAfter = lostAfterDays();
  const cards: PipelineCard[] = [];
  for (const { card, state, acceptedAt } of buildDeals(input)) {
    const phase = resolveQuoteStage(state, { now, lostAfter });
    const stale = phase === "lost" && state.quoteStatus === "sendt";
    const decidedOn = phase === "won" ? (acceptedAt ?? state.sentAt ?? card.createdAt)?.slice(0, 10) ?? null : phase === "lost" ? (stale ? staleSince(state, lostAfter) : (state.lastActivityAt ?? card.createdAt)?.slice(0, 10) ?? null) : null;
    // Afgjorte handler kun i perioden.
    if ((phase === "won" || phase === "lost") && !(decidedOn && decidedOn >= range.from && decidedOn <= range.to)) continue;
    cards.push({ ...card, phase, decidedOn, convertedToProject: phase === "won" && Boolean(card.projectId) });
  }
  for (const c of input.erpQuotes) {
    cards.push({
      id: `${c.source}:${c.id}`,
      phase: "sent",
      source: "ordrestyring",
      number: c.number,
      title: c.title,
      customer: c.customer,
      amount: c.budget === null ? null : round(c.budget),
      deadline: null,
      byAgent: false,
      projectId: null,
      createdAt: null,
      sentAt: null,
      convertedToProject: false,
      erpCase: null,
      decidedOn: null,
    });
  }
  // Nyeste først i hver fase.
  return cards.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

// Nøgletal: pipelineværdi (aktive tilbud), vinderrate (vundne af afgjorte blandt tilbud sendt i perioden, afgjort som på
// tavlen) og gns. dage fra oprettelse til afsendelse for tilbud sendt i perioden, og antal aktive tilbud med frist inden for
// 7 dage.
export function quoteKpis(input: QuotesInput, cards: PipelineCard[], range: PeriodRange, now = today()) {
  const lostAfter = lostAfterDays();
  const deals = buildDeals(input).map((d) => ({ ...d, stage: resolveQuoteStage(d.state, { now, lostAfter }) }));
  const sentIn = (from: string, to: string) => deals.filter((d) => d.state.sentAt && d.state.sentAt.slice(0, 10) >= from && d.state.sentAt.slice(0, 10) <= to);
  const winRate = (sent: typeof deals) => {
    const won = sent.filter((d) => d.stage === "won").length;
    const decided = won + sent.filter((d) => d.stage === "lost").length;
    return { value: decided ? round((won / decided) * 100, 1) : null, won, decided };
  };
  const avgDays = (sent: typeof deals) => {
    const timed = sent.filter((d) => d.card.createdAt);
    if (!timed.length) return null;
    const total = timed.reduce((sum, d) => sum + (Date.parse(d.state.sentAt!) - Date.parse(d.card.createdAt!)) / 86_400_000, 0);
    return round(Math.max(0, total / timed.length), 1);
  };
  const current = sentIn(range.from, range.to);
  const previous = sentIn(range.previousFrom, range.previousTo);
  const rate = winRate(current);
  const previousRate = winRate(previous);
  const days = avgDays(current);
  const previousDays = avgDays(previous);
  const active = cards.filter((c) => ACTIVE.has(c.phase));
  const soon = addDays(now, 7);
  return {
    pipelineValue: { value: round(active.reduce((sum, c) => sum + (c.amount ?? 0), 0)), count: active.length },
    winRate: { value: rate.value, previous: previousRate.value, change: rate.value !== null && previousRate.value !== null ? round(rate.value - previousRate.value, 1) : null, won: rate.won, decided: rate.decided },
    avgDaysToSend: { value: days, previous: previousDays, change: days !== null && previousDays !== null ? round(days - previousDays, 1) : null, count: current.length },
    dueSoon: { value: active.filter((c) => c.deadline && c.deadline >= now && c.deadline <= soon).length, overdue: active.filter((c) => c.deadline && c.deadline < now).length },
  };
}

export function quotesFrom(input: QuotesInput, range: PeriodRange, now = today()) {
  const cards = pipelineCards(input, range, now);
  return {
    period: range,
    kpis: quoteKpis(input, cards, range, now),
    phases: PIPELINE_PHASES.map((p) => {
      const phaseCards = cards.filter((c) => c.phase === p.key);
      return { ...p, count: phaseCards.length, amount: round(phaseCards.reduce((sum, c) => sum + (c.amount ?? 0), 0)), cards: phaseCards };
    }),
    total: cards.length,
  };
}

// Handlinger og svar så langt tilbage, at et tilbud sendt i starten af en 12-måneders periode og dets tråd er med.
const HISTORY_DAYS = 400;

export async function quotesOverview(orgId: string, userId: string, period: PeriodKey, filter: OverviewFilter = NO_FILTER) {
  const range = periodRange(period);
  const [projects, quotes, customers, actions, leads, responses, refs, erp] = await Promise.all([
    getProjects(orgId),
    getAllQuotesWithItems(orgId),
    getCustomers(orgId),
    listAgentActionsSince(orgId, new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString()),
    listInboxItems(orgId, { classification: "lead" }),
    listInboxItems(orgId, { classification: "quote_response" }),
    // Koblingerne kræver migration 024; uden dem afgøres Vundet af tilbuddets og sagens status alene.
    getProjectExternalRefs(orgId).catch((err) => {
      logWarning("Sagernes koblinger til sagssystemet kunne ikke hentes til tilbudspipelinen", err);
      return new Map<string, ExternalRef>();
    }),
    loadErpData(orgId, userId),
  ]);
  // Med filter: kun Absalo-sager koblet til en sag, der matcher, og sagssystemets tilbud, der matcher. Henvendelser har
  // ingen afdeling eller leder og udelades.
  const active = isFiltered(filter);
  const projectIds = await matchingProjectIds(orgId, erp, filter);
  const input: QuotesInput = {
    projects: projectIds ? projects.filter((p) => projectIds.has(p.id)) : projects,
    quotes: projectIds ? quotes.filter((q) => projectIds.has(q.quote.projectId)) : quotes,
    customers: new Map(customers.map((c) => [c.id, c.name])),
    actions,
    leads: active ? [] : leads,
    responses,
    externalRefs: refs,
    erpQuotes: erp.cases.filter((c) => c.source === "ordrestyring" && c.status.toLowerCase() === "tilbud" && caseMatches(c, filter)),
  };
  const result = quotesFrom(input, range);
  return {
    ...result,
    lostAfterDays: lostAfterDays(),
    sources: erp.sources.filter((s) => s.key === "ordrestyring"),
    filter: {
      ...filter,
      active,
      empty: active && result.total === 0,
      note: active ? "Kun tilbud på sager i sagssystemet har en afdeling og leder; henvendelser og tilbud uden sag indgår ikke." : null,
    },
  };
}
