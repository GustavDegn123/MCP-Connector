import type Anthropic from "@anthropic-ai/sdk";
import * as z from "zod/v4";
import { OutlookNotConnectedError, refreshTokenIfNeeded } from "../connectors/microsoft/auth.js";
import { listMessagesSince, type ReceivedMessage } from "../connectors/microsoft/mail.js";
import { getKnownMessageIds, INBOX_CLASSIFICATIONS, type InboxClassification, insertInboxItem } from "../db/inbox.js";
import { listOutlookMailboxes } from "../db/supabase.js";
import { createSyncJob, getLatestSyncJob, updateSyncJob } from "../db/sync.js";
import { logUsage } from "../db/usage.js";
import { anthropic } from "../lib/anthropic.js";
import { errorMessage, logWarning } from "../lib/log.js";

// Indbakke-agenten (tilbuds-agentens fase 1 og 2): scanner organisationernes Outlook-indbakker for nye mails, klassificerer dem
// med Claude og udtrækker detaljerne fra kundehenvendelser (leads). Trigges af POST /api/agents/scan-inbox (api/inbox-agent.ts).
// Hver scanning logges i sync.sync_jobs (connector "outlook", entity "inbox-scan"); den seneste gennemførte scannings starttid
// er næste scannings "siden". Fejler en mail, markeres scanningen som fejlet, så mailen prøves igen næste gang (dubletter
// undgås via outlook_message_id).

// Samme model som chattens standard og samtaletitlerne: hurtig og billig nok til klassificering. Platformens key, ikke orgens.
const MODEL = "claude-haiku-4-5-20251001";
const CONNECTOR = "outlook";
const ENTITY = "inbox-scan";
// Første scanning af en organisation ser et døgn tilbage.
const FIRST_SCAN_MS = 24 * 60 * 60 * 1000;
// Nyeste mails pr. postkasse pr. scanning; ved hvert 15. minut er det rigeligt.
const MAX_MESSAGES = 50;
const MAX_PREVIEW_CHARS = 2000;
const MAX_BODY_CHARS = 8000;

export interface EmailInput {
  fromName: string | null;
  fromEmail: string | null;
  subject: string | null;
  body: string;
}

// Til forbrugsloggen: postkassens ejer og organisation.
export interface AgentContext {
  orgId: string;
  userId: string;
}

export interface InboxScanSummary {
  orgs: number;
  scanned: number;
  leads: number;
  quote_responses: number;
  invoices: number;
  other: number;
  failed: number;
}

const SUMMARY_KEYS: Record<InboxClassification, "leads" | "quote_responses" | "invoices" | "other"> = {
  lead: "leads",
  quote_response: "quote_responses",
  invoice: "invoices",
  other: "other",
};

const log = (message: string) => console.log(`${new Date().toISOString()} [Inbox] ${message}`);

// --- Claude ---

const classificationSchema = z.object({
  classification: z.enum(INBOX_CLASSIFICATIONS),
  confidence: z.number().min(0).max(1).catch(0),
  reason: z.string().catch(""),
});

export type Classification = z.output<typeof classificationSchema>;

// Et felt, Claude har udfyldt forkert, bliver null i stedet for at kassere hele resultatet.
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().catch(null);

export const leadSchema = z.object({
  customer_name: nullable(z.string()),
  contact_person: nullable(z.string()),
  contact_email: nullable(z.string()),
  contact_phone: nullable(z.string()),
  address: nullable(z.string()),
  project_type: nullable(z.string()),
  description: nullable(z.string()),
  area_m2: nullable(z.number()),
  urgency: nullable(z.enum(["urgent", "normal", "flexible"])),
  special_requirements: z.array(z.string()).catch([]),
  confidence: z.number().min(0).max(1).catch(0),
});

export type ParsedLead = z.output<typeof leadSchema>;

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

// Sender prompten og returnerer det JSON-objekt, svaret indeholder (Claude kan pakke det i tekst eller en kodeblok).
async function askForJson(prompt: string, maxTokens: number, ctx: AgentContext): Promise<unknown> {
  const response = await anthropic().messages.create(
    { model: MODEL, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] },
    { timeout: 30_000 },
  );
  void logUsage(ctx.userId, ctx.orgId, ENTITY, response.model, response.usage.input_tokens, response.usage.output_tokens);
  const text = response.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error(`Claude svarede ikke med JSON: ${text.slice(0, 200)}`);
  return JSON.parse(json);
}

export async function classifyEmail(email: EmailInput, ctx: AgentContext): Promise<Classification> {
  return classificationSchema.parse(await askForJson(classificationPrompt(email), 200, ctx));
}

export async function parseLead(email: EmailInput, ctx: AgentContext): Promise<ParsedLead> {
  return leadSchema.parse(await askForJson(parsingPrompt(email), 1000, ctx));
}

// --- Scanning ---

// Klassificerer og gemmer én mail; leads får også udtrukket deres detaljer. Fejler parsingen, gemmes mailen uden dem.
async function processMessage(message: ReceivedMessage, ctx: AgentContext): Promise<InboxClassification | null> {
  const email: EmailInput = { fromName: message.fromName, fromEmail: message.fromEmail, subject: message.subject, body: message.body };
  const { classification } = await classifyEmail(email, ctx);
  let parsedData: ParsedLead | null = null;
  if (classification === "lead") {
    try {
      parsedData = await parseLead(email, ctx);
    } catch (err) {
      logWarning(`[Inbox] Parsing af lead ${message.id} fejlede`, err);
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
  });
  // null: en samtidig scanning nåede at gemme den først.
  return item ? classification : null;
}

type OrgScanResult = Omit<InboxScanSummary, "orgs">;

// Én organisations postkasser. Kaster aldrig; fejl tælles og står i sync-jobbet.
export async function scanOrganization(orgId: string, userIds: string[]): Promise<OrgScanResult> {
  const result: OrgScanResult = { scanned: 0, leads: 0, quote_responses: 0, invoices: 0, other: 0, failed: 0 };
  const errors: string[] = [];
  let jobId: string | null = null;
  try {
    const last = await getLatestSyncJob(orgId, CONNECTOR, ENTITY, "completed");
    const since = last?.startedAt ?? new Date(Date.now() - FIRST_SCAN_MS).toISOString();
    jobId = await createSyncJob(orgId, CONNECTOR, ENTITY);

    for (const userId of userIds) {
      const ctx = { orgId, userId };
      let messages: ReceivedMessage[];
      try {
        messages = await listMessagesSince(await refreshTokenIfNeeded(userId), since, MAX_MESSAGES);
      } catch (err) {
        // Forbindelsen er fjernet siden opslaget; ikke en fejl ved scanningen.
        if (err instanceof OutlookNotConnectedError) continue;
        errors.push(`${userId}: ${errorMessage(err)}`);
        continue;
      }
      const known = await getKnownMessageIds(messages.map((m) => m.id));
      for (const message of messages.filter((m) => !known.has(m.id))) {
        try {
          const classification = await processMessage(message, ctx);
          if (!classification) continue;
          result.scanned++;
          result[SUMMARY_KEYS[classification]]++;
        } catch (err) {
          result.failed++;
          errors.push(`${message.id}: ${errorMessage(err)}`);
        }
      }
    }
  } catch (err) {
    errors.push(errorMessage(err));
  }

  if (errors.length) log(`Org ${orgId}: ${errors.length} fejl, fx ${errors[0]}`);
  if (jobId) {
    await updateSyncJob(jobId, {
      status: errors.length ? "failed" : "completed",
      records_synced: result.scanned,
      error: errors.length ? errors.slice(0, 5).join("; ") : null,
      completed_at: new Date().toISOString(),
    }).catch((err: unknown) => logWarning(`[Inbox] Sync-job for org ${orgId} kunne ikke opdateres`, err));
  }
  return result;
}

let running: Promise<InboxScanSummary> | null = null;

// Alle postkasser, én organisation ad gangen. null, hvis en scanning allerede kører.
export async function scanAllInboxes(): Promise<InboxScanSummary | null> {
  if (running) return null;
  running = (async () => {
    const mailboxes = await listOutlookMailboxes();
    const byOrg = new Map<string, string[]>();
    for (const { orgId, userId } of mailboxes) byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), userId]);

    const summary: InboxScanSummary = { orgs: byOrg.size, scanned: 0, leads: 0, quote_responses: 0, invoices: 0, other: 0, failed: 0 };
    for (const [orgId, userIds] of byOrg) {
      const result = await scanOrganization(orgId, userIds);
      for (const key of Object.keys(result) as (keyof OrgScanResult)[]) summary[key] += result[key];
    }
    log(`Scannede ${summary.orgs} organisationer: ${summary.scanned} nye mails, ${summary.leads} leads, ${summary.failed} fejl`);
    return summary;
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}
