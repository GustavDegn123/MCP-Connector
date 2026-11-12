import {
  type AgentAction,
  type AgentActionDraft,
  type AgentActionType,
  claimForApproval,
  getAgentAction,
  listAgentActions,
  listDecidedSince,
  rejectAgentAction,
  releaseAfterFailure,
  updateAgentActionDraft,
} from "../../db/agent-actions.js";
import { getCustomer } from "../../db/customers.js";
import { getInboxItem, setInboxItemProcessed } from "../../db/inbox.js";
import { getProject } from "../../db/projects.js";
import { estimatedLineTotal, getQuoteItems, updateQuoteItemFields } from "../../db/quote-items.js";
import { getQuoteWithItems } from "../../db/quotes.js";
import { getSyncedContact, getSyncedInvoicesByIds } from "../../db/sync.js";
import type { User } from "../../db/users.js";
import { danishMidnight, mondayOf, today } from "../../lib/listing.js";
import { errorMessage, warnOnFailure } from "../../lib/log.js";
import { recordAudit, withConnection } from "../../services/index.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
import { recordQuoteDecision } from "../../jobs/sales-pipeline.js";
import { sendQuoteFollowup } from "./followups.js";
import { amountFormat, capitalize, sendQuoteEmail } from "./quote-email.js";

// Godkendelse af salgsagentens forberedte mails (jobs/process-lead.ts og sales-pipeline.ts): "Godkend" sender mailen fra den
// godkendende brugers Outlook — tilbudsmailen med PDF via sendQuoteEmail, opfølgningen via sendQuoteFollowup (som tæller
// tilbuddets followup_count op), ellers mailen som den er — og "Afvis" dropper den og logger årsagen. status_update er kun en
// notifikation og kan hverken godkendes eller afvises.
// Kun en ventende handling kan godkendes, og godkendelsen låses før afsendelsen, så mailen aldrig sendes to gange. Fejler
// afsendelsen, venter handlingen igen med fejlen. Alt sker i brugerens organisation.

// Forventelige stop med HTTP-status; beskeden vises direkte for brugeren.
export class AgentActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "AgentActionError";
  }
}

const DECIDED = { approved: "godkendt", rejected: "afvist" } as const;

// Til audit-loggen (og dermed aktivitetsloggen, inbox/agents.ts) og dens beskrivelse.
const SENT: Record<Exclude<AgentActionType, "status_update">, { audit: string; label: string }> = {
  quote_send: { audit: "quote.send_email", label: "tilbudsmail" },
  followup: { audit: "quote.followup", label: "opfølgning" },
  reply_draft: { audit: "agent.reply_sent", label: "svar" },
  reply_to_question: { audit: "agent.reply_sent", label: "svar" },
  payment_reminder: { audit: "agent.payment_reminder_sent", label: "betalingspåmindelse" },
};

async function pendingOrThrow(orgId: string, id: string): Promise<AgentAction> {
  const action = await getAgentAction(orgId, id);
  if (!action) throw new AgentActionError("Handlingen findes ikke.", 404);
  if (action.actionType === "status_update") throw new AgentActionError("En statusopdatering skal ikke godkendes.", 409);
  if (action.status !== "pending_approval") throw new AgentActionError(`Handlingen er allerede ${DECIDED[action.status]}.`, 409);
  return action;
}

// Hvem mailen handler om: kunden på sagen, afsenderen af henvendelsen eller fakturaens kontakt, ellers modtagerens email.
// source er systemet, data kommer fra, som connector-nøgle: "outlook" for mails, fakturaens system (fx "economic") for
// betalingspåmindelser og "construction" for platformens egne sager og tilbud (fx en opfølgning).
async function customerAndSource(
  orgId: string,
  action: AgentAction,
  lead: Awaited<ReturnType<typeof getInboxItem>>,
  customerId: string | null | undefined,
): Promise<{ customer: string; source: string }> {
  if (action.actionType === "payment_reminder" && action.relatedIds.invoice_id) {
    const [invoice] = await getSyncedInvoicesByIds(orgId, [action.relatedIds.invoice_id]);
    const contact = invoice?.contactExternalId ? await getSyncedContact(orgId, invoice.source, invoice.contactExternalId) : null;
    return { customer: contact?.name ?? action.draft.to, source: invoice?.source ?? "construction" };
  }
  const customer = customerId ? await getCustomer(orgId, customerId) : null;
  return { customer: customer?.name ?? lead?.fromName ?? action.draft.to, source: lead ? "outlook" : "construction" };
}

// Hvad kortet på Godkendelser-siden viser: mailen, mailen den svarer på (henvendelse eller kundesvar), tilbuddets sag og linjeposter,
// kunden og kilden. Opslag, der fejler, giver et kort uden detaljen i stedet for at vælte hele listen.
export async function agentActionViews(orgId: string, actions: AgentAction[]) {
  return Promise.all(
    actions.map(async (action) => {
      const leadId = action.inboxItemId ?? action.relatedIds.lead_id;
      const [lead, quote, project] = await Promise.all([
        leadId ? getInboxItem(orgId, leadId) : Promise.resolve(null),
        action.relatedIds.quote_id ? getQuoteWithItems(orgId, action.relatedIds.quote_id) : Promise.resolve(null),
        action.relatedIds.project_id ? getProject(orgId, action.relatedIds.project_id) : Promise.resolve(null),
      ]);
      const { customer, source } = await warnOnFailure(
        customerAndSource(orgId, action, lead, action.relatedIds.customer_id ?? project?.customerId),
        `Kunde til agent-handling ${action.id} kunne ikke slås op`,
        { customer: action.draft.to, source: "construction" },
      );
      return {
        id: action.id,
        type: action.actionType,
        status: action.status,
        createdAt: action.createdAt,
        customer,
        source,
        mail: action.draft,
        error: action.error,
        decided: action.approvedAt
          ? { at: action.approvedAt, by: action.approvedBy }
          : action.rejectedAt
            ? { at: action.rejectedAt, by: action.rejectedBy, reason: action.rejectedReason }
            : null,
        lead: lead ? { id: lead.id, classification: lead.classification, fromName: lead.fromName, fromEmail: lead.fromEmail, subject: lead.subject, preview: lead.bodyPreview, receivedAt: lead.receivedAt } : null,
        project: project ? { id: project.id, title: project.title } : null,
        quote: quote
          ? {
              id: quote.quote.id,
              status: quote.quote.status,
              items: quote.items.map((item) => ({ id: item.id, description: item.description, amount: estimatedLineTotal(item) })),
              totalExclVat: quote.totals.estimatedTotal,
              // Linjerne kan rettes enkeltvis (eller skaleres til en ny pris) i køen, når de alle har fast pris.
              linesEditable: quote.items.length > 0 && quote.items.every(fixedPriceOnly),
            }
          : null,
      };
    }),
  );
}

export type AgentActionView = Awaited<ReturnType<typeof agentActionViews>>[number];

// --- Godkendelser-siden: alt, der venter, i én liste med faner ---

// Fanerne på Godkendelser-siden. Rækkefølgen er fanernes; "Alle" er summen.
export const APPROVAL_CATEGORIES = ["mail", "quote", "billing"] as const;
export type ApprovalCategory = (typeof APPROVAL_CATEGORIES)[number];

// Alle typer, agenten laver til godkendelse (AGENT_ACTION_TYPES; oprettes i jobs/process-lead.ts, lead-thread.ts og
// sales-pipeline.ts). status_update er kun en notifikation og venter aldrig. Fakturaoprettelse og sager i ERP-systemet er
// ikke agent-handlinger: accepterede tilbud bliver til sager automatisk (jobs/sync-external.ts). En ny type uden kategori
// står under Mail, indtil den får sin egen.
const APPROVAL_CATEGORY_OF: Record<Exclude<AgentActionType, "status_update">, ApprovalCategory> = {
  // Svar på nye henvendelser: beder om manglende oplysninger (opklaringsmail).
  reply_draft: "mail",
  // Svar til en kunde, der spørger til eller vil forhandle om et tilbud.
  reply_to_question: "mail",
  // Tilbud klar til afsendelse med PDF.
  quote_send: "quote",
  // Opfølgning på et tilbud, kunden ikke har svaret på.
  followup: "quote",
  // Rykker for en forfalden faktura fra regnskabssystemet.
  payment_reminder: "billing",
};

const kr = (amount: number) => `${amountFormat.format(amount)} kr.`;

// Én sætning om, hvad agenten har gjort og foreslår; vises på kortet over knapperne.
export function approvalSummary(view: AgentActionView): string {
  const { mail, customer } = view;
  switch (view.type) {
    case "quote_send": {
      const total = mail.totalExclVat ?? view.quote?.totalExclVat;
      const base = `Agenten har lavet et tilbud${total ? ` på ${kr(total)} ekskl. moms` : ""} og vil sende det med PDF til ${customer}.`;
      if (mail.priceSource === "ai_estimate") return `${base} Prisen er et AI-estimat, så ret den, før du sender.`;
      if (mail.priceSource === "calculated") return `${base} Prisen er beregnet ud fra jeres prisregler og tidligere sager.`;
      return base;
    }
    case "followup":
      return `${mail.followupNumber === 2 ? "Sidste opfølgning" : mail.followupNumber === 1 ? "Første opfølgning" : "Opfølgning"} på et tilbud, ${customer} ikke har svaret på.`;
    case "reply_draft":
      return mail.missing?.length
        ? `Henvendelsen mangler: ${mail.missing.join(", ")}. Agenten har skrevet et svar, der beder om oplysningerne.`
        : `Agenten har skrevet et svar på henvendelsen fra ${customer}.`;
    case "reply_to_question":
      if (mail.decision === "accepted") return `${customer} ser ud til at acceptere tilbuddet. Agenten har skrevet en tak; når du godkender, sendes svaret, og accepten registreres.`;
      if (mail.decision === "rejected") return `${customer} ser ud til at afvise tilbuddet. Agenten har skrevet et svar; når du godkender, sendes det, og afslaget registreres.`;
      if (mail.responseType === "accepted") return `${customer} har accepteret tilbuddet, og accepten er registreret. Agenten har skrevet en tak.`;
      if (mail.responseType === "rejected") return `${customer} har afvist tilbuddet, og afslaget er registreret. Agenten har skrevet et svar.`;
      if (mail.responseType === "negotiation") return `${customer} vil forhandle om tilbuddet. Agenten har skrevet et svar.`;
      if (mail.responseType === "question") return `${customer} har et spørgsmål til tilbuddet. Agenten har skrevet et svar.`;
      if (mail.responseType === "unclear") return `Det er ikke tydeligt, hvad ${customer} svarer. Agenten har skrevet et svar, der beder kunden bekræfte.`;
      return `${customer} har svaret på tilbuddet. Agenten har skrevet et svar.`;
    case "payment_reminder": {
      const inv = mail.invoice;
      if (!inv) return `Agenten har skrevet en betalingspåmindelse til ${customer}.`;
      const what = `Faktura ${inv.number ? `nr. ${inv.number}` : "uden nummer"}${typeof inv.amount === "number" ? ` på ${kr(inv.amount)}` : ""}`;
      return `${what} er ${inv.daysOverdue} ${inv.daysOverdue === 1 ? "dag" : "dage"} over forfald. Agenten har skrevet en betalingspåmindelse.`;
    }
    default:
      return mail.subject;
  }
}

// Alle ventende handlinger, nyeste først, med fanens kategori og et resumé, plus antal pr. fane til badges.
export async function approvalQueue(orgId: string) {
  const pending = (await listAgentActions(orgId, { status: "pending_approval" })).filter((a) => a.actionType !== "status_update");
  const views = await agentActionViews(orgId, pending);
  const actions = views.map((view) => ({
    ...view,
    category: APPROVAL_CATEGORY_OF[view.type as keyof typeof APPROVAL_CATEGORY_OF] ?? ("mail" as const),
    summary: approvalSummary(view),
  }));
  const counts = { all: actions.length, mail: 0, quote: 0, billing: 0 };
  for (const action of actions) counts[action.category] += 1;
  return { total: actions.length, counts, actions };
}

// Tallene til badget i sidebaren (pending) og statistik. "Sendt denne uge" er godkendte (og dermed sendte) mails fra mandag kl. 0 dansk tid.
export async function agentActionStats(orgId: string) {
  const day = today();
  const midnight = danishMidnight(day).toISOString();
  const monday = danishMidnight(mondayOf(day)).toISOString();
  const [pending, decided] = await Promise.all([listAgentActions(orgId, { status: "pending_approval" }), listDecidedSince(orgId, monday)]);
  const approved = decided.filter((a) => a.status === "approved" && a.approvedAt);
  return {
    pending: pending.length,
    approvedToday: approved.filter((a) => a.approvedAt! >= midnight).length,
    rejectedToday: decided.filter((a) => a.status === "rejected" && a.rejectedAt && a.rejectedAt >= midnight).length,
    sentThisWeek: approved.filter((a) => a.approvedAt! >= monday).length,
  };
}

export const MAX_DRAFT_BODY_CHARS = 5000;

export const MAX_SUBJECT_CHARS = 300;

export interface DraftLine {
  id: string;
  description: string;
  amount: number;
}

export interface DraftEdit {
  body: string;
  // Mailens emne; ikke for opfølgninger, hvis emne sættes ved afsendelsen.
  subject?: string;
  // Kun tilbud: ny samlet pris ekskl. moms; linjerne skaleres proportionalt. Ignoreres, når lines er sat.
  totalExclVat?: number;
  // Kun tilbud: hver linjes tekst og beløb ekskl. moms; prisen bliver summen.
  lines?: DraftLine[];
}

// Linjer med fast pris er dem, agenten laver; linjer prissat på timer og materialer rettes på sagen.
function fixedPriceOnly(item: { estimatedHours: number | null; hourlyRate: number | null; estimatedMaterials: number | null }): boolean {
  return !(item.estimatedHours || item.hourlyRate || item.estimatedMaterials);
}

async function fixedPriceItems(orgId: string, quoteId: string) {
  const items = await getQuoteItems(orgId, quoteId);
  if (!items.length) throw new AgentActionError("Tilbuddet findes ikke.", 404);
  if (!items.every(fixedPriceOnly)) throw new AgentActionError("Tilbuddets linjer er prissat på timer og materialer. Ret prisen på sagen i stedet.", 409);
  return items;
}

// Brugerens linjer erstatter tilbuddets: samme linjer (efter id), ny tekst og nyt beløb. Den nye pris, eller null, hvis intet er
// ændret.
async function setQuoteLines(orgId: string, quoteId: string, lines: DraftLine[]): Promise<number | null> {
  const items = await fixedPriceItems(orgId, quoteId);
  const byId = new Map(items.map((item) => [item.id, item]));
  if (lines.length !== items.length || new Set(lines.map((l) => l.id)).size !== lines.length || lines.some((l) => !byId.has(l.id))) {
    throw new AgentActionError("Tilbuddets linjer er ændret imens. Hent siden igen.", 409);
  }
  const changed = lines.filter((line) => {
    const item = byId.get(line.id)!;
    return item.description !== line.description.trim() || (item.fixedPrice ?? 0) !== Math.round(line.amount);
  });
  if (!changed.length) return null;
  for (const line of changed) await updateQuoteItemFields(orgId, line.id, { description: line.description.trim(), fixedPrice: Math.round(line.amount) });
  return lines.reduce((sum, line) => sum + Math.round(line.amount), 0);
}

// Tilbuddets linjer skaleres, så de summer til den nye pris; afrundingsresten lægges på den sidste.
async function scaleQuoteTo(orgId: string, quoteId: string, total: number): Promise<number> {
  const items = await fixedPriceItems(orgId, quoteId);
  const target = Math.round(total);
  const current = items.reduce((sum, item) => sum + (item.fixedPrice ?? 0), 0);
  let rest = target;
  for (const [i, item] of items.entries()) {
    const amount = i === items.length - 1 ? rest : Math.round(current > 0 ? (target * (item.fixedPrice ?? 0)) / current : target / items.length);
    rest -= amount;
    await updateQuoteItemFields(orgId, item.id, { fixedPrice: amount });
  }
  return target;
}

// Tilbudsmailens "Tilbudssum: … kr. ekskl. moms" følger den nye pris; en mail uden linjen er uændret.
const withTotal = (body: string, total: number) => body.replace(/Tilbudssum: [^\n]*? kr\. ekskl\. moms/, `Tilbudssum: ${amountFormat.format(total)} kr. ekskl. moms`);

// Brugerens rettelse af udkastet før godkendelse: emnet og teksten sendes, som de står, og nye tilbudslinjer eller en ny
// tilbudspris rettes også i selve tilbuddet (og dermed i PDF'en).
export async function editAgentActionDraft(orgId: string, id: string, edit: DraftEdit): Promise<AgentActionView> {
  const action = await getAgentAction(orgId, id);
  if (!action) throw new AgentActionError("Handlingen findes ikke.", 404);
  if (action.actionType === "status_update") throw new AgentActionError("En statusopdatering har ingen mail at rette.", 409);
  if (action.status !== "pending_approval") throw new AgentActionError(`Handlingen er allerede ${DECIDED[action.status]} og kan ikke rettes.`, 409);
  let patch: Partial<AgentActionDraft> = { body: edit.body };
  if (edit.subject !== undefined && edit.subject !== action.draft.subject) {
    if (action.actionType === "followup") throw new AgentActionError("Opfølgningens emne sættes ved afsendelsen og kan ikke rettes.", 409);
    patch.subject = edit.subject;
  }
  const quoteId = action.relatedIds.quote_id;
  const pricing = edit.lines !== undefined || (edit.totalExclVat !== undefined && Math.round(edit.totalExclVat) !== action.draft.totalExclVat);
  if (pricing && (action.actionType !== "quote_send" || !quoteId)) throw new AgentActionError("Kun et tilbud har en pris, der kan rettes.", 409);
  const total = !pricing ? null : edit.lines ? await setQuoteLines(orgId, quoteId!, edit.lines) : await scaleQuoteTo(orgId, quoteId!, edit.totalExclVat!);
  if (total !== null) {
    patch = { ...patch, body: withTotal(edit.body, total), totalExclVat: total, priceSource: "user" };
  }
  const updated = await updateAgentActionDraft(orgId, id, patch);
  if (!updated) throw new AgentActionError("Handlingen er godkendt eller afvist imens og kan ikke rettes.", 409);
  return (await agentActionViews(orgId, [updated]))[0]!;
}

export async function approveAgentAction(user: User, orgId: string, id: string) {
  const action = await pendingOrThrow(orgId, id);
  // Tokenet hentes før låsen via service layer'et (org-tjek og token): uden Outlook-forbindelse, eller med Outlook slået fra,
  // forbliver handlingen ventende uden fejl.
  let token: string;
  try {
    token = await withConnection({ userId: user.email, channel: "web" }, "outlook", async (t) => t);
  } catch (err) {
    throw new AgentActionError(errorMessage(err), 400);
  }
  if (!(await claimForApproval(orgId, id, user.email))) throw new AgentActionError("Handlingen er allerede godkendt eller afvist.", 409);

  let result: Record<string, unknown>;
  try {
    const quoteId = action.relatedIds.quote_id;
    if ((action.actionType === "quote_send" || action.actionType === "followup") && !quoteId) throw new Error("Handlingen mangler sit tilbud.");
    if (action.actionType === "quote_send") {
      result = await sendQuoteEmail(orgId, token, { quote_id: quoteId!, custom_message: action.draft.body }, { subject: action.draft.subject });
    } else if (action.actionType === "followup") {
      result = await sendQuoteFollowup(orgId, token, { quote_id: quoteId!, custom_message: action.draft.body });
    } else {
      await sendMessage(token, sendMessageSchema.parse({ to: [action.draft.to], subject: action.draft.subject, body: action.draft.body }));
      result = { sent: true, message: `${capitalize(SENT[action.actionType as keyof typeof SENT].label)} sendt til ${action.draft.to}`, to: action.draft.to };
    }
  } catch (err) {
    await releaseAfterFailure(orgId, id, errorMessage(err));
    throw err;
  }

  // Kunden har fået svar: henvendelsen eller kundesvaret er håndteret, til kunden skriver igen.
  if ((action.actionType === "reply_draft" || action.actionType === "reply_to_question") && action.inboxItemId) {
    await warnOnFailure(setInboxItemProcessed(orgId, action.inboxItemId, true), `Henvendelse ${action.inboxItemId} kunne ikke markeres som håndteret`, null);
  }
  // Et svar på en accept eller et afslag, agenten ikke selv var sikker nok på: godkendelsen registrerer også afgørelsen.
  if (action.actionType === "reply_to_question" && action.draft.decision) result = { ...result, ...(await registerDecision(user, orgId, action)) };
  await recordAudit({
    channel: "web",
    org_id: orgId,
    user_id: user.email,
    connector: "outlook",
    action: SENT[action.actionType as keyof typeof SENT].audit,
    tool_name: "approve_agent_action",
    description: `Godkendte agentens ${SENT[action.actionType as keyof typeof SENT].label} til ${action.draft.to}`,
    input: { agent_action_id: id, quote_id: action.relatedIds.quote_id, project_id: action.relatedIds.project_id },
    output: result,
    confirmed: true,
  });
  return { ...result, actionId: id, status: "approved" as const };
}

// Registrerer kundens accept eller afslag efter et godkendt svar (samme virkning som når agenten gør det selv). Mailen er sendt,
// så en afgørelse, der ikke kan registreres (tilbuddet er ikke længere sendt), står kun i beskeden.
async function registerDecision(user: User, orgId: string, action: AgentAction): Promise<{ quoteStatus: string | null; message?: string }> {
  const item = action.inboxItemId ? await getInboxItem(orgId, action.inboxItemId) : null;
  const decision = action.draft.decision!;
  const recorded = item
    ? await warnOnFailure(
        recordQuoteDecision({ orgId, userId: user.email, channel: "web" }, item, { response_type: decision, confidence: 1, summary: "", lost_reason: null }),
        `Afgørelsen på kundesvar ${item.id} kunne ikke registreres`,
        null,
      )
    : null;
  if (recorded?.quoteStatus) return { quoteStatus: recorded.quoteStatus, message: `Svar sendt til ${action.draft.to}, og tilbuddet er registreret som ${recorded.quoteStatus}` };
  return { quoteStatus: null, message: `Svar sendt til ${action.draft.to}. Tilbuddets status blev ikke ændret, fordi det ikke længere er sendt.` };
}

export async function rejectAgentActionById(user: User, orgId: string, id: string, reason: string | null) {
  await pendingOrThrow(orgId, id);
  const action = await rejectAgentAction(orgId, id, user.email, reason);
  if (!action) throw new AgentActionError("Handlingen er allerede godkendt eller afvist.", 409);
  // Brugeren har valgt ikke at svare kunden: kundesvaret er håndteret og står ikke længere på chattens startskærm.
  if (action.actionType === "reply_to_question" && action.inboxItemId) {
    await warnOnFailure(setInboxItemProcessed(orgId, action.inboxItemId, true), `Kundesvar ${action.inboxItemId} kunne ikke markeres som håndteret`, null);
  }
  await recordAudit({
    channel: "web",
    org_id: orgId,
    user_id: user.email,
    connector: "inbox",
    action: "agent.action_rejected",
    tool_name: "reject_agent_action",
    description: `Afviste agentens ${SENT[action.actionType as keyof typeof SENT].label} til ${action.draft.to}`,
    input: { agent_action_id: id, reason },
    output: { message: `Mail til ${action.draft.to} afvist${reason ? `: ${reason}` : ""}` },
    confirmed: true,
  });
  return { actionId: id, status: "rejected" as const, reason };
}
