import {
  type AgentAction,
  type AgentActionDraft,
  type AgentActionType,
  claimForApproval,
  getAgentAction,
  listAgentActions,
  listAgentActionsSince,
  listDecidedSince,
  rejectAgentAction,
  releaseAfterFailure,
  updateAgentActionDraft,
} from "../../db/agent-actions.js";
import { logAudit } from "../../db/audit.js";
import { getCustomer } from "../../db/customers.js";
import { getInboxItem, setInboxItemProcessed } from "../../db/inbox.js";
import { getProject } from "../../db/projects.js";
import { estimatedLineTotal, getQuoteItems, updateQuoteItemFields } from "../../db/quote-items.js";
import { getQuoteWithItems } from "../../db/quotes.js";
import { getSyncedContact, getSyncedInvoicesByIds } from "../../db/sync.js";
import type { User } from "../../db/users.js";
import { danishMidnight, mondayOf, today } from "../../lib/listing.js";
import { errorMessage, warnOnFailure } from "../../lib/log.js";
import { refreshTokenIfNeeded } from "../microsoft/auth.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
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

// Hvad kortet på Agenter-siden viser: mailen, mailen den svarer på (henvendelse eller kundesvar), tilbuddets sag og linjeposter,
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
              items: quote.items.map((item) => ({ description: item.description, amount: estimatedLineTotal(item) })),
              totalExclVat: quote.totals.estimatedTotal,
            }
          : null,
      };
    }),
  );
}

export type AgentActionView = Awaited<ReturnType<typeof agentActionViews>>[number];

// --- Agenter-siden: køen, tallene og rettelser ---

// Køens kategorier i den rækkefølge, de haster: penge først, så nye tilbud, kundesvar (inkl. opklarende svar på nye
// henvendelser) og opfølgning. Statusopdateringer er en feed for sig.
export const AGENT_CATEGORIES = [
  { key: "payment_reminder", types: ["payment_reminder"] },
  { key: "quote_send", types: ["quote_send"] },
  { key: "replies", types: ["reply_to_question", "reply_draft"] },
  { key: "followup", types: ["followup"] },
] as const satisfies readonly { key: string; types: readonly AgentActionType[] }[];

const STATUS_FEED_DAYS = 14;
const STATUS_FEED_LIMIT = 20;

// Ventende handlinger pr. kategori (ældste først, så det, der har ventet længst, står øverst) og de seneste statusopdateringer.
export async function pendingAgentQueue(orgId: string, now = new Date()) {
  const [pending, recent] = await Promise.all([
    listAgentActions(orgId, { status: "pending_approval" }),
    listAgentActionsSince(orgId, new Date(now.getTime() - STATUS_FEED_DAYS * 86_400_000).toISOString(), ["status_update"]),
  ]);
  const statusUpdates = recent.slice(0, STATUS_FEED_LIMIT);
  const views = await agentActionViews(orgId, [...pending, ...statusUpdates]);
  const pendingViews = views.slice(0, pending.length).reverse();
  return {
    total: pending.length,
    categories: AGENT_CATEGORIES.map(({ key, types }) => {
      const actions = pendingViews.filter((a) => (types as readonly string[]).includes(a.type));
      return { key, count: actions.length, actions };
    }),
    statusUpdates: views.slice(pending.length),
  };
}

// Tallene øverst på Agenter-siden. "Sendt denne uge" er godkendte (og dermed sendte) mails fra mandag kl. 0 dansk tid.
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

export interface DraftEdit {
  body: string;
  // Kun tilbud: ny samlet pris ekskl. moms.
  totalExclVat?: number;
}

// Tilbuddets linjer skaleres, så de summer til den nye pris; afrundingsresten lægges på den sidste. Kun linjer med fast pris
// kan skaleres (dem laver agenten); linjer prissat på timer og materialer rettes på sagen.
async function scaleQuoteTo(orgId: string, quoteId: string, total: number): Promise<number> {
  const items = await getQuoteItems(orgId, quoteId);
  if (!items.length) throw new AgentActionError("Tilbuddet findes ikke.", 404);
  if (items.some((item) => item.estimatedHours || item.hourlyRate || item.estimatedMaterials)) {
    throw new AgentActionError("Tilbuddets linjer er prissat på timer og materialer. Ret prisen på sagen i stedet.", 409);
  }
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

// Brugerens rettelse af udkastet før godkendelse: teksten sendes, som den står, og en ny tilbudspris rettes også i selve
// tilbuddet (og dermed i PDF'en).
export async function editAgentActionDraft(orgId: string, id: string, edit: DraftEdit): Promise<AgentActionView> {
  const action = await getAgentAction(orgId, id);
  if (!action) throw new AgentActionError("Handlingen findes ikke.", 404);
  if (action.actionType === "status_update") throw new AgentActionError("En statusopdatering har ingen mail at rette.", 409);
  if (action.status !== "pending_approval") throw new AgentActionError(`Handlingen er allerede ${DECIDED[action.status]} og kan ikke rettes.`, 409);
  let patch: Partial<AgentActionDraft> = { body: edit.body };
  if (edit.totalExclVat !== undefined && Math.round(edit.totalExclVat) !== action.draft.totalExclVat) {
    const quoteId = action.relatedIds.quote_id;
    if (action.actionType !== "quote_send" || !quoteId) throw new AgentActionError("Kun et tilbud har en pris, der kan rettes.", 409);
    const total = await scaleQuoteTo(orgId, quoteId, edit.totalExclVat);
    patch = { body: withTotal(edit.body, total), totalExclVat: total, priceSource: "user" };
  }
  const updated = await updateAgentActionDraft(orgId, id, patch);
  if (!updated) throw new AgentActionError("Handlingen er godkendt eller afvist imens og kan ikke rettes.", 409);
  return (await agentActionViews(orgId, [updated]))[0]!;
}

export async function approveAgentAction(user: User, orgId: string, id: string) {
  const action = await pendingOrThrow(orgId, id);
  // Tokenet hentes før låsen: uden Outlook-forbindelse forbliver handlingen ventende uden fejl.
  let token: string;
  try {
    token = await refreshTokenIfNeeded(user.email);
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
  await logAudit({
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

export async function rejectAgentActionById(user: User, orgId: string, id: string, reason: string | null) {
  await pendingOrThrow(orgId, id);
  const action = await rejectAgentAction(orgId, id, user.email, reason);
  if (!action) throw new AgentActionError("Handlingen er allerede godkendt eller afvist.", 409);
  await logAudit({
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
