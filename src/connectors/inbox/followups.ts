import * as z from "zod/v4";
import { type InboxItem, listInboxItems } from "../../db/inbox.js";
import { getProject, updateProject } from "../../db/projects.js";
import { getFollowupState, getSentQuotes, markQuoteLost, MAX_FOLLOWUPS, type QuoteFollowupState, recordFollowup } from "../../db/quote-followups.js";
import { getQuote, getQuotes, updateQuoteStatus } from "../../db/quotes.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { errorMessage, logWarning } from "../../lib/log.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
import { loadQuoteMailContext, type QuoteMailContext } from "./quote-email.js";

// Opfølgning på sendte tilbud: hvilke tilbud der mangler opfølgning (list_pending_followups), opfølgningsmails fra brugerens Outlook
// (send_quote_followup), tabte tilbud (mark_quote_lost) og kundesvar, som indbakke-agenten kobler til tilbud (jobs/inbox-scan.ts).
// Højst tre opfølgninger pr. tilbud, med stigende tone. Alt sker i brugerens organisation.

const DAY_MS = 24 * 60 * 60 * 1000;
// Kunden får tid til at svare: dage siden afsendelsen (første opfølgning) eller siden seneste opfølgning.
const WAIT_DAYS: Record<number, number> = { 0: 3, 1: 4, 2: 7 };
const GROUP_LABELS: Record<number, string> = { 0: "Ingen opfølgning endnu", 1: "Fulgt op én gang", 2: "Fulgt op to gange" };
// Svar og automatiske statusskift vises i listen i en uge.
const RECENT_DAYS = 7;

export const TONES = { 1: "mild", 2: "direkte", 3: "sidste" } as const;

// Forventelige stop (ikke sendt, for mange opfølgninger, ingen email); beskeden går direkte til AI'en.
export class FollowupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FollowupError";
  }
}

const longDate = (iso: string) => new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE }).format(new Date(iso));
const daysSince = (iso: string, now: Date) => Math.floor((now.getTime() - new Date(iso).getTime()) / DAY_MS);

// --- Kundesvar (indbakke-agenten) ---

// negotiation: kunden vil forhandle pris eller omfang; den besvares som et spørgsmål (salgsagenten, jobs/sales-pipeline.ts).
export const RESPONSE_TYPES = ["accepted", "rejected", "question", "negotiation", "unclear"] as const;

export const quoteResponseSchema = z.object({
  response_type: z.enum(RESPONSE_TYPES),
  // Mangler eller er ugyldig: 0, så svaret aldrig ændrer tilbuddet automatisk.
  confidence: z.number().min(0).max(1).catch(0),
  summary: z.string().catch(""),
  lost_reason: z.string().nullable().catch(null),
});

// Accept og afslag ændrer kun tilbuddets status automatisk, når Claude er mindst så sikker; ellers venter svaret på brugeren.
export const AUTO_APPLY_CONFIDENCE = 0.9;

export type QuoteResponse = z.output<typeof quoteResponseSchema>;

// Det nyeste sendte tilbud, hvis kunde (eller oprindelige henvendelse) har afsenderens email; null, hvis intet passer.
export async function findQuoteForResponse(orgId: string, fromEmail: string): Promise<QuoteMailContext | null> {
  const sender = fromEmail.trim().toLowerCase();
  // getSentQuotes er sorteret med senest sendte først.
  for (const state of await getSentQuotes(orgId)) {
    const context = await loadQuoteMailContext(orgId, state.id);
    if (context?.customerEmails.some((email) => email.toLowerCase() === sender)) return context;
  }
  return null;
}

// Et afvist tilbud gør sagen tabt ("annulleret"), når sagen ikke har andre åbne tilbud og endnu ikke er sat i gang.
// Uden det ville sagen blive stående som "tilbud sendt" under Leads. Returnerer true, hvis sagen blev markeret som tabt.
export async function markProjectLostIfNoOpenQuotes(orgId: string, quoteId: string): Promise<boolean> {
  const quote = await getQuote(orgId, quoteId);
  if (!quote) return false;
  const project = await getProject(orgId, quote.projectId);
  if (!project || (project.status !== "ny" && project.status !== "tilbud_sendt")) return false;
  const open = (await getQuotes(orgId, { projectId: project.id })).some((q) => q.id !== quoteId && q.status !== "afvist");
  if (open) return false;
  await updateProject(orgId, project.id, { status: "annulleret" });
  return true;
}

// Accept eller afslag ændrer tilbuddets status; spørgsmål og uklare svar venter på brugeren. Kun et tilbud, der stadig er sendt,
// ændres. Returnerer den nye status, eller null, hvis intet blev ændret.
export async function applyQuoteResponse(orgId: string, quoteId: string, response: QuoteResponse): Promise<"accepteret" | "afvist" | null> {
  const state = await getFollowupState(orgId, quoteId);
  if (state?.status !== "sendt") return null;
  if (response.response_type === "accepted") {
    const quote = await updateQuoteStatus(orgId, quoteId, "accepteret");
    const project = quote ? await getProject(orgId, quote.projectId) : null;
    if (project && (project.status === "ny" || project.status === "tilbud_sendt")) await updateProject(orgId, project.id, { status: "accepteret" });
    return "accepteret";
  }
  if (response.response_type === "rejected") {
    await markQuoteLost(orgId, quoteId, response.lost_reason?.trim() || null);
    await markProjectLostIfNoOpenQuotes(orgId, quoteId);
    return "afvist";
  }
  return null;
}

// --- Salgsagentens automatiske opfølgning (jobs/sales-pipeline.ts) ---

// Dage efter afsendelsen: venlig opfølgning, sidste opfølgning, og tabt uden svar. Mellem to skridt går mindst GAP dage siden
// seneste opfølgning, så en opfølgning, der blev godkendt sent, ikke straks efterfølges af den næste.
export const AUTO_FOLLOWUP_DAYS = { first: 3, second: 7, lost: 14, gap: 3 } as const;

export type FollowupDue = { kind: "followup"; number: 1 | 2 } | { kind: "lost" } | null;

// Hvad et sendt tilbud skal have nu; null, hvis intet (ikke sendt, for tidligt, eller allerede fulgt op i dag).
export function followupDue(state: Pick<QuoteFollowupState, "status" | "sentAt" | "followupCount" | "lastFollowupAt">, now = new Date()): FollowupDue {
  if (state.status !== "sendt" || !state.sentAt) return null;
  const sent = daysSince(state.sentAt, now);
  if (state.followupCount > 0 && daysSince(state.lastFollowupAt ?? state.sentAt, now) < AUTO_FOLLOWUP_DAYS.gap) return null;
  if (state.followupCount === 0) return sent >= AUTO_FOLLOWUP_DAYS.first ? { kind: "followup", number: 1 } : null;
  if (state.followupCount === 1) return sent >= AUTO_FOLLOWUP_DAYS.second ? { kind: "followup", number: 2 } : null;
  return sent >= AUTO_FOLLOWUP_DAYS.lost ? { kind: "lost" } : null;
}

// --- list_pending_followups ---

function quoteEntry(state: QuoteFollowupState, context: QuoteMailContext, now: Date) {
  return {
    quoteId: state.id,
    customer: context.customerName,
    project: context.projectType,
    description: context.description,
    amountExclVat: context.total,
    sentAt: state.sentAt,
    daysSinceSent: state.sentAt ? daysSince(state.sentAt, now) : null,
    followups: state.followupCount,
    lastFollowupAt: state.lastFollowupAt ?? undefined,
  };
}

function responseEntry(item: InboxItem, customers: Map<string, string>) {
  const parsed = quoteResponseSchema.safeParse(item.parsedData);
  return {
    inboxItemId: item.id,
    received: item.receivedAt,
    from: item.fromName ? `${item.fromName} <${item.fromEmail ?? ""}>` : item.fromEmail,
    subject: item.subject,
    quoteId: item.quoteId ?? undefined,
    customer: item.quoteId ? customers.get(item.quoteId) : undefined,
    responseType: parsed.success ? parsed.data.response_type : undefined,
    summary: parsed.success ? parsed.data.summary : item.bodyPreview?.slice(0, 300),
    lostReason: parsed.success ? (parsed.data.lost_reason ?? undefined) : undefined,
    confidence: parsed.success ? parsed.data.confidence : undefined,
  };
}

export async function listPendingFollowups(orgId: string, now = new Date()) {
  const sent = await getSentQuotes(orgId);
  const contexts = new Map<string, QuoteMailContext>();
  // Samtidigt: agent-oversigten på chattens startskærm venter på svaret.
  await Promise.all(
    sent.map(async (state) => {
      const context = await loadQuoteMailContext(orgId, state.id);
      if (context) contexts.set(state.id, context);
    }),
  );

  const groups = [0, 1, 2].map((count) => ({ label: GROUP_LABELS[count]!, nextFollowup: count + 1, quotes: [] as ReturnType<typeof quoteEntry>[] }));
  const awaitingReply: (ReturnType<typeof quoteEntry> & { note: string })[] = [];
  for (const state of sent) {
    const context = contexts.get(state.id);
    if (!context || !state.sentAt) continue;
    if (state.followupCount >= MAX_FOLLOWUPS) {
      awaitingReply.push({ ...quoteEntry(state, context, now), note: `${MAX_FOLLOWUPS} opfølgninger sendt, afventer svar` });
      continue;
    }
    // Uden registreret tidspunkt for seneste opfølgning regnes fra afsendelsen.
    const since = state.followupCount > 0 && state.lastFollowupAt ? state.lastFollowupAt : state.sentAt;
    if (now.getTime() - new Date(since).getTime() > WAIT_DAYS[state.followupCount]! * DAY_MS) {
      groups[state.followupCount]!.quotes.push(quoteEntry(state, context, now));
    }
  }

  // Kundesvar: spørgsmål, uklare og ukoblede svar venter på brugeren; accept og afslag er registreret automatisk.
  const responses = await listInboxItems(orgId, { classification: "quote_response" });
  const recent = responses.filter((item) => daysSince(item.receivedAt ?? item.createdAt, now) <= RECENT_DAYS);
  const customers = new Map([...contexts].map(([id, c]) => [id, c.customerName]));
  // Accepterede og afviste tilbud er ikke længere sendt; deres kundenavn slås op særskilt.
  for (const quoteId of new Set(responses.map((item) => item.quoteId).filter((id): id is string => !!id && !customers.has(id)))) {
    const context = await loadQuoteMailContext(orgId, quoteId);
    if (context) customers.set(quoteId, context.customerName);
  }

  return {
    groups: groups.filter((g) => g.quotes.length),
    awaitingReply,
    customerResponsesToHandle: responses.filter((item) => !item.processed).map((item) => responseEntry(item, customers)),
    automaticallyRegistered: recent.filter((item) => item.processed).map((item) => responseEntry(item, customers)),
    note: "Tilbud vises først, når kunden har haft tid til at svare: 3 dage efter afsendelsen, 4 dage efter første og 7 dage efter anden opfølgning.",
  };
}

// --- send_quote_followup ---

export const sendQuoteFollowupSchema = z.object({
  quote_id: z.uuid().describe("Tilbuddets id fra list_pending_followups"),
  custom_message: z.string().trim().min(1).max(5000).optional().describe("Mailens tekst, hvis brugeren vil skrive den selv; ellers bruges standardteksten for opfølgningens nummer"),
});

export type SendQuoteFollowupInput = z.output<typeof sendQuoteFollowupSchema>;

export interface FollowupEmail {
  quoteId: string;
  followupNumber: 1 | 2 | 3;
  tone: (typeof TONES)[1 | 2 | 3];
  to: string;
  subject: string;
  body: string;
  customer: string;
  project: string;
  totalExclVat: number;
}

function followupBody(number: 1 | 2 | 3, context: QuoteMailContext, sentAt: string): string {
  const { contactPerson, description, sender } = context;
  const middle: Record<1 | 2 | 3, string[]> = {
    1: [
      `Jeg skriver for at høre, om I har haft mulighed for at gennemgå vores tilbud på ${description} af ${longDate(sentAt)}.`,
      "",
      "Har I spørgsmål, står vi naturligvis til rådighed.",
    ],
    2: [
      `Vi vil gerne sikre, at I har modtaget vores tilbud på ${description}.`,
      "",
      "Skal vi kigge forbi og gennemgå tilbuddet? Vi kan også justere omfanget, hvis I har ændrede behov.",
    ],
    3: [
      `Vores tilbud på ${description} er gældende til ${longDate(new Date(new Date(sentAt).getTime() + sender.validityDays * DAY_MS).toISOString())}.`,
      "",
      "Hvis I stadig er interesserede, hører vi gerne fra jer inden da.",
    ],
  };
  return [`Kære ${contactPerson},`, "", ...middle[number], "", "Med venlig hilsen", sender.companyName].join("\n").trimEnd();
}

// Mailen, der sendes; ændrer intet. Bruges både til bekræftelseskortet og selve afsendelsen.
export async function buildFollowupEmail(orgId: string, input: SendQuoteFollowupInput): Promise<FollowupEmail> {
  const [state, context] = await Promise.all([getFollowupState(orgId, input.quote_id), loadQuoteMailContext(orgId, input.quote_id)]);
  if (!state || !context) throw new FollowupError("Tilbuddet findes ikke.");
  if (state.status !== "sendt" || !state.sentAt) {
    throw new FollowupError(`Der kan kun følges op på sendte tilbud; tilbuddet har status ${state.status}.`);
  }
  if (state.followupCount >= MAX_FOLLOWUPS) {
    throw new FollowupError(`Der er allerede sendt ${MAX_FOLLOWUPS} opfølgninger på tilbuddet. Afvent kundens svar, eller markér det som tabt med mark_quote_lost.`);
  }
  if (!context.to) throw new FollowupError("Kunden har ingen gyldig email. Tilføj en email på kunden, og prøv igen.");

  const followupNumber = (state.followupCount + 1) as 1 | 2 | 3;
  return {
    quoteId: state.id,
    followupNumber,
    tone: TONES[followupNumber],
    to: context.to,
    subject: `Opfølgning på tilbud: ${context.projectType} — ${context.customerName}`,
    body: input.custom_message ?? followupBody(followupNumber, context, state.sentAt),
    customer: context.customerName,
    project: context.project.title,
    totalExclVat: context.total,
  };
}

// Sender opfølgningen fra brugerens Outlook og registrerer den. accessToken er brugerens Microsoft-token.
export async function sendQuoteFollowup(orgId: string, accessToken: string, input: SendQuoteFollowupInput) {
  const mail = await buildFollowupEmail(orgId, input);
  await sendMessage(accessToken, sendMessageSchema.parse({ to: [mail.to], subject: mail.subject, body: mail.body }));

  // Mailen er sendt: fejler registreringen, svarer toolet stadig "sendt" (med en advarsel), så mailen ikke sendes igen.
  let state: QuoteFollowupState | null = null;
  let warning: string | undefined;
  try {
    state = await recordFollowup(orgId, mail.quoteId, mail.followupNumber, mail.body);
  } catch (err) {
    logWarning(`Opfølgning på tilbud ${mail.quoteId} er sendt, men ikke registreret`, err);
    warning = `Mailen er sendt, men opfølgningen kunne ikke registreres (${errorMessage(err)}). Send ikke igen.`;
  }
  return {
    sent: true,
    message: `Opfølgning ${mail.followupNumber} sendt til ${mail.to}`,
    to: mail.to,
    subject: mail.subject,
    followupNumber: mail.followupNumber,
    followupCount: state?.followupCount,
    lastFollowupAt: state?.lastFollowupAt,
    warning,
  };
}

// --- mark_quote_lost ---

export const markQuoteLostSchema = z.object({
  quote_id: z.uuid().describe("Tilbuddets id"),
  reason: z.string().trim().min(1).max(500).optional().describe("Hvorfor kunden har sagt nej, fx 'pris', 'valgte anden leverandør' eller 'projektet er udskudt'"),
});

export type MarkQuoteLostInput = z.output<typeof markQuoteLostSchema>;

// Til bekræftelseskortet; kaster FollowupError, hvis tilbuddet ikke kan markeres som tabt.
export async function markQuoteLostDetails(orgId: string, input: MarkQuoteLostInput) {
  const [state, context] = await Promise.all([getFollowupState(orgId, input.quote_id), loadQuoteMailContext(orgId, input.quote_id)]);
  if (!state || !context) throw new FollowupError("Tilbuddet findes ikke.");
  if (state.status === "accepteret") {
    throw new FollowupError("Tilbuddet er accepteret. Er det forkert, så ret status med update_quote_status først.");
  }
  return {
    customer: context.customerName,
    project: context.project.title,
    totalExclVat: context.total,
    status: state.status,
    reason: input.reason ?? null,
  };
}

export async function markQuoteLostTool(orgId: string, input: MarkQuoteLostInput) {
  const details = await markQuoteLostDetails(orgId, input);
  const state = await markQuoteLost(orgId, input.quote_id, input.reason ?? null);
  if (!state) throw new FollowupError("Tilbuddet findes ikke.");
  const projectLost = await markProjectLostIfNoOpenQuotes(orgId, input.quote_id);
  return {
    updated: true,
    message: `Tilbuddet til ${details.customer} er markeret som tabt.${state.lostReason ? ` Årsag: ${state.lostReason}.` : ""}${projectLost ? " Sagen er også markeret som tabt." : ""}`,
    projectLost,
    quoteId: state.id,
    status: state.status,
    lostReason: state.lostReason,
  };
}
