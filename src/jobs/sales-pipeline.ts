import * as z from "zod/v4";
import { applyQuoteResponse, AUTO_APPLY_CONFIDENCE, buildFollowupEmail, followupDue, markProjectLostIfNoOpenQuotes, type QuoteResponse } from "../connectors/inbox/followups.js";
import { amountFormat, loadQuoteMailContext, type QuoteMailContext } from "../connectors/inbox/quote-email.js";
import { type AgentAction, createAgentAction, listAgentActionsForInboxItems, listAgentActionsSince } from "../db/agent-actions.js";
import { getInboxItemByQuote, getUnprocessedItems, type InboxItem, markProcessed } from "../db/inbox.js";
import { estimatedLineTotal } from "../db/quote-items.js";
import { getSentQuotes, markQuoteLost } from "../db/quote-followups.js";
import { getSyncedContact, getSyncedInvoices, invoiceState, today } from "../db/sync.js";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { logWarning } from "../lib/log.js";
import { recordAudit } from "../services/index.js";
import { quoteSender } from "../lib/quote-pdf.js";
import { type AgentContext, askForJson, type EmailInput, isReply, withSignature } from "./agent-common.js";
import { externalSyncText, syncProjectToExternalSystem } from "./sync-external.js";

// Salgsagentens trin 3-5 (kaldes fra jobs/inbox-scan.ts efter scanningen og leads):
// 3. Kundesvar: accept og afslag, Claude er sikker på, ændrer status selv (med en notifikation); alle andre svar får et svar-udkast.
// 4. Opfølgning på ubesvarede tilbud (kun ved morgenkørslen og "Kør nu"): venlig opfølgning efter 3 dage, sidste efter 7, tabt efter 14.
// 5. Betalingspåmindelser på fakturaer, der er 7+ dage over forfald (samme kørsler som trin 4).
// Claude (Haiku) skriver al mailtekst ud fra henvendelsen, tilbuddets linjer og kunden. Intet sendes herfra: hver mail er en
// agent-handling, der venter på brugerens godkendelse (connectors/inbox/agent-actions.ts). Status ændres uden godkendelse.

const MAX_CONTEXT_CHARS = 1500;
const MAX_REPLY_CHARS = 4000;
const REMINDER_OVERDUE_DAYS = 7;
// En påmindelse pr. faktura højst så ofte, og højst så mange pr. kørsel.
const REMINDER_INTERVAL_DAYS = 7;
const MAX_REMINDERS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const mailSchema = z.object({ body: z.string().trim().min(1) });

const longDate = (date: Date) => new Intl.DateTimeFormat("da-DK", { weekday: "long", day: "numeric", month: "long", timeZone: DEFAULT_TIME_ZONE }).format(date);
const validEmail = (value: string | null | undefined) => (value && z.email().safeParse(value.trim()).success ? value.trim() : null);
const signature = (companyName: string) => `Slut med "Med venlig hilsen" og ${companyName} på hver sin linje. Ingen emnelinje, ingen pladsholdere i firkantede parenteser, ingen markdown.`;

async function writeMail(prompt: string, ctx: AgentContext): Promise<string> {
  return mailSchema.parse(await askForJson("email_draft", `${prompt}\n\nSvar med præcis ét JSON-objekt: {"body": "mailens tekst"}`, 1200, ctx)).body;
}

// Det, Claude får at vide om tilbuddet: kunden, linjerne, totalen og den oprindelige henvendelse.
async function quoteContext(orgId: string, context: QuoteMailContext): Promise<string> {
  const inquiry = await getInboxItemByQuote(orgId, context.quote.quote.id);
  const lines = context.quote.items.map((item) => `- ${item.description}: ${amountFormat.format(estimatedLineTotal(item))} kr.`);
  return [
    `Kunde: ${context.customerName} (kontaktperson: ${context.contactPerson})`,
    `Opgave: ${context.projectType} — ${context.project.title}`,
    `Tilbuddets linjer:\n${lines.join("\n")}`,
    `Total: ${amountFormat.format(context.total)} kr. ekskl. moms`,
    context.quote.quote.sentAt ? `Tilbuddet blev sendt: ${longDate(new Date(context.quote.quote.sentAt))}` : null,
    inquiry?.bodyPreview ? `Kundens oprindelige henvendelse:\n${inquiry.bodyPreview.slice(0, MAX_CONTEXT_CHARS)}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// --- Trin 3: kundesvar ---

export type ResponseOutcome = { quoteStatus: "accepteret" | "afvist" | null; action: AgentAction | null };

function statusUpdate(ctx: Pick<AgentContext, "orgId" | "userId">, related: { quote_id: string; project_id: string; lead_id?: string }, to: string, subject: string, body: string) {
  return createAgentAction(ctx.orgId, { mailboxUser: ctx.userId, inboxItemId: related.lead_id ?? null, actionType: "status_update", relatedIds: related, draft: { to, subject, body } });
}

// Hvad kunden ser ud til at gøre, og hvad svaret skal: én linje til situationen og én til opgaven pr. svartype.
type ResponseType = QuoteResponse["response_type"];
const RESPONSE_SITUATION: Record<ResponseType, string> = {
  question: "med et spørgsmål",
  negotiation: "og vil forhandle pris eller omfang",
  accepted: "og ser ud til at acceptere det",
  rejected: "og ser ud til at afvise det",
  unclear: "men det er ikke tydeligt, hvad kunden ønsker",
};
const RESPONSE_TASK: Record<ResponseType, string> = {
  question: "besvarer spørgsmålet ud fra tilbuddet. Kan spørgsmålet ikke besvares ud fra oplysningerne, så skriv at vi vender tilbage hurtigst muligt. Opfind ikke fakta, priser eller datoer.",
  negotiation:
    "anerkender ønsket og foreslår, hvordan vi kan imødekomme det, fx ved at justere omfanget eller gennemgå tilbuddet sammen. Lov ALDRIG en bestemt rabat eller ny pris; skriv at vi vender tilbage med et revideret tilbud, hvis det er relevant.",
  accepted: "takker for accepten og bekræfter, at vi går videre med opgaven, og at vi kontakter dem om opstart og det praktiske. Lov ingen bestemt startdato.",
  rejected: "takker for svaret og respekterer beslutningen, anerkender kort en evt. begrundelse uden at forhandle, og siger at de altid er velkomne til at kontakte os igen.",
  unclear: "takker for svaret og høfligt beder kunden bekræfte, om de ønsker at gå videre med tilbuddet, eller om de har spørgsmål til det.",
};

// Salgsagentens svar på et kundesvar. Accept og afslag, Claude er sikker på, registreres direkte (recordQuoteDecision). Alt
// andet får et svar-udkast (reply_to_question), der venter på Godkendelser: spørgsmål og forhandling, accept og afslag, Claude
// ikke var sikker nok på (afgørelsen følger med udkastet og registreres, når det godkendes), uklare svar, og svar, der ikke kunne
// kobles til et tilbud (skrevet ud fra mailen alene). draftReply: false (agentindstillingen "replies" slået fra) registrerer
// stadig sikre accepter og afslag, men skriver ingen svar.
export async function handleQuoteResponse(item: InboxItem, email: EmailInput, response: QuoteResponse | null, ctx: AgentContext, { draftReply = true } = {}): Promise<ResponseOutcome> {
  const none: ResponseOutcome = { quoteStatus: null, action: null };
  const context = item.quoteId ? await loadQuoteMailContext(ctx.orgId, item.quoteId) : null;
  const type: ResponseType = response?.response_type ?? "unclear";

  if (context && response && (type === "accepted" || type === "rejected") && response.confidence >= AUTO_APPLY_CONFIDENCE) {
    const recorded = await recordQuoteDecision(ctx, item, response);
    // Er tilbuddet ikke længere sendt (fx allerede accepteret), får kunden et svar som alle andre.
    if (recorded.quoteStatus) return recorded;
  }

  if (!draftReply) return none;
  const to = validEmail(email.fromEmail) ?? context?.to ?? null;
  if (!to) return none;
  const companyName = context?.sender.companyName ?? (await quoteSender(ctx.orgId)).companyName;
  const contactPerson = context?.contactPerson ?? email.fromName ?? "kunden";
  const reply = email.body.slice(0, MAX_REPLY_CHARS);
  const prompt = context
    ? `Du skriver på vegne af den danske håndværkervirksomhed ${companyName}. En kunde har svaret på vores tilbud ${RESPONSE_SITUATION[type]}.

${await quoteContext(ctx.orgId, context)}

Kundens svar:
${reply}

Skriv et kort, venligt og naturligt dansk svar til ${contactPerson}, der ${RESPONSE_TASK[type]} ${signature(companyName)}`
    : `Du skriver på vegne af den danske håndværkervirksomhed ${companyName}. En kunde har svaret på en mail fra os, men vi kunne ikke finde det tilbud, svaret handler om.

Kundens svar:
${reply}

Skriv et kort, venligt og naturligt dansk svar til ${contactPerson}. Besvar det, der kan besvares ud fra mailen; ellers skriv at vi vender tilbage hurtigst muligt. Opfind ikke fakta, priser eller datoer. ${signature(companyName)}`;
  const body = await writeMail(prompt, ctx);
  // Afgørelsen følger kun med, når tilbuddet stadig er sendt, så godkendelsen kan registrere den.
  const decision = context && context.quote.quote.status === "sendt" && (type === "accepted" || type === "rejected") ? type : undefined;
  const action = await createAgentAction(ctx.orgId, {
    mailboxUser: ctx.userId,
    inboxItemId: item.id,
    actionType: "reply_to_question",
    relatedIds: context ? { quote_id: item.quoteId!, project_id: context.project.id, lead_id: item.id } : { lead_id: item.id },
    draft: {
      to,
      subject: isReply(item.subject) ? (item.subject ?? "") : `Re: ${item.subject ?? "Tilbud"}`,
      body: withSignature(body, ctx.signature),
      responseType: type,
      ...(decision ? { decision } : {}),
    },
  });
  return { quoteStatus: null, action };
}

// Kundesvar fra tidligere kørsler, som agenten aldrig har skrevet et svar til (fx fra før den kunne svare på alle svartyper, fordi
// svar var slået fra dengang, eller fordi mailen er sat tilbage til "ventende" efter en registreret accept). Kun et svar-udkast
// (reply_to_question, uanset status) tæller som besvaret; en statusopdatering betyder ikke, at kunden har fået svar. Et svar,
// hvis udkast brugeren har afvist, tages ikke igen.
export async function unansweredQuoteResponses(orgId: string, exclude: Set<string>): Promise<InboxItem[]> {
  const items = (await getUnprocessedItems(orgId, "quote_response")).filter((item) => !exclude.has(item.id));
  const answered = new Set(
    (await listAgentActionsForInboxItems(orgId, items.map((i) => i.id))).filter((a) => a.actionType === "reply_to_question").map((a) => a.inboxItemId),
  );
  return items.filter((item) => !answered.has(item.id));
}

// Registrerer kundens accept eller afslag: tilbuddet (og sagen) får ny status, en accepteret sag oprettes i sagssystemet, mailen
// markeres som håndteret, og der logges en statusopdatering. Bruges af salgsagenten, når Claude er sikker nok, og når brugeren
// godkender et svar-udkast med en afgørelse (connectors/inbox/agent-actions.ts). quoteStatus er null, hvis tilbuddet ikke
// længere er sendt.
// channel: "web", når en bruger har godkendt afgørelsen på Agenter-siden; ellers har agenten selv registreret den.
export async function recordQuoteDecision(
  ctx: Pick<AgentContext, "orgId" | "userId"> & { channel?: "agent" | "web" },
  item: InboxItem,
  response: QuoteResponse,
): Promise<ResponseOutcome> {
  if (!item.quoteId) return { quoteStatus: null, action: null };
  const context = await loadQuoteMailContext(ctx.orgId, item.quoteId);
  if (!context) return { quoteStatus: null, action: null };
  const related = { quote_id: item.quoteId, project_id: context.project.id, lead_id: item.id };
  const amount = `${amountFormat.format(context.total)} kr. ekskl. moms`;
  const quoteStatus = await applyQuoteResponse(ctx.orgId, item.quoteId, response);
  if (!quoteStatus) return { quoteStatus: null, action: null };
  await recordAudit({
    channel: ctx.channel ?? "agent",
    org_id: ctx.orgId,
    user_id: ctx.userId,
    connector: "inbox",
    action: "quote.decision",
    tool_name: "sales_agent",
    description: `Tilbud til ${context.customerName} registreret som ${quoteStatus} ud fra kundens svar`,
    input: { inbox_item_id: item.id, quote_id: item.quoteId, response_type: response.response_type, confidence: response.confidence },
    output: { quote_status: quoteStatus },
    confirmed: ctx.channel === "web",
  });
  await markProcessed(ctx.orgId, item.id, undefined, item.quoteId);
  // Et accepteret tilbud bliver også til en sag i brugerens sagssystem (Ordrestyring), hvis det er forbundet.
  const synced = quoteStatus === "accepteret" ? await syncProjectToExternalSystem(ctx.orgId, ctx.userId, context.project.id) : null;
  const action =
    quoteStatus === "accepteret"
      ? await statusUpdate(
          ctx,
          related,
          context.to ?? "",
          `Tilbud accepteret af ${context.customerName}`,
          `${context.customerName} har accepteret tilbuddet på ${context.projectType.toLowerCase()} (${amount}). Sagen er sat til accepteret.${synced ? ` ${externalSyncText(synced)}.` : ""}`,
        )
      : await statusUpdate(
          ctx,
          related,
          context.to ?? "",
          `Tilbud afvist af ${context.customerName}`,
          `${context.customerName} har afvist tilbuddet på ${context.projectType.toLowerCase()} (${amount}).${response.lost_reason ? ` Årsag: ${response.lost_reason}.` : ""} Tilbuddet er markeret som tabt.`,
        );
  return { quoteStatus, action };
}

// --- Trin 4: opfølgning ---

// Første fredag mindst tre dage frem: "Vi holder tilbuddet åbent til fredag den 20. november".
export function holdOpenUntil(now: Date): Date {
  const date = new Date(now.getTime() + 3 * DAY_MS);
  while (new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: DEFAULT_TIME_ZONE }).format(date) !== "Fri") date.setTime(date.getTime() + DAY_MS);
  return date;
}

export interface FollowupRunResult {
  drafted: number;
  lost: number;
}

// En opfølgning med samme nummer, der venter eller er afvist af brugeren, forberedes ikke igen.
const handled = (existing: AgentAction[], quoteId: string, number: number) =>
  existing.some((a) => a.relatedIds.quote_id === quoteId && a.draft.followupNumber === number && a.status !== "approved");

export async function runFollowups(ctx: AgentContext, now = new Date()): Promise<FollowupRunResult> {
  const result: FollowupRunResult = { drafted: 0, lost: 0 };
  const [sent, existing] = await Promise.all([getSentQuotes(ctx.orgId), listAgentActionsSince(ctx.orgId, new Date(now.getTime() - 90 * DAY_MS).toISOString(), ["followup"])]);
  for (const state of sent) {
    const due = followupDue(state, now);
    if (!due) continue;
    try {
      if (due.kind === "lost") {
        const context = await loadQuoteMailContext(ctx.orgId, state.id);
        await markQuoteLost(ctx.orgId, state.id, "Intet svar efter to opfølgninger");
        const projectLost = await markProjectLostIfNoOpenQuotes(ctx.orgId, state.id);
        await statusUpdate(
          ctx,
          { quote_id: state.id, project_id: state.projectId },
          context?.to ?? "",
          `Tilbud tabt: ${context?.customerName ?? "kunden"} har ikke svaret`,
          `${context?.customerName ?? "Kunden"} har ikke svaret på tilbuddet efter to opfølgninger. Tilbuddet er markeret som tabt${projectLost ? ", og sagen er lukket" : ""}.`,
        );
        result.lost++;
        continue;
      }
      if (handled(existing, state.id, due.number)) continue;
      const [mail, context] = await Promise.all([buildFollowupEmail(ctx.orgId, { quote_id: state.id }), loadQuoteMailContext(ctx.orgId, state.id)]);
      if (!context) continue;
      const tone =
        due.number === 1
          ? `Det er første opfølgning. Tonen er venlig og uformel, fx "Jeg vil lige høre, om I har haft tid til at kigge på tilbuddet". Tilbyd at svare på spørgsmål.`
          : `Det er anden og sidste opfølgning. Tonen er venlig, men lidt mere direkte: skriv at vi holder tilbuddet åbent til ${longDate(holdOpenUntil(now))}, og at de er velkomne til at ringe eller skrive.`;
      const body = await writeMail(
        `Du skriver på vegne af den danske håndværkervirksomhed ${context.sender.companyName}. Kunden har ikke svaret på vores tilbud. Skriv en kort opfølgningsmail til ${context.contactPerson}.

${await quoteContext(ctx.orgId, context)}

${tone} Den skal lyde naturlig og personlig, ikke som en standardtekst. Nævn opgaven kort, men gentag ikke alle linjerne. ${signature(context.sender.companyName)}`,
        ctx,
      );
      await createAgentAction(ctx.orgId, {
        mailboxUser: ctx.userId,
        inboxItemId: null,
        actionType: "followup",
        relatedIds: { quote_id: state.id, project_id: state.projectId },
        draft: { to: mail.to, subject: mail.subject, body: withSignature(body, ctx.signature), followupNumber: due.number, totalExclVat: mail.totalExclVat },
      });
      result.drafted++;
    } catch (err) {
      logWarning(`[Salgsagent] Opfølgning på tilbud ${state.id} fejlede`, err);
    }
  }
  return result;
}

// --- Trin 5: betalingspåmindelser ---

const isoDate = (date: Date) => date.toISOString().slice(0, 10);

export async function runPaymentReminders(ctx: AgentContext, now = new Date()): Promise<number> {
  const todayIso = today();
  const cutoff = isoDate(new Date(new Date(`${todayIso}T00:00:00Z`).getTime() - REMINDER_OVERDUE_DAYS * DAY_MS));
  const [invoices, existing, sender] = await Promise.all([
    getSyncedInvoices(ctx.orgId, undefined, { lean: true }),
    listAgentActionsSince(ctx.orgId, new Date(now.getTime() - 90 * DAY_MS).toISOString(), ["payment_reminder"]),
    quoteSender(ctx.orgId),
  ]);
  const recent = new Date(now.getTime() - REMINDER_INTERVAL_DAYS * DAY_MS).toISOString();
  const skip = new Set(existing.filter((a) => a.status === "pending_approval" || a.createdAt >= recent).map((a) => a.relatedIds.invoice_id));
  const overdue = invoices
    .filter((i) => i.dueDate && i.dueDate <= cutoff && invoiceState(i, todayIso) === "overdue" && !skip.has(i.id))
    .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!))
    .slice(0, MAX_REMINDERS);

  let drafted = 0;
  for (const invoice of overdue) {
    try {
      const contact = invoice.contactExternalId ? await getSyncedContact(ctx.orgId, invoice.source, invoice.contactExternalId) : null;
      const to = validEmail(contact?.email);
      if (!contact || !to) continue;
      const daysOverdue = Math.round((new Date(`${todayIso}T00:00:00Z`).getTime() - new Date(`${invoice.dueDate}T00:00:00Z`).getTime()) / DAY_MS);
      const currency = invoice.currency ?? "DKK";
      const amount = invoice.amount !== null && invoice.amount !== undefined ? `${amountFormat.format(invoice.amount)} ${currency === "DKK" ? "kr." : currency}` : "ukendt beløb";
      const body = await writeMail(
        `Du skriver på vegne af den danske håndværkervirksomhed ${sender.companyName}. En kunde har ikke betalt en faktura. Skriv en kort, venlig betalingspåmindelse til ${contact.contactPerson ?? contact.name}.

Kunde: ${contact.name}
Faktura: ${invoice.invoiceNumber ?? "(uden nummer)"}
Beløb: ${amount} inkl. moms
Forfaldsdato: ${longDate(new Date(`${invoice.dueDate}T12:00:00Z`))} (${daysOverdue} dage siden)

Gå ud fra, at det er en forglemmelse. Bed venligt om betaling hurtigst muligt, og skriv at de kan se bort fra mailen, hvis beløbet allerede er betalt. ${signature(sender.companyName)}`,
        ctx,
      );
      await createAgentAction(ctx.orgId, {
        mailboxUser: ctx.userId,
        inboxItemId: null,
        actionType: "payment_reminder",
        relatedIds: { invoice_id: invoice.id },
        draft: {
          to,
          subject: `Påmindelse: faktura ${invoice.invoiceNumber ?? ""}`.trim(),
          body: withSignature(body, ctx.signature),
          invoice: { number: invoice.invoiceNumber ?? null, amount: invoice.amount ?? null, currency, dueDate: invoice.dueDate!, daysOverdue },
        },
      });
      drafted++;
    } catch (err) {
      logWarning(`[Salgsagent] Betalingspåmindelse for faktura ${invoice.id} fejlede`, err);
    }
  }
  return drafted;
}
