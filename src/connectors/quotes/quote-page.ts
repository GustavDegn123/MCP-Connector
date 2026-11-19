import { type AgentAction, type AgentActionDraft, createAgentAction, listAgentActionsSince, updateAgentActionDraft } from "../../db/agent-actions.js";
import { getAgentSettings } from "../../db/agent-settings.js";
import { getCustomer } from "../../db/customers.js";
import { getInboxItem, getInboxItemByQuote, type InboxItem, leadSchema, listInboxItemsForProject, type ParsedLead } from "../../db/inbox.js";
import { getPricingRule } from "../../db/pricing-rules.js";
import { type ExternalRef, getProject, getProjectExternalRefs, type Project } from "../../db/projects.js";
import type { PriceSourceType } from "../../db/price-sources.js";
import { createQuoteItems, deleteQuoteItem, estimatedLineTotal, type QuoteItem, type QuoteItemInput } from "../../db/quote-items.js";
import { getWorkspace, listQuoteComments, type QuoteLine, type QuoteType, type WorkspaceData } from "../../db/quote-page.js";
import { getQuote, getQuotesWithItemsForProjects, type QuoteWithItems, representativeQuote } from "../../db/quotes.js";
import type { User } from "../../db/users.js";
import { round2 } from "../../lib/listing.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";
import { buildQuotePdf, quoteSender } from "../../lib/quote-pdf.js";
import { withSignature } from "../../jobs/agent-common.js";
import { buildQuoteEmail, capitalize } from "../inbox/quote-email.js";
import { createQuoteFromLead } from "../inbox/quote-from-lead.js";
import { stateFrom } from "../overview/quotes.js";
import { type QuoteStage, resolveQuoteStage } from "../overview/stages.js";
import { SOURCE_NAMES } from "../overview/sources.js";

// Tilbudssiden (/quotes/:id, GET /api/quotes/:id): ét tilbud samlet fra henvendelsen (inbox_items), sagen og tilbuddet
// (construction), salgsagentens handlinger (agent_actions), mails om sagen, koblingen til sagssystemet (jobs/sync-external.ts)
// og brugerens egne rettelser på siden (db/quote-page.ts). id er henvendelsens id eller tilbuddets id, som på Overblik-tavlen.
// Felter uden data er null; siden viser en tom tilstand for dem. Alt i brugerens organisation.

// Forventelige stop med HTTP-status; beskeden vises direkte for brugeren.
export class QuotePageError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
    this.name = "QuotePageError";
  }
}

// Sektionerne pr. tilbudstype. Små opgaver springer gennemgang og underentreprenører over; standard har gennemgang uden fund
// og spørgsmål.
export const QUOTE_SECTIONS = {
  simple: ["pricing", "letter", "approval"],
  standard: ["review", "pricing", "letter", "approval"],
  enterprise: ["review", "pricing", "subcontractors", "letter", "approval"],
} as const satisfies Record<QuoteType, readonly string[]>;
export const DEFAULT_QUOTE_TYPE: QuoteType = "enterprise";

// Pipelinens faser (stages.ts) med tilbudssidens navne: alt før godkendelsen er en kladde.
const STAGE_LABELS: Record<QuoteStage, { key: string; label: string }> = {
  lead: { key: "draft", label: "Kladde" },
  in_progress: { key: "draft", label: "Kladde" },
  approval: { key: "approval", label: "Til godkendelse" },
  sent: { key: "sent", label: "Sendt" },
  negotiation: { key: "negotiation", label: "Forhandling" },
  won: { key: "won", label: "Vundet" },
  lost: { key: "lost", label: "Tabt" },
};
export const stageLabel = (stage: QuoteStage) => STAGE_LABELS[stage];

// Over dette beløb ekskl. moms skal tilbuddet også godkendes af ledelsen: organisationens egen grænse (Tilbudsagentens
// indstillinger på /agents/quotes), ellers QUOTE_APPROVAL_THRESHOLD, ellers 250.000 kr.
export const DEFAULT_APPROVAL_THRESHOLD = 250_000;
export function approvalThreshold(orgThreshold: number | null = null): number {
  if (orgThreshold !== null && Number.isFinite(orgThreshold) && orgThreshold > 0) return orgThreshold;
  const configured = Number(process.env.QUOTE_APPROVAL_THRESHOLD);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_APPROVAL_THRESHOLD;
}

export interface PriceTotals {
  direct: number;
  riskPercent: number;
  risk: number;
  marginPercent: number;
  margin: number;
  total: number;
}

// Direkte omkostning er summen af antal × enhedspris; risikotillægget lægges på den, og avancen på begge.
export function priceTotals(lines: Pick<QuoteLine, "quantity" | "unitPrice">[], riskPercent = 0, marginPercent = 0): PriceTotals {
  const direct = round2(lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0));
  const risk = round2((direct * riskPercent) / 100);
  const margin = round2(((direct + risk) * marginPercent) / 100);
  return { direct, riskPercent, risk, marginPercent, margin, total: round2(direct + risk + margin) };
}

const PRICE_BASIS: Record<NonNullable<AgentActionDraft["priceSource"]>, (type: string | null) => string> = {
  calculated: (type) => (type ? `Prisregel: ${type}` : "Prisregler og tidligere sager"),
  ai_estimate: () => "AI-estimat",
  user: () => "Rettet af bruger",
};

// Kort tekst til "Grundlag"-kolonnen ud fra linjens eget prisgrundlag.
const SOURCE_BASIS: Record<PriceSourceType, string> = {
  pricelist: "Prisliste",
  historical: "Tidligere sager",
  ai_estimate: "AI-estimat",
  manual: "Manuel",
};

// Tilbuddets linjer som poster: timer × timepris, når linjen kun er prissat på timer; ellers én samlet post.
// basis er fallback for linjer uden eget prisgrundlag (tilbuddets samlede kilde fra salgsagenten).
export function linesFromQuoteItems(items: QuoteItem[], basis: string | null): QuoteLine[] {
  return items.map((item) => {
    const hoursOnly = Boolean(item.estimatedHours && item.hourlyRate) && !item.estimatedMaterials && !item.fixedPrice;
    const source = item.priceSource;
    return {
      id: item.id,
      category: item.trade?.trim() ? capitalize(item.trade.trim()) : "Øvrigt",
      description: item.description,
      quantity: hoursOnly ? item.estimatedHours! : 1,
      unit: hoursOnly ? "timer" : "sum",
      unitPrice: hoursOnly ? item.hourlyRate! : estimatedLineTotal(item),
      basis: source ? (source.reference?.label ?? SOURCE_BASIS[source.type]) : basis,
      source,
    };
  });
}

// Posterne som tilbudslinjer med fast pris: risikotillæg og avance fordeles forholdsmæssigt på posterne (kunden ser ikke
// avancen som en linje), og afrundingsresten lægges på den sidste, så linjerne summer til den samlede pris.
export function pricedQuoteItems(lines: QuoteLine[], totals: PriceTotals): QuoteItemInput[] {
  const target = Math.round(totals.total);
  const factor = totals.direct > 0 ? totals.total / totals.direct : 0;
  const amount = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
  let rest = target;
  return lines.map((line, i) => {
    const price = i === lines.length - 1 ? rest : Math.round(line.quantity * line.unitPrice * factor);
    rest -= price;
    const qty = line.unit === "sum" && line.quantity === 1 ? "" : ` (${amount.format(line.quantity)} ${line.unit})`;
    // Prisgrundlaget følger posten over på tilbudslinjen; kunden ser det ikke (PDF og mail bruger kun tekst og pris).
    // Er risikotillæg eller avance lagt på, står det i begrundelsen, så den stadig forklarer linjens pris.
    const source = line.source ?? null;
    const markup = factor !== 1 && source ? ` Risikotillæg (${totals.riskPercent} %) og avance (${totals.marginPercent} %) er fordelt på posterne.` : "";
    const priceSource = source && markup ? { ...source, reasoning: `${source.reasoning ?? ""}${markup}`.trim() } : source;
    return { description: `${line.description}${qty}`.slice(0, 1000), trade: line.category, fixedPrice: price, priceSource };
  });
}

interface Deal {
  key: string;
  lead: InboxItem | null;
  quote: QuoteWithItems | null;
  quotes: QuoteWithItems[];
  project: Project | null;
}

const leadData = (item: InboxItem | null): ParsedLead | null => {
  if (!item) return null;
  const parsed = leadSchema.safeParse(item.parsedData ?? {});
  return parsed.success ? parsed.data : null;
};

// Henvendelsen eller tilbuddet bag id'et. Nøglen er henvendelsens id, når der er en, så siden (og dens kommentarer) er den
// samme, før og efter henvendelsen er blevet til et tilbud.
async function loadDeal(orgId: string, id: string): Promise<Deal | null> {
  let lead = await getInboxItem(orgId, id);
  if (lead && lead.classification !== "lead") lead = null;
  const requested = lead ? null : await getQuote(orgId, id);
  if (!lead && !requested) return null;
  if (!lead && requested) lead = await getInboxItemByQuote(orgId, requested.id);

  const projectId = requested?.projectId ?? lead?.projectId ?? null;
  const project = projectId ? await getProject(orgId, projectId) : null;
  const quotes = project ? await getQuotesWithItemsForProjects(orgId, [project.id], { withSources: true }) : [];
  const quote = (requested && quotes.find((q) => q.quote.id === requested.id)) || representativeQuote(quotes) || null;
  return { key: lead?.id ?? quote!.quote.id, lead, quote, quotes, project };
}

// Handlinger så langt tilbage som på Overblik.
const HISTORY_DAYS = 400;

function dealActions(all: AgentAction[], deal: Deal): AgentAction[] {
  const quoteIds = new Set(deal.quotes.map((q) => q.quote.id));
  return all.filter(
    (a) =>
      (deal.lead && (a.relatedIds.lead_id === deal.lead.id || a.inboxItemId === deal.lead.id)) ||
      (deal.project && a.relatedIds.project_id === deal.project.id) ||
      (a.relatedIds.quote_id && quoteIds.has(a.relatedIds.quote_id)),
  );
}

const SENT_TYPES = new Set(["reply_draft", "reply_to_question", "quote_send", "followup"]);
const PREVIEW_CHARS = 600;

// Mails ind (henvendelsen og kundens svar) og ud (agentens mails, der er godkendt og sendt), nyeste først.
function correspondence(mails: InboxItem[], actions: AgentAction[]) {
  const incoming = mails.map((m) => ({
    id: m.id,
    direction: "in" as const,
    kind: m.classification,
    from: m.fromName || m.fromEmail,
    to: null,
    subject: m.subject,
    preview: m.bodyPreview?.slice(0, PREVIEW_CHARS) ?? null,
    at: m.receivedAt ?? m.createdAt,
  }));
  const outgoing = actions
    .filter((a) => a.status === "approved" && SENT_TYPES.has(a.actionType) && a.approvedAt)
    .map((a) => ({ id: a.id, direction: "out" as const, kind: a.actionType, from: a.approvedBy, to: a.draft.to, subject: a.draft.subject, preview: a.draft.body.slice(0, PREVIEW_CHARS), at: a.approvedAt! }));
  const all = [...incoming, ...outgoing].sort((a, b) => b.at.localeCompare(a.at));
  return all.length ? all : null;
}

const actionView = (a: AgentAction) => ({
  id: a.id,
  status: a.status,
  createdAt: a.createdAt,
  approvedAt: a.approvedAt,
  approvedBy: a.approvedBy,
  rejectedAt: a.rejectedAt,
  rejectedBy: a.rejectedBy,
  rejectedReason: a.rejectedReason,
  error: a.error,
  totalExclVat: a.draft.totalExclVat ?? null,
});

export async function getQuotePage(orgId: string, id: string) {
  const deal = await loadDeal(orgId, id);
  if (!deal) return null;
  const { lead, quote, project } = deal;
  const parsed = leadData(lead);
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();

  const [allActions, mails, refs, customer, workspace, comments, sender, rule, settings] = await Promise.all([
    listAgentActionsSince(orgId, since),
    project ? listInboxItemsForProject(orgId, project.id, deal.quotes.map((q) => q.quote.id)) : Promise.resolve(lead ? [lead] : []),
    project
      ? getProjectExternalRefs(orgId, [project.id]).catch((err) => {
          logWarning("Sagens kobling til sagssystemet kunne ikke hentes til tilbudssiden", err);
          return new Map<string, ExternalRef>();
        })
      : Promise.resolve(new Map<string, ExternalRef>()),
    project?.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
    getWorkspace(orgId, deal.key),
    listQuoteComments(orgId, deal.key),
    quoteSender(orgId),
    project?.type ? warnOnFailure(getPricingRule(orgId, project.type), "Prisreglen kunne ikke hentes til tilbudssiden", null) : Promise.resolve(null),
    warnOnFailure(getAgentSettings(orgId), "Agentindstillingerne kunne ikke hentes til tilbudssiden", null),
  ]);
  const actions = dealActions(allActions, deal);
  const ref = project ? (refs.get(project.id) ?? null) : null;
  const quoteIds = new Set(deal.quotes.map((q) => q.quote.id));
  const responses = mails.filter((m) => m.classification === "quote_response" && m.quoteId && quoteIds.has(m.quoteId));
  const state = stateFrom(actions, responses, { quoteStatus: quote?.quote.status ?? null, projectStatus: project?.status ?? null, hasErpProject: Boolean(ref), sentAt: quote?.quote.sentAt ?? null }, quoteIds);
  const stage = resolveQuoteStage(state);

  const ws: WorkspaceData = workspace.data;
  const quoteType = ws.quoteType ?? DEFAULT_QUOTE_TYPE;
  const quoteSends = actions.filter((a) => a.actionType === "quote_send" && (!quote || a.relatedIds.quote_id === quote.quote.id));
  const latestSend = quoteSends[0] ?? null;
  const priceSource = quoteSends.find((a) => a.draft.priceSource)?.draft.priceSource ?? null;

  const agentLines = quote?.items.length ? linesFromQuoteItems(quote.items, priceSource ? PRICE_BASIS[priceSource](project?.type ?? null) : null) : null;
  const lines = ws.lines ?? agentLines;
  const riskPercent = ws.riskPercent ?? 0;
  const marginPercent = ws.marginPercent ?? 0;

  const findings = quoteType === "enterprise" && ws.analysis?.findings.length ? ws.analysis.findings : null;
  const selectedQuestions = new Set(ws.selectedQuestions ?? []);
  const questions = quoteType === "enterprise" && ws.analysis?.questions.length ? ws.analysis.questions.map((q) => ({ ...q, selected: selectedQuestions.has(q.id) })) : null;
  // Forbehold foreslået ud fra fundene, indtil brugeren har valgt selv.
  const reservations = ws.reservations ?? (findings ? findings.filter((f) => f.priority !== "low").map((f) => ({ id: `finding-${f.id}`, title: f.title, description: f.description, suggested: true, selected: true })) : null);

  const contactName = customer?.contactPerson ?? parsed?.contact_person ?? lead?.fromName ?? null;
  const subcontractorLines = (lines ?? []).filter((l) => /underentrepren/i.test(l.category));
  const groups = new Map<string, NonNullable<WorkspaceData["subcontractors"]>>();
  for (const s of ws.subcontractors ?? []) groups.set(s.trade, [...(groups.get(s.trade) ?? []), s]);

  return {
    id: deal.key,
    quoteType,
    sections: QUOTE_SECTIONS[quoteType],
    header: {
      leadId: lead?.id ?? null,
      quoteId: quote?.quote.id ?? null,
      projectId: project?.id ?? null,
      number: ref?.caseNumber ?? null,
      version: quote?.quote.version ?? null,
      customer: customer?.name ?? parsed?.customer_name ?? lead?.fromName ?? lead?.fromEmail ?? null,
      title: project?.title ?? lead?.subject ?? "Henvendelse uden emne",
      description: parsed?.description ?? null,
      stage: { ...stageLabel(stage), phase: stage },
      quoteStatus: quote?.quote.status ?? null,
      createdAt: lead?.receivedAt ?? lead?.createdAt ?? quote?.quote.createdAt ?? null,
      byAgent: project?.source === "inbox" || Boolean(lead),
    },
    review: {
      contract: {
        contract: ws.contract ?? null,
        contact: contactName || customer?.email || parsed?.contact_email
          ? { name: contactName, email: customer?.email ?? parsed?.contact_email ?? lead?.fromEmail ?? null, phone: customer?.phone ?? parsed?.contact_phone ?? null }
          : null,
        address: project?.address ?? parsed?.address ?? customer?.address ?? null,
      },
      payment: { contractForm: ws.contractForm ?? null, milestones: ws.milestones?.length ? ws.milestones : null },
      findings,
      questions,
      correspondence: correspondence(mails, actions),
      requirements: parsed?.special_requirements.length ? parsed.special_requirements : null,
    },
    pricing: {
      lines: lines?.length ? lines : null,
      source: ws.lines ? "workspace" : agentLines ? "agent" : null,
      riskPercent,
      marginPercent,
      totals: priceTotals(lines ?? [], riskPercent, marginPercent),
      confirmed: ws.quantitiesConfirmed ? { at: ws.quantitiesConfirmedAt ?? null, by: ws.quantitiesConfirmedBy ?? null } : null,
      // Agentens priser fra en prisregel indeholder allerede reglens avance.
      rule: rule ? { projectType: rule.projectType, marginPct: rule.marginPct, includedInAgentPrices: priceSource === "calculated" } : null,
    },
    subcontractors: {
      groups: groups.size ? [...groups].map(([trade, suppliers]) => ({ trade, suppliers })) : null,
      lines: subcontractorLines.length ? subcontractorLines : null,
    },
    letter: {
      reservations,
      text: ws.letter ?? null,
      // Det, siden bygger brevet af; brevet vises først, når der er en pris.
      context: {
        companyName: sender.companyName,
        validityDays: sender.validityDays,
        contactPerson: contactName,
        customer: customer?.name ?? parsed?.customer_name ?? null,
        address: project?.address ?? parsed?.address ?? null,
        description: parsed?.description ?? project?.title ?? lead?.subject ?? null,
        // Agentens tilbudsmail, hvis den har skrevet en.
        agentDraft: latestSend?.draft.body ?? null,
      },
    },
    approval: {
      threshold: approvalThreshold(settings?.quoteApprovalThreshold ?? null),
      action: latestSend ? actionView(latestSend) : null,
      // Tilbuddet kan ikke sendes til godkendelse igen, når det er sendt eller afgjort.
      locked: quote ? quote.quote.status !== "udkast" : false,
      lockedReason: quote && quote.quote.status !== "udkast" ? `Tilbuddet er ${quote.quote.status}.` : null,
    },
    erp: ref ? { system: SOURCE_NAMES[ref.system] ?? ref.system, caseId: ref.caseId, caseNumber: ref.caseNumber, syncedAt: ref.syncedAt } : null,
    comments,
    updatedAt: workspace.updatedAt,
  };
}

export type QuotePage = NonNullable<Awaited<ReturnType<typeof getQuotePage>>>;

// "Send til godkendelse": posterne bliver tilbuddets linjer (med risikotillæg og avance fordelt), og tilbudsmailen med brevet
// gemmes som en ventende quote_send, så tilbuddet står på Godkendelser > Tilbud. Venter der allerede en, rettes den. En henvendelse
// uden tilbud bliver først til kunde, sag og tilbud (create_quote_from_lead). Intet sendes til kunden herfra.
export async function submitQuoteForApproval(user: User, orgId: string, id: string, letter: string) {
  const deal = await loadDeal(orgId, id);
  if (!deal) throw new QuotePageError("Tilbuddet findes ikke.", 404);
  const { data: ws } = await getWorkspace(orgId, deal.key);
  if (!ws.quantitiesConfirmed) throw new QuotePageError("Bekræft mængderne under Mængder og pris, før tilbuddet sendes til godkendelse.", 409);
  const lines = ws.lines;
  if (!lines?.length) throw new QuotePageError("Tilbuddet har ingen poster.", 409);
  const totals = priceTotals(lines, ws.riskPercent ?? 0, ws.marginPercent ?? 0);
  if (Math.round(totals.total) <= 0) throw new QuotePageError("Tilbuddet har ingen pris.", 409);
  const items = pricedQuoteItems(lines, totals);

  let quoteId: string;
  let projectId: string | null = deal.project?.id ?? null;
  let customerId: string | null = deal.project?.customerId ?? null;
  if (deal.quote) {
    if (deal.quote.quote.status !== "udkast") throw new QuotePageError(`Tilbuddet er allerede ${deal.quote.quote.status} og kan ikke sendes til godkendelse igen.`, 409);
    quoteId = deal.quote.quote.id;
    // De nye linjer oprettes før de gamle slettes, så tilbuddet aldrig står uden linjer.
    await createQuoteItems(orgId, quoteId, items);
    for (const old of deal.quote.items) await deleteQuoteItem(orgId, old.id);
  } else if (deal.lead && !deal.lead.processed) {
    const created = await createQuoteFromLead(orgId, { inbox_item_id: deal.lead.id }, items, undefined, user.email);
    quoteId = created.quoteId;
    projectId = created.projectId;
    customerId = created.customer.id;
  } else {
    throw new QuotePageError("Henvendelsen er behandlet uden et tilbud. Opret tilbuddet i chatten.", 409);
  }

  const [mail, pdf, settings] = await Promise.all([
    buildQuoteEmail(orgId, { quote_id: quoteId, custom_message: letter }),
    buildQuotePdf(quoteId, orgId),
    getAgentSettings(orgId),
  ]);
  const draft: AgentActionDraft = {
    to: mail.to,
    subject: mail.subject,
    body: withSignature(letter, settings.signature),
    attachment: pdf?.fileName,
    totalExclVat: Math.round(totals.total),
    priceSource: "user",
  };

  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
  const pending = (await listAgentActionsSince(orgId, since, ["quote_send"])).find((a) => a.status === "pending_approval" && a.relatedIds.quote_id === quoteId);
  const action = pending
    ? await updateAgentActionDraft(orgId, pending.id, draft)
    : await createAgentAction(orgId, {
        mailboxUser: user.email,
        inboxItemId: deal.lead?.id ?? null,
        actionType: "quote_send",
        relatedIds: {
          ...(deal.lead ? { lead_id: deal.lead.id } : {}),
          ...(customerId ? { customer_id: customerId } : {}),
          ...(projectId ? { project_id: projectId } : {}),
          quote_id: quoteId,
        },
        draft,
      });
  if (!action) throw new QuotePageError("Tilbudsmailen er godkendt eller afvist imens. Hent siden igen.", 409);
  return { actionId: action.id, quoteId, updated: Boolean(pending), totalExclVat: draft.totalExclVat };
}
