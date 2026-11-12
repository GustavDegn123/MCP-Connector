import * as z from "zod/v4";
import { OutlookNotConnectedError } from "../connectors/microsoft/auth.js";
import { listMessagesSince, type ReceivedMessage } from "../connectors/microsoft/mail.js";
import { findQuoteForResponse, type QuoteResponse, quoteResponseSchema } from "../connectors/inbox/followups.js";
import { amountFormat, type QuoteMailContext } from "../connectors/inbox/quote-email.js";
import { AgentPausedError, type AgentSchedule, type AgentSettings, DEFAULT_AGENT_SETTINGS, effectiveTasks, getAgentSettings, isPaused } from "../db/agent-settings.js";
import { acquireLock, activeLocks } from "../db/locks.js";
import { getKnownMessageIds, reclassifyInboxItem, INBOX_CLASSIFICATIONS, type InboxClassification, type InboxItem, insertInboxItem, leadSchema, type ParsedLead } from "../db/inbox.js";
import { listOutlookMailboxes } from "../db/supabase.js";
import { createSyncJob, getLatestSyncJob, updateSyncJob } from "../db/sync.js";
import { errorMessage, logWarning } from "../lib/log.js";
import { ConnectorBlockedError, withConnection } from "../services/index.js";
import { type AgentContext, askForJson, type EmailInput, isReply } from "./agent-common.js";
import {
  assessThreadReply,
  findAwaitingThreads,
  handleThreadReply,
  type LeadThread,
  type ReplyAssessment,
  threadIsNewerThanQuote,
  unhandledThreadReplies,
} from "./lead-thread.js";
import { processLead } from "./process-lead.js";
import { handleQuoteResponse, runFollowups, runPaymentReminders, unansweredQuoteResponses } from "./sales-pipeline.js";

export { type AgentContext, askForJson, type EmailInput, isReply } from "./agent-common.js";

// Salgsagenten: ét job, der kører organisationernes salgs-pipeline. Trigges af scheduleren (jobs/scheduler.ts) kl. 6, 12 og 18,
// af POST /api/agents/scan-inbox og af "Kør nu" på Agenter-siden (api/agents-page.ts).
// 1. Scanner Outlook-indbakkerne for nye mails, klassificerer dem med Claude og udtrækker detaljerne fra kundehenvendelser (leads).
//    Kundesvar kobles til det nyeste sendte tilbud fra samme email (også svar-emner som "Re: Tilbud …") og klassificeres igen.
// 2. Nye leads: processLead (jobs/process-lead.ts) skriver et svar, der beder om mere, eller opretter kunde, sag og tilbud.
//    Svarer kunden på agentens spørgsmål (jobs/lead-thread.ts), vurderes svaret ud fra hele tråden i stedet.
// 3. Kundesvar: accept og afslag ændrer status; spørgsmål og forhandling får et svar-udkast (jobs/sales-pipeline.ts).
// 4-5. Kun ved fuld kørsel (morgenkørslen og "Kør nu"): opfølgning på ubesvarede tilbud og betalingspåmindelser.
// Alt, der skal sendes til en kunde, gemmes som en agent-handling, der venter på godkendelse (db/agent-actions.ts).
// Hver kørsel logges i sync.sync_jobs (connector "outlook", entity "inbox-scan"); den seneste gennemførte kørsels starttid
// er næste scannings "siden". Fejler en mail i trin 1, markeres kørslen som fejlet, så mailen prøves igen næste gang (dubletter
// undgås via outlook_message_id). Fejl i trin 2-5 logges, men markerer ikke kørslen som fejlet: mailene er allerede gemt.

const CONNECTOR = "outlook";
const ENTITY = "inbox-scan";
// Første scanning af en organisation ser et døgn tilbage.
const FIRST_SCAN_MS = 24 * 60 * 60 * 1000;
// Nyeste mails pr. postkasse pr. scanning.
const MAX_MESSAGES = 50;
const MAX_PREVIEW_CHARS = 2000;
const MAX_BODY_CHARS = 8000;

export interface ScanOptions {
  // Trin 4 og 5 (opfølgning og betalingspåmindelser) køres med.
  full?: boolean;
  now?: Date;
  // Planlagt kørsel (scheduleren eller /api/agents/scan-inbox): organisationens kørselsplan afgør, om den køres med.
  scheduled?: boolean;
}

// Fejler opslaget, kører agenten med standarden, så en fejl i indstillingerne aldrig stopper pipelinen.
function settingsOrDefault(orgId: string): Promise<AgentSettings> {
  return getAgentSettings(orgId).catch((err: unknown) => {
    logWarning(`[Salgsagent] Indstillinger for org ${orgId} kunne ikke hentes; standarden bruges`, err);
    return DEFAULT_AGENT_SETTINGS;
  });
}

// Kører den planlagte kørsel for en organisation med denne plan? Den fulde morgenkørsel kører for alle undtagen "manual".
export function scheduledFor(schedule: AgentSchedule, full: boolean): boolean {
  if (schedule === "manual") return false;
  return full || schedule === "three_daily";
}

export interface InboxScanSummary {
  orgs: number;
  // Trin 1
  scanned: number;
  leads: number;
  quote_responses: number;
  invoices: number;
  other: number;
  // Trin 2: svar, der beder om flere oplysninger, og tilbud klar til afsendelse.
  replies_drafted: number;
  quotes_drafted: number;
  // Trin 3: tilbud, hvis status kundesvar har ændret, og svar på spørgsmål og forhandling.
  quotes_accepted: number;
  quotes_rejected: number;
  answers_drafted: number;
  // Trin 4 og 5
  followups_drafted: number;
  quotes_lost: number;
  reminders_drafted: number;
  // Alle mails, agenten har forberedt til godkendelse (agent_actions).
  pending_actions: number;
  failed: number;
}

const SUMMARY_KEYS: Record<InboxClassification, "leads" | "quote_responses" | "invoices" | "other"> = {
  lead: "leads",
  quote_response: "quote_responses",
  invoice: "invoices",
  other: "other",
};

const log = (message: string) => console.log(`${new Date().toISOString()} [Salgsagent] ${message}`);

// --- Claude ---

const classificationSchema = z.object({
  classification: z.enum(INBOX_CLASSIFICATIONS),
  confidence: z.number().min(0).max(1).catch(0),
  reason: z.string().catch(""),
});

export type Classification = z.output<typeof classificationSchema>;

const sender = (email: EmailInput) => `${email.fromName ?? ""} <${email.fromEmail ?? ""}>`;

function classificationPrompt(email: EmailInput): string {
  return `Du er en AI-assistent for en dansk håndværkervirksomhed. Klassificér denne indkommende email.

Afsender: ${sender(email)}
Emne: ${email.subject ?? ""}
Indhold: ${email.body.slice(0, MAX_PREVIEW_CHARS)}

Klassificér som én af:
- "lead": En kunde eller potentiel kunde der spørger om pris, tilbud, eller vil have udført arbejde
- "quote_response": Et svar på et tilbud vi allerede har sendt (accept, afslag, spørgsmål til tilbud)
- "invoice": En faktura eller regning fra en leverandør
- "other": Alt andet (intern mail, nyhedsbrev, reklame, etc.)

Svar med præcis ét JSON-objekt:
{"classification": "lead"|"quote_response"|"invoice"|"other", "confidence": 0.0-1.0, "reason": "kort begrundelse"}`;
}

function parsingPrompt(email: EmailInput): string {
  return `Du er en AI-assistent for en dansk håndværkervirksomhed. Udtræk strukturerede data fra denne kundehenvendelse.

Afsender: ${sender(email)}
Emne: ${email.subject ?? ""}
Indhold: ${email.body.slice(0, MAX_BODY_CHARS)}

Udtræk følgende felter. Brug null for felter du ikke kan finde:

{
  "customer_name": "firmanavn eller personnavn",
  "contact_person": "kontaktperson",
  "contact_email": "email",
  "contact_phone": "telefon",
  "address": "adresse for arbejdet",
  "project_type": "kort type, fx tagudskiftning, badeværelse, tilbygning, malerarbejde",
  "description": "kort beskrivelse af hvad kunden vil have",
  "area_m2": null eller tal,
  "urgency": "urgent" | "normal" | "flexible",
  "special_requirements": ["liste af særlige krav"],
  "confidence": 0.0-1.0
}

Svar med præcis ét JSON-objekt. Gæt ikke på data der ikke fremgår af mailen — brug null.`;
}

export async function classifyEmail(email: EmailInput, ctx: AgentContext): Promise<Classification> {
  return classificationSchema.parse(await askForJson("classification", classificationPrompt(email), 200, ctx));
}

export async function parseLead(email: EmailInput, ctx: AgentContext): Promise<ParsedLead> {
  return leadSchema.parse(await askForJson("inbox_scan", parsingPrompt(email), 1000, ctx));
}

function responsePrompt(email: EmailInput, quote: QuoteMailContext): string {
  return `Du er en AI-assistent for en dansk håndværkervirksomhed. En kunde har svaret på et tilbud. Klassificér svaret.

Tilbud: ${quote.projectType} — ${quote.description} — ${amountFormat.format(quote.total)} kr.
Kundens svar: ${email.body.slice(0, MAX_BODY_CHARS)}

Klassificér som:
- "accepted": Kunden accepterer tilbuddet
- "rejected": Kunden afslår tilbuddet
- "question": Kunden har spørgsmål til tilbuddet
- "negotiation": Kunden vil forhandle pris eller omfang
- "unclear": Kan ikke afgøres

Svar med JSON:
{"response_type": "accepted"|"rejected"|"question"|"negotiation"|"unclear", "confidence": 0.0-1.0, "summary": "kort opsummering af kundens svar", "lost_reason": "kun ved rejected: hvorfor kunden afslår (pris, tid, valgte anden, etc.)"}`;
}

export async function classifyQuoteResponse(email: EmailInput, quote: QuoteMailContext, ctx: AgentContext): Promise<QuoteResponse> {
  return quoteResponseSchema.parse(await askForJson("classification", responsePrompt(email, quote), 300, ctx));
}

// --- Trin 1: scanning ---

interface Stored {
  item: InboxItem;
  email: EmailInput;
  // Kun kundesvar: Claudes klassificering af svaret (null uden et koblet tilbud, eller hvis den fejlede).
  response: QuoteResponse | null;
  // Kun svar i en tråd med en henvendelse: tråden og Claudes vurdering af svaret (null, hvis vurderingen fejlede).
  thread?: { thread: LeadThread; assessment: ReplyAssessment | null };
}

// Tråde, der venter på kundens svar, hentes kun, når de skal bruges, og kun én gang pr. organisation og scanning.
interface ThreadLookup {
  get(email: string | null): Promise<LeadThread | null>;
  all(): Promise<Map<string, LeadThread>>;
}

function threadLookup(orgId: string, enabled: boolean): ThreadLookup {
  let threads: Promise<Map<string, LeadThread>> | null = null;
  const all = () =>
    (threads ??= enabled
      ? findAwaitingThreads(orgId).catch((err: unknown) => {
          logWarning(`[Salgsagent] Ventende tråde for org ${orgId} kunne ikke hentes`, err);
          return new Map<string, LeadThread>();
        })
      : Promise.resolve(new Map<string, LeadThread>()));
  return { all, get: async (email) => (email ? ((await all()).get(email.trim().toLowerCase()) ?? null) : null) };
}

// Et kundesvar kobles til det nyeste sendte tilbud fra samme email og klassificeres. Uden et tilbud eller ved fejl gemmes svaret
// uden klassificering, så brugeren selv kan se det. Har kunden også en tråd med en henvendelse, som agenten har skrevet i efter
// tilbuddet, hører svaret til tråden og ikke til tilbuddet.
async function quoteResponseData(email: EmailInput, messageId: string, ctx: AgentContext, thread: LeadThread | null): Promise<{ quoteId: string | null; response: QuoteResponse | null }> {
  const quote = email.fromEmail ? await findQuoteForResponse(ctx.orgId, email.fromEmail) : null;
  if (!quote) return { quoteId: null, response: null };
  if (thread && (await threadIsNewerThanQuote(ctx.orgId, thread, quote.quote.quote.id))) return { quoteId: null, response: null };
  try {
    return { quoteId: quote.quote.quote.id, response: await classifyQuoteResponse(email, quote, ctx) };
  } catch (err) {
    logWarning(`[Salgsagent] Klassificering af kundesvar ${messageId} fejlede`, err);
    return { quoteId: quote.quote.quote.id, response: null };
  }
}

// Claudes vurdering af et svar i en tråd; null, hvis mailen ikke hører til tråden. Fejler vurderingen, hører svaret stadig til
// tråden, men venter som ubehandlet lead, så brugeren selv kan se det.
async function threadAssessment(email: EmailInput, thread: LeadThread, mailId: string, ctx: AgentContext): Promise<NonNullable<Stored["thread"]> | null> {
  try {
    const assessment = await assessThreadReply(email, thread, ctx);
    return assessment.kind === "unrelated" ? null : { thread, assessment };
  } catch (err) {
    logWarning(`[Salgsagent] Vurdering af svar ${mailId} i tråden med henvendelse ${thread.lead.id} fejlede`, err);
    return { thread, assessment: null };
  }
}

// Klassificerer og gemmer én mail; leads får også udtrukket deres detaljer. Fejler parsingen, gemmes mailen uden dem.
// Et svar i en tråd, der venter på kunden, gemmes som lead med de samlede oplysninger fra hele tråden; hører det ikke til tråden,
// behandles mailen som alle andre. null: en samtidig scanning nåede at gemme den først.
async function storeMessage(message: ReceivedMessage, ctx: AgentContext, threads: ThreadLookup): Promise<Stored | null> {
  const email: EmailInput = { fromName: message.fromName, fromEmail: message.fromEmail, subject: message.subject, body: message.body };
  let { classification } = await classifyEmail(email, ctx);
  let parsedData: ParsedLead | QuoteResponse | null = null;
  let quoteId: string | null = null;
  const waiting = classification !== "invoice" ? await threads.get(email.fromEmail) : null;
  // Et svar ("Re: Tilbud …") fra en kunde med et sendt tilbud er et kundesvar, også hvis Claude har set det som en ny henvendelse,
  // fx fordi kunden stiller et spørgsmål. Ellers ville svaret blive en ny sag i stedet for at blive koblet til tilbuddet.
  if (classification === "quote_response" || (classification !== "invoice" && isReply(email.subject))) {
    const reply = await quoteResponseData(email, message.id, ctx, waiting);
    if (reply.quoteId) {
      classification = "quote_response";
      quoteId = reply.quoteId;
      parsedData = reply.response;
    }
  }
  // Uden et tilbud at koble til kan mailen være kundens svar på agentens spørgsmål i en tråd, også når Claude har set den som et
  // kundesvar (fx "Re: Tilbud", fordi kunden bad om et tilbud). Hører den ikke til tråden, gemmes den som klassificeret.
  let thread: Stored["thread"];
  if (classification !== "invoice" && !quoteId) {
    const assessed = waiting ? await threadAssessment(email, waiting, message.id, ctx) : null;
    if (assessed) {
      classification = "lead";
      parsedData = assessed.assessment?.lead ?? null;
      thread = assessed;
    }
  }
  if (classification === "lead" && !thread) {
    try {
      parsedData = await parseLead(email, ctx);
    } catch (err) {
      logWarning(`[Salgsagent] Parsing af lead ${message.id} fejlede`, err);
    }
  }
  const item = await insertInboxItem(ctx.orgId, {
    outlookMessageId: message.id,
    classification,
    fromEmail: message.fromEmail,
    fromName: message.fromName,
    subject: message.subject,
    bodyPreview: message.body.slice(0, MAX_PREVIEW_CHARS),
    parsedData,
    receivedAt: message.receivedAt,
    quoteId,
  });
  if (!item) return null;
  return { item, email, response: classification === "quote_response" ? (parsedData as QuoteResponse | null) : null, thread };
}

export type OrgScanResult = Omit<InboxScanSummary, "orgs">;

const emptyResult = (): OrgScanResult => ({
  scanned: 0,
  leads: 0,
  quote_responses: 0,
  invoices: 0,
  other: 0,
  replies_drafted: 0,
  quotes_drafted: 0,
  quotes_accepted: 0,
  quotes_rejected: 0,
  answers_drafted: 0,
  followups_drafted: 0,
  quotes_lost: 0,
  reminders_drafted: 0,
  pending_actions: 0,
  failed: 0,
});

// Et trin, der fejler, stopper ikke de næste: fejlen logges.
async function step<T>(label: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    logWarning(`[Salgsagent] ${label} fejlede`, err);
    return null;
  }
}

// Én organisations pipeline. Kaster aldrig; fejl i scanningen tælles og står i sync-jobbet.
// settings: organisationens agentindstillinger (hvilke trin, signaturen); hentes, hvis de ikke er givet.
export async function scanOrganization(orgId: string, userIds: string[], { full = false, now = new Date() }: ScanOptions = {}, settings?: AgentSettings): Promise<OrgScanResult> {
  const result = emptyResult();
  // Trin, der er slået fra, eller hvis agent er pauset på Agenter-siden, springes over.
  const current = settings ?? (await settingsOrDefault(orgId));
  const { signature } = current;
  const tasks = effectiveTasks(current);
  const errors: string[] = [];
  const stored: { ctx: AgentContext; entry: Stored }[] = [];
  const threads = threadLookup(orgId, tasks.leads);
  let jobId: string | null = null;
  try {
    const last = await getLatestSyncJob(orgId, CONNECTOR, ENTITY, "completed");
    const since = last?.startedAt ?? new Date(Date.now() - FIRST_SCAN_MS).toISOString();
    jobId = await createSyncJob(orgId, CONNECTOR, ENTITY);

    for (const userId of userIds) {
      const ctx = { orgId, userId, signature };
      let messages: ReceivedMessage[];
      try {
        messages = await withConnection({ userId, channel: "agent" }, "outlook", (token) => listMessagesSince(token, since, MAX_MESSAGES));
      } catch (err) {
        // Forbindelsen er fjernet, eller Outlook er slået fra, siden opslaget; ikke en fejl ved scanningen.
        if (err instanceof OutlookNotConnectedError || err instanceof ConnectorBlockedError) continue;
        errors.push(`${userId}: ${errorMessage(err)}`);
        continue;
      }
      const known = await getKnownMessageIds(messages.map((m) => m.id));
      for (const message of messages.filter((m) => !known.has(m.id))) {
        try {
          const entry = await storeMessage(message, ctx, threads);
          if (!entry) continue;
          stored.push({ ctx, entry });
          result.scanned++;
          result[SUMMARY_KEYS[entry.item.classification]]++;
        } catch (err) {
          result.failed++;
          errors.push(`${message.id}: ${errorMessage(err)}`);
        }
      }
    }
  } catch (err) {
    errors.push(errorMessage(err));
  }
  log(`Org ${orgId} trin 1: ${result.scanned} nye mails, ${result.leads} leads, ${result.quote_responses} kundesvar, ${result.failed} fejl`);

  // Svar i ventende tråde, som en tidligere scanning gemte uden at genkende tråden, tages med i trin 2.
  if (tasks.leads && userIds.length) {
    const replies = await unhandledThreadReplies(orgId, await threads.all(), new Set(stored.map((s) => s.entry.item.id))).catch((err: unknown) => {
      logWarning(`[Salgsagent] Ubehandlede svar i tråde for org ${orgId} kunne ikke hentes`, err);
      return [];
    });
    for (const { item, thread } of replies) {
      const mailbox = thread.anchor.mailboxUser && userIds.includes(thread.anchor.mailboxUser) ? thread.anchor.mailboxUser : userIds[0]!;
      const ctx = { orgId, userId: mailbox, signature };
      const email: EmailInput = { fromName: item.fromName, fromEmail: item.fromEmail, subject: item.subject, body: item.bodyPreview ?? "" };
      // Hører svaret ikke til tråden, eller fejler vurderingen, bliver det liggende som kundesvar.
      const assessed = await threadAssessment(email, thread, item.id, ctx);
      if (!assessed?.assessment) continue;
      const updated = await step(`Svar ${item.id} i tråd`, () => reclassifyInboxItem(orgId, item.id, "lead", assessed.assessment!.lead));
      if (updated) stored.push({ ctx, entry: { item: updated, email, response: null, thread: assessed } });
    }
  }

  // Trin 2: nye leads. Fejler behandlingen (eller er trinnet slået fra), forbliver leadet ubehandlet, så brugeren kan oprette
  // tilbuddet fra chatten.
  for (const { ctx, entry } of tasks.leads ? stored.filter((s) => s.entry.item.classification === "lead" && (s.entry.thread ? s.entry.thread.assessment : s.entry.item.parsedData)) : []) {
    const { thread } = entry;
    const outcome = await step(`Behandling af lead ${entry.item.id}`, () =>
      thread?.assessment ? handleThreadReply(entry.item, thread.thread, thread.assessment, ctx) : processLead(entry.item, entry.email, ctx),
    );
    if (outcome?.kind === "reply_draft") result.replies_drafted++;
    if (outcome?.kind === "quote_send") result.quotes_drafted++;
  }
  log(`Org ${orgId} trin 2: ${result.quotes_drafted} tilbud og ${result.replies_drafted} svar forberedt`);

  // Kundesvar fra tidligere kørsler, som agenten aldrig har lavet noget til, får et svar-udkast nu. Svarene knyttes til
  // organisationens første postkasse; mailen sendes fra den, der godkender.
  if (tasks.replies && userIds.length) {
    const fresh = new Set(stored.map((s) => s.entry.item.id));
    const earlier = (await step(`Ubesvarede kundesvar for org ${orgId}`, () => unansweredQuoteResponses(orgId, fresh))) ?? [];
    const ctx = { orgId, userId: userIds[0]!, signature };
    for (const item of earlier) {
      const parsed = quoteResponseSchema.safeParse(item.parsedData);
      const email: EmailInput = { fromName: item.fromName, fromEmail: item.fromEmail, subject: item.subject, body: item.bodyPreview ?? "" };
      stored.push({ ctx, entry: { item, email, response: parsed.success ? parsed.data : null } });
    }
  }

  // Trin 3: kundesvar.
  for (const { ctx, entry } of stored.filter((s) => s.entry.item.classification === "quote_response")) {
    const outcome = await step(`Kundesvar ${entry.item.id}`, () => handleQuoteResponse(entry.item, entry.email, entry.response, ctx, { draftReply: tasks.replies }));
    if (outcome?.quoteStatus === "accepteret") result.quotes_accepted++;
    if (outcome?.quoteStatus === "afvist") result.quotes_rejected++;
    if (outcome?.action?.actionType === "reply_to_question") result.answers_drafted++;
  }
  log(`Org ${orgId} trin 3: ${result.quotes_accepted} accepteret, ${result.quotes_rejected} afvist, ${result.answers_drafted} svar forberedt`);

  // Trin 4 og 5: kun ved fuld kørsel. Handlingerne knyttes til organisationens første postkasse.
  if (full && userIds.length) {
    const ctx = { orgId, userId: userIds[0]!, signature };
    if (tasks.followups) {
      const followups = await step(`Opfølgning for org ${orgId}`, () => runFollowups(ctx, now));
      result.followups_drafted = followups?.drafted ?? 0;
      result.quotes_lost = followups?.lost ?? 0;
    }
    if (tasks.reminders) result.reminders_drafted = (await step(`Betalingspåmindelser for org ${orgId}`, () => runPaymentReminders(ctx, now))) ?? 0;
    log(`Org ${orgId} trin 4-5: ${result.followups_drafted} opfølgninger, ${result.quotes_lost} tabte tilbud, ${result.reminders_drafted} påmindelser`);
  }
  result.pending_actions = result.replies_drafted + result.quotes_drafted + result.answers_drafted + result.followups_drafted + result.reminders_drafted;

  if (errors.length) log(`Org ${orgId}: ${errors.length} fejl, fx ${errors[0]}`);
  if (jobId) {
    await updateSyncJob(jobId, {
      status: errors.length ? "failed" : "completed",
      records_synced: result.scanned,
      error: errors.length ? errors.slice(0, 5).join("; ") : null,
      completed_at: new Date().toISOString(),
    }).catch((err: unknown) => logWarning(`[Salgsagent] Sync-job for org ${orgId} kunne ikke opdateres`, err));
  }
  return result;
}

// Locks på tværs af maskiner (distributed_locks): én for kørslen af alle organisationer og én pr. organisation for "Kør nu".
// Manuelle kørsler for forskellige organisationer må køre samtidig, men ikke sammen med en kørsel af alle. Begge veje tager
// først deres egen lock og tjekker derefter den andens, så to samtidige starter aldrig begge kører (højst springes begge over).
const SCAN_ALL_LOCK = "sales-agent:all";
const SCAN_ORG_LOCK_PREFIX = "sales-agent:org:";

export class NoMailboxError extends Error {}

// "Kør nu" på Agenter-siden: hele pipelinen (trin 1-5) for kun den ene organisation. null, hvis en scanning allerede kører (manuel eller planlagt).
// Kaster NoMailboxError, hvis ingen i organisationen har forbundet Outlook (eller Outlook ikke er slået til), og AgentPausedError,
// hvis salgsagenten er pauset.
export async function scanOrganizationNow(orgId: string): Promise<OrgScanResult | null> {
  if ((await activeLocks(SCAN_ALL_LOCK)).length) return null;
  const lock = await acquireLock(`${SCAN_ORG_LOCK_PREFIX}${orgId}`, { scope: orgId });
  if (!lock) return null;
  try {
    if ((await activeLocks(SCAN_ALL_LOCK)).length) return null;
    const settings = await settingsOrDefault(orgId);
    if (isPaused(settings, "sales")) throw new AgentPausedError("Salgsagenten er pauset. Genoptag den for at køre den.");
    const userIds = (await listOutlookMailboxes()).filter((m) => m.orgId === orgId).map((m) => m.userId);
    if (!userIds.length) throw new NoMailboxError("Ingen i organisationen har forbundet en Outlook-indbakke.");
    const result = await scanOrganization(orgId, userIds, { full: true }, settings);
    log(`Manuel kørsel af org ${orgId}: ${result.scanned} nye mails, ${result.pending_actions} handlinger til godkendelse, ${result.failed} fejl`);
    return result;
  } finally {
    await lock.release();
  }
}

// Alle postkasser, én organisation ad gangen. null, hvis en scanning allerede kører. full: også trin 4 og 5. scheduled: organisationer,
// hvis kørselsplan ikke omfatter denne kørsel, springes over.
export async function scanAllInboxes(options: ScanOptions = {}): Promise<InboxScanSummary | null> {
  const lock = await acquireLock(SCAN_ALL_LOCK);
  if (!lock) return null;
  try {
    if ((await activeLocks(SCAN_ORG_LOCK_PREFIX)).length) return null;
    const mailboxes = await listOutlookMailboxes();
    const byOrg = new Map<string, string[]>();
    for (const { orgId, userId } of mailboxes) byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), userId]);

    const summary: InboxScanSummary = { orgs: 0, ...emptyResult() };
    for (const [orgId, userIds] of byOrg) {
      const settings = await settingsOrDefault(orgId);
      if (options.scheduled && !scheduledFor(settings.schedule, Boolean(options.full))) continue;
      summary.orgs++;
      const result = await scanOrganization(orgId, userIds, options, settings);
      for (const key of Object.keys(result) as (keyof OrgScanResult)[]) summary[key] += result[key];
    }
    log(`${options.full ? "Fuld kørsel" : "Kørsel"} af ${summary.orgs} organisationer: ${summary.scanned} nye mails, ${summary.leads} leads, ${summary.pending_actions} handlinger til godkendelse, ${summary.failed} fejl`);
    return summary;
  } finally {
    await lock.release();
  }
}
