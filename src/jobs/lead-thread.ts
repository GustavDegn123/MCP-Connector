import * as z from "zod/v4";
import { buildQuoteEmail } from "../connectors/inbox/quote-email.js";
import { createQuoteFromLead } from "../connectors/inbox/quote-from-lead.js";
import { type AgentAction, createAgentAction, listAgentActionsSince } from "../db/agent-actions.js";
import { getInboxItem, type InboxItem, leadSchema, listInboxItems, markProcessed } from "../db/inbox.js";
import { calculateEstimate } from "../db/project-estimates.js";
import { getFollowupState } from "../db/quote-followups.js";
import { listPricingRules, type PricingRule } from "../db/pricing-rules.js";
import { DEFAULT_TIME_ZONE, formatDKK } from "../lib/format.js";
import { logWarning } from "../lib/log.js";
import { buildQuotePdf, quoteSender } from "../lib/quote-pdf.js";
import { type AgentContext, askForJson, type EmailInput, isReply, withSignature } from "./agent-common.js";
import { allocateLines, type LeadOutcome, withPriceSources } from "./process-lead.js";
import { aiEstimatePriceSource, priceSourceFromEstimate } from "../db/price-sources.js";

// Tråde med en henvendelse: agenten har bedt kunden om flere oplysninger (reply_draft, godkendt og sendt), og kunden svarer.
// Tråden findes ud fra agentens egne handlinger: alle handlinger i en tråd har den oprindelige henvendelse som related_ids.lead_id.
// En tråd venter på kunden, når agentens seneste mail i tråden er godkendt (sendt), og der endnu ikke er lavet et tilbud eller
// en statusopdatering. Kundens svar matches på afsenderens email (Outlook-mails hentes uden tråd-id), og Claude afgør ud fra
// hele samtalen, om svaret er nok til et tilbud, mangler noget, er et spørgsmål, et nej tak, eller slet ikke hører til tråden.
// Som alt andet fra agenten venter mailen til kunden på brugerens godkendelse.

const THREAD_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_TEXT_CHARS = 3000;
const MAX_LINES = 6;

// Handlingerne, der indgår i en tråd. quote_send og status_update lukker den.
const THREAD_TYPES = ["reply_draft", "reply_to_question", "quote_send", "status_update"] as const;
const REPLY_TYPES = new Set(["reply_draft", "reply_to_question"]);

export interface LeadThread {
  // Den oprindelige henvendelse.
  lead: InboxItem;
  // Agentens seneste sendte mail i tråden; næste handling peger på den (related_ids.previous_action_id).
  anchor: AgentAction;
  // Samtalen i rækkefølge: kundens mails og agentens sendte svar.
  messages: { from: "kunde" | "os"; at: string; text: string }[];
}

// Organisationens tråde, der venter på kundens svar, pr. kundens email (små bogstaver).
export async function findAwaitingThreads(orgId: string, now = new Date()): Promise<Map<string, LeadThread>> {
  const actions = await listAgentActionsSince(orgId, new Date(now.getTime() - THREAD_DAYS * DAY_MS).toISOString(), THREAD_TYPES);
  const byLead = new Map<string, AgentAction[]>();
  for (const action of actions) {
    const leadId = action.relatedIds.lead_id;
    if (leadId) byLead.set(leadId, [...(byLead.get(leadId) ?? []), action]);
  }

  const threads = new Map<string, LeadThread>();
  for (const [leadId, list] of byLead) {
    // Et tilbud (også et svar på et tilbud) eller en statusopdatering betyder, at tråden er videre end henvendelsen.
    if (list.some((a) => !REPLY_TYPES.has(a.actionType) || a.relatedIds.quote_id)) continue;
    const ordered = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const latest = ordered.at(-1)!;
    // Agentens seneste mail skal være sendt: venter den stadig eller er den afvist, venter vi ikke på kunden.
    if (latest.status !== "approved") continue;
    const sent = ordered.filter((a) => a.status === "approved");
    const lead = await getInboxItem(orgId, leadId);
    if (!lead) continue;
    // Hver sendt mail svarede på en kundemail (inbox_item_id): først henvendelsen, så kundens svar.
    const customerMails = await Promise.all(sent.map((a) => (a.inboxItemId && a.inboxItemId !== lead.id ? getInboxItem(orgId, a.inboxItemId) : Promise.resolve(lead))));
    const messages: LeadThread["messages"] = [];
    const seen = new Set<string>();
    sent.forEach((action, i) => {
      const mail = customerMails[i];
      if (mail && !seen.has(mail.id)) {
        seen.add(mail.id);
        messages.push({ from: "kunde", at: mail.receivedAt ?? mail.createdAt, text: [mail.subject, mail.bodyPreview].filter(Boolean).join("\n") });
      }
      messages.push({ from: "os", at: action.approvedAt ?? action.createdAt, text: action.draft.body });
    });
    const thread = { lead, anchor: latest, messages };
    for (const email of [latest.draft.to, lead.fromEmail]) if (email) threads.set(email.trim().toLowerCase(), thread);
  }
  return threads;
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : 0);
const threadSentAt = (thread: LeadThread) => time(thread.anchor.approvedAt ?? thread.anchor.createdAt);

// Svarer kunden i tråden og ikke på tilbuddet? Den samtale, agenten senest har skrevet i, vinder: er agentens seneste mail i
// tråden sendt efter tilbuddet (og dets seneste opfølgning), hører svaret til tråden. Kunder, der tidligere har fået et tilbud og
// nu skriver om en ny opgave, får ellers deres svar koblet til det gamle tilbud.
export async function threadIsNewerThanQuote(orgId: string, thread: LeadThread, quoteId: string): Promise<boolean> {
  const state = await getFollowupState(orgId, quoteId);
  return threadSentAt(thread) > Math.max(time(state?.sentAt), time(state?.lastFollowupAt));
}

// Svar i ventende tråde, der allerede er gemt uden at være håndteret: et kundesvar uden tilbud eller koblet til et tilbud, der er
// ældre end tråden (fx "Re: Tilbud", gemt før tråden blev genkendt), modtaget efter agentens seneste mail i tråden. Det nyeste
// pr. tråd; exclude er mails, som den aktuelle scanning allerede har taget sig af.
export async function unhandledThreadReplies(orgId: string, threads: Map<string, LeadThread>, exclude: Set<string>): Promise<{ item: InboxItem; thread: LeadThread }[]> {
  if (!threads.size) return [];
  const replies: { item: InboxItem; thread: LeadThread }[] = [];
  const handled = new Set<LeadThread>();
  // Nyeste først, så det seneste svar i tråden vinder.
  for (const item of await listInboxItems(orgId, { classification: "quote_response", processed: false })) {
    const thread = item.fromEmail ? threads.get(item.fromEmail.trim().toLowerCase()) : undefined;
    if (!thread || handled.has(thread) || exclude.has(item.id)) continue;
    if (time(item.receivedAt ?? item.createdAt) <= threadSentAt(thread)) continue;
    if (item.quoteId && !(await threadIsNewerThanQuote(orgId, thread, item.quoteId))) continue;
    handled.add(thread);
    replies.push({ item, thread });
  }
  return replies;
}

// --- Claude: hvad betyder kundens svar? ---

const nullableText = z.string().nullable().catch(null);

const replyAssessmentSchema = z.object({
  kind: z.enum(["complete", "partial", "question", "declined", "unrelated"]).catch("unrelated"),
  missing: z.array(z.string()).catch([]),
  reply: nullableText,
  lead: leadSchema.catch(leadSchema.parse({})),
  project_type: nullableText,
  quantity: z.number().positive().nullable().catch(null),
  line_items: z.array(z.object({ description: z.string().trim().min(1), share: z.number().positive() })).catch([]),
  estimated_total: z.number().positive().max(100_000_000).nullable().catch(null),
  price_reasoning: z.string().trim().max(500).nullable().catch(null),
  lost_reason: nullableText,
});

export type ReplyAssessment = z.output<typeof replyAssessmentSchema>;

const dateTime = (iso: string) => new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE }).format(new Date(iso));

const ruleLine = (rule: PricingRule) => {
  const price = rule.defaultPricePerUnit ?? (rule.minPricePerUnit !== null && rule.maxPricePerUnit !== null ? (rule.minPricePerUnit + rule.maxPricePerUnit) / 2 : null);
  return `- ${rule.projectType} (pris pr. ${rule.unit}${price !== null ? `: ${formatDKK(price)}` : ""})`;
};

function replyPrompt(email: EmailInput, thread: LeadThread, rules: PricingRule[], companyName: string): string {
  const transcript = thread.messages.map((m) => `--- ${m.from === "kunde" ? "Kunden" : `Os (${companyName})`}, ${dateTime(m.at)}:\n${m.text.slice(0, MAX_TEXT_CHARS)}`).join("\n\n");
  return `Du er en AI-assistent for den danske håndværkervirksomhed ${companyName}. En potentiel kunde har skrevet, og vi har bedt om flere oplysninger, så vi kan give et tilbud. Nu har kunden skrevet igen.

Samtalen indtil nu:
${transcript}

Kundens nye mail:
Afsender: ${email.fromName ?? ""} <${email.fromEmail ?? ""}>
Emne: ${email.subject ?? ""}
Indhold: ${email.body.slice(0, MAX_TEXT_CHARS)}

Virksomhedens opgavetyper med prisregler:
${rules.length ? rules.map(ruleLine).join("\n") : "(ingen prisregler)"}

Afgør, hvad kundens nye mail er, ud fra HELE samtalen:
- "complete": Vi kender nu alle tre: opgavetypen, adressen for arbejdet og omfanget som en mængde (typisk m²).
- "partial": Kunden har svaret, men der mangler stadig noget af de tre.
- "question": Kunden stiller et spørgsmål i stedet for at give oplysningerne.
- "declined": Kunden er ikke længere interesseret.
- "unrelated": Mailen hører ikke til denne forespørgsel (fx en helt anden opgave, et autosvar eller et nyhedsbrev).

Svar med præcis ét JSON-objekt:
{
  "kind": "complete" | "partial" | "question" | "declined" | "unrelated",
  "missing": ["kun ved partial: hver oplysning, der stadig mangler"],
  "reply": "kun ved partial og question: en kort, venlig dansk mail til kunden. Ved partial: tak for svaret og bed om det, der mangler. Ved question: besvar spørgsmålet, hvis det kan gøres ud fra samtalen, ellers skriv at vi vender tilbage, og bed om det, der mangler. Start med 'Kære <navn>,' og slut med 'Med venlig hilsen' og ${companyName} på hver sin linje. Ingen emnelinje, ingen pladsholdere i firkantede parenteser, ingen priser.",
  "lead": {"customer_name": ..., "contact_person": ..., "contact_email": ..., "contact_phone": ..., "address": ..., "project_type": ..., "description": "kort beskrivelse af hele opgaven", "area_m2": tal eller null, "urgency": "urgent"|"normal"|"flexible"|null, "special_requirements": [...], "confidence": 0.0-1.0} med alt, vi ved fra HELE samtalen; null for det, der ikke fremgår,
  "project_type": "kun ved complete: den opgavetype fra listen ovenfor, der passer, ellers kundens egen korte type",
  "quantity": kun ved complete: mængden som tal, ellers null,
  "line_items": kun ved complete: 2-${MAX_LINES} poster, som arbejdet naturligt deles i, med share = postens andel af prisen (summer til 1), fx [{"description": "Maling af vægge og lofter, 2 gange", "share": 0.6}, ...],
  "estimated_total": kun ved complete: dit bedste skøn over den samlede pris i DKK ekskl. moms for arbejde og materialer til danske markedspriser. Det er et udkast, som håndværkeren altid retter før afsendelse,
  "price_reasoning": kun ved complete: én kort sætning om grundlaget for estimated_total med tallene, fx "Typisk pris for malerarbejde i København er 150-200 kr/m²; 85 m² × 175 kr". Vises kun internt for håndværkeren,
  "lost_reason": "kun ved declined: hvorfor, hvis kunden skriver det"
}`;
}

export async function assessThreadReply(email: EmailInput, thread: LeadThread, ctx: AgentContext): Promise<ReplyAssessment> {
  const [rules, sender] = await Promise.all([listPricingRules(ctx.orgId), quoteSender(ctx.orgId)]);
  return replyAssessmentSchema.parse(await askForJson("quote_generation", replyPrompt(email, thread, rules, sender.companyName), 2000, ctx));
}

// --- Næste skridt i tråden ---

export type ThreadOutcome = LeadOutcome | { kind: "status_update"; action: AgentAction };

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const replySubject = (item: InboxItem) => (isReply(item.subject) ? (item.subject ?? "") : `Re: ${item.subject ?? "Din henvendelse"}`);

// item er kundens svar, gemt som lead med de samlede oplysninger fra tråden (parsed_data); assessment er Claudes vurdering af det.
export async function handleThreadReply(item: InboxItem, thread: LeadThread, assessment: ReplyAssessment, ctx: AgentContext): Promise<ThreadOutcome> {
  const to = (assessment.lead.contact_email?.trim() || item.fromEmail || thread.anchor.draft.to).trim();
  const related = { lead_id: thread.lead.id, previous_action_id: thread.anchor.id };
  const name = assessment.lead.contact_person ?? assessment.lead.customer_name ?? item.fromName ?? to;

  if (assessment.kind === "declined") {
    await markProcessed(ctx.orgId, item.id);
    const action = await createAgentAction(ctx.orgId, {
      mailboxUser: ctx.userId,
      inboxItemId: item.id,
      actionType: "status_update",
      relatedIds: related,
      draft: { to, subject: `Henvendelse tabt: ${name} er ikke interesseret`, body: `${name} har svaret, at de ikke længere er interesseret${assessment.lost_reason ? `: ${assessment.lost_reason}` : ""}. Henvendelsen er lukket.` },
    });
    return { kind: "status_update", action };
  }

  if (assessment.kind === "partial" || assessment.kind === "question") {
    const body = assessment.reply?.trim();
    if (!body) throw new Error("Claude skrev ikke et svar til kunden.");
    const action = await createAgentAction(ctx.orgId, {
      mailboxUser: ctx.userId,
      inboxItemId: item.id,
      actionType: assessment.kind === "partial" ? "reply_draft" : "reply_to_question",
      relatedIds: related,
      draft: {
        to,
        subject: replySubject(item),
        body: withSignature(body, ctx.signature),
        ...(assessment.kind === "partial" ? { missing: assessment.missing } : { responseType: "question" as const }),
      },
    });
    return { kind: "reply_draft", action };
  }

  // complete: prisen fra prisregler og historik, ellers Claudes skøn, som brugeren skal rette.
  const projectType = assessment.project_type ?? assessment.lead.project_type;
  const quantity = assessment.quantity ?? assessment.lead.area_m2;
  const estimate = projectType && quantity ? await calculateEstimate(ctx.orgId, { projectType, areaM2: quantity }) : null;
  const priceSource = estimate?.total ? "calculated" : assessment.estimated_total ? "ai_estimate" : null;
  const total = estimate?.total ?? (assessment.estimated_total ? Math.round(assessment.estimated_total) : null);
  // Prisgrundlaget: estimatets prisregel eller historik, ellers Claudes skøn med dens egen begrundelse.
  const source = (share = 1) => (estimate?.total ? priceSourceFromEstimate(estimate, quantity, share) : total ? aiEstimatePriceSource(assessment.price_reasoning, share) : null);
  const lines = total ? withPriceSources(allocateLines(total, assessment.line_items), total, source) : undefined;
  const created = await createQuoteFromLead(ctx.orgId, { inbox_item_id: item.id, price_override: lines ? undefined : (total ?? undefined) }, lines, source(), ctx.userId);
  // Den oprindelige henvendelse kobles også til sagen, så hele samtalen står på sagen.
  await markProcessed(ctx.orgId, thread.lead.id, created.projectId, created.quoteId).catch((err: unknown) => logWarning(`[Salgsagent] Henvendelse ${thread.lead.id} kunne ikke kobles til sag ${created.projectId}`, err));
  if (!total || !priceSource) return { kind: "needs_price", quoteId: created.quoteId };

  const [pdf, mail] = await Promise.all([buildQuotePdf(created.quoteId, ctx.orgId), buildQuoteEmail(ctx.orgId, { quote_id: created.quoteId })]);
  if (!pdf) throw new Error(`Tilbud ${created.quoteId} findes ikke efter oprettelsen.`);
  const work = assessment.lead.description ?? projectType;
  const address = assessment.lead.address;
  const action = await createAgentAction(ctx.orgId, {
    mailboxUser: ctx.userId,
    inboxItemId: item.id,
    actionType: "quote_send",
    relatedIds: { ...related, customer_id: created.customer.id, project_id: created.projectId, quote_id: created.quoteId },
    draft: {
      to: mail.to,
      subject: work ? `Tilbud: ${capitalize(work)}${address ? `, ${address}` : ""}`.slice(0, 200) : mail.subject,
      body: withSignature(mail.body, ctx.signature),
      attachment: pdf.fileName,
      totalExclVat: mail.totalExclVat,
      priceSource,
    },
  });
  return { kind: "quote_send", action };
}
