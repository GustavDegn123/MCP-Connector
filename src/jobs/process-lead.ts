import * as z from "zod/v4";
import { buildQuoteEmail } from "../connectors/inbox/quote-email.js";
import { createQuoteFromLead } from "../connectors/inbox/quote-from-lead.js";
import { type AgentAction, createAgentAction } from "../db/agent-actions.js";
import type { InboxItem, ParsedLead } from "../db/inbox.js";
import { calculateEstimate } from "../db/project-estimates.js";
import { listPricingRules, type PricingRule } from "../db/pricing-rules.js";
import { type PriceSource, priceSourceFromEstimate } from "../db/price-sources.js";
import type { QuoteItemInput } from "../db/quote-items.js";
import { formatDKK } from "../lib/format.js";
import { buildQuotePdf, quoteSender } from "../lib/quote-pdf.js";
import { checkTilbudLimit } from "../services/index.js";
import { type AgentContext, askForJson, type EmailInput, isReply, withSignature } from "./agent-common.js";

// Indbakke-agentens næste skridt efter et nyt lead (kaldes fra jobs/inbox-scan.ts): Claude vurderer, om mailen er nok til et tilbud.
// Mangler der noget, skriver Claude et venligt svar, der beder om det. Ellers opretter agenten selv kunde, sag og tilbud
// (interne handlinger) med linjeposter prissat ud fra organisationens prisregler og historik (calculateEstimate); Claude finder
// kun mængden og fordelingen på poster, aldrig prisen. Mailen til kunden sendes ALDRIG herfra: den gemmes som en agent-handling,
// der venter på brugerens godkendelse (db/agent-actions.ts, api/agent-actions.ts).

const MAX_BODY_CHARS = 8000;
const MAX_LINES = 6;

const assessmentSchema = z.object({
  sufficient: z.boolean().catch(false),
  missing: z.array(z.string()).catch([]),
  reply: z.string().nullable().catch(null),
  project_type: z.string().nullable().catch(null),
  quantity: z.number().positive().nullable().catch(null),
  line_items: z.array(z.object({ description: z.string().trim().min(1), share: z.number().positive() })).catch([]),
});

export type LeadAssessment = z.output<typeof assessmentSchema>;

export type LeadOutcome =
  | { kind: "reply_draft" | "quote_send"; action: AgentAction }
  // Tilbuddet er oprettet, men der var ingen prisregel eller historik at prise det ud fra; brugeren sætter prisen i chatten.
  | { kind: "needs_price"; quoteId: string }
  // Ingen gyldig modtager at svare.
  | { kind: "skipped"; reason: string };

const ruleLine = (rule: PricingRule) => {
  const price = rule.defaultPricePerUnit ?? (rule.minPricePerUnit !== null && rule.maxPricePerUnit !== null ? (rule.minPricePerUnit + rule.maxPricePerUnit) / 2 : null);
  return `- ${rule.projectType} (pris pr. ${rule.unit}${price !== null ? `: ${formatDKK(price)}` : ""})`;
};

function assessmentPrompt(email: EmailInput, lead: ParsedLead | null, rules: PricingRule[], companyName: string): string {
  return `Du er en AI-assistent for den danske håndværkervirksomhed ${companyName}. En potentiel kunde har skrevet. Vurdér, om henvendelsen indeholder nok information til at lave et tilbud.

Afsender: ${email.fromName ?? ""} <${email.fromEmail ?? ""}>
Emne: ${email.subject ?? ""}
Indhold: ${email.body.slice(0, MAX_BODY_CHARS)}

Udtrukne data: ${JSON.stringify(lead ?? {})}

Virksomhedens opgavetyper med prisregler:
${rules.length ? rules.map(ruleLine).join("\n") : "(ingen prisregler)"}

Nok information betyder ALLE tre:
1. Opgavetypen er klar.
2. Adressen eller lokationen for arbejdet er angivet.
3. Omfanget kan anslås som en mængde i opgavetypens enhed (typisk m²).

Svar med præcis ét JSON-objekt:
{
  "sufficient": true | false,
  "missing": ["kort beskrivelse af hver manglende oplysning"],
  "reply": "kun når sufficient er false: en venlig, kort dansk mail til kunden, der takker for henvendelsen og beder om de manglende oplysninger. Start med 'Kære <navn>,' og slut med 'Med venlig hilsen' og ${companyName} på hver sin linje. Ingen emnelinje, ingen pladsholdere i firkantede parenteser.",
  "project_type": "kun når sufficient er true: den opgavetype fra listen ovenfor, der passer, ellers kundens egen type",
  "quantity": kun når sufficient er true: mængden i opgavetypens enhed som tal, ellers null,
  "line_items": kun når sufficient er true: 2-${MAX_LINES} poster, som arbejdet naturligt deles i, fx [{"description": "Nedrivning og bortskaffelse af eksisterende tag", "share": 0.2}, ...]. share er postens andel af den samlede pris; andelene summer til 1. Angiv ALDRIG priser.
}`;
}

// Totalen fordeles på posterne efter deres andel; afrundingsresten lægges på den sidste, så linjerne summer til totalen.
export function allocateLines(total: number, items: LeadAssessment["line_items"]): QuoteItemInput[] | undefined {
  const lines = items.slice(0, MAX_LINES);
  const shares = lines.reduce((sum, item) => sum + item.share, 0);
  if (lines.length < 2 || !(shares > 0)) return undefined;
  let rest = total;
  return lines.map((item, i) => {
    const amount = i === lines.length - 1 ? rest : Math.round((total * item.share) / shares);
    rest -= amount;
    return { description: item.description.slice(0, 1000), fixedPrice: amount };
  });
}

// Prisgrundlaget pr. fordelt linje: linjens andel af totalen står i begrundelsen.
export function withPriceSources(lines: QuoteItemInput[] | undefined, total: number, source: (share: number) => PriceSource | null): QuoteItemInput[] | undefined {
  return lines?.map((line) => ({ ...line, priceSource: source(total > 0 ? (line.fixedPrice ?? 0) / total : 1) }));
}

const validEmail = (value: string | null | undefined) => (value && z.email().safeParse(value.trim()).success ? value.trim() : null);

export async function assessLead(email: EmailInput, lead: ParsedLead | null, rules: PricingRule[], companyName: string, ctx: AgentContext): Promise<LeadAssessment> {
  return assessmentSchema.parse(await askForJson("quote_generation", assessmentPrompt(email, lead, rules, companyName), 1500, ctx));
}

// Kaster TierLimitError, før Claude kaldes, når planens tilbud for måneden er brugt (services/tier-gating.ts).
export async function processLead(item: InboxItem, email: EmailInput, ctx: AgentContext): Promise<LeadOutcome> {
  const lead = (item.parsedData as ParsedLead | null) ?? null;
  await checkTilbudLimit(ctx.userId, ctx.orgId);
  const [rules, sender] = await Promise.all([listPricingRules(ctx.orgId), quoteSender(ctx.orgId)]);
  const assessment = await assessLead(email, lead, rules, sender.companyName, ctx);

  if (!assessment.sufficient || !assessment.quantity) {
    const to = validEmail(lead?.contact_email) ?? validEmail(item.fromEmail);
    if (!to) return { kind: "skipped", reason: "Henvendelsen har ingen gyldig email at svare til." };
    const body = assessment.reply?.trim();
    if (!body) throw new Error("Claude skrev ikke et svar til kunden.");
    const action = await createAgentAction(ctx.orgId, {
      mailboxUser: ctx.userId,
      inboxItemId: item.id,
      actionType: "reply_draft",
      relatedIds: { lead_id: item.id },
      draft: { to, subject: isReply(item.subject) ? (item.subject ?? "") : `Re: ${item.subject ?? "Din henvendelse"}`, body: withSignature(body, ctx.signature), missing: assessment.missing },
    });
    return { kind: "reply_draft", action };
  }

  const projectType = assessment.project_type ?? lead?.project_type;
  const estimate = projectType ? await calculateEstimate(ctx.orgId, { projectType, areaM2: assessment.quantity }) : null;
  const total = estimate?.total ?? null;
  const lines = total ? withPriceSources(allocateLines(total, assessment.line_items), total, (share) => priceSourceFromEstimate(estimate, assessment.quantity, share)) : undefined;
  const created = await createQuoteFromLead(
    ctx.orgId,
    { inbox_item_id: item.id, price_override: lines ? undefined : (total ?? undefined) },
    lines,
    priceSourceFromEstimate(estimate, assessment.quantity),
    ctx.userId,
  );
  if (!total) return { kind: "needs_price", quoteId: created.quoteId };

  // PDF'en bygges nu, så et tilbud, der ikke kan blive til en PDF, ikke ender som en handling, der fejler ved godkendelsen.
  const [pdf, mail] = await Promise.all([buildQuotePdf(created.quoteId, ctx.orgId), buildQuoteEmail(ctx.orgId, { quote_id: created.quoteId })]);
  if (!pdf) throw new Error(`Tilbud ${created.quoteId} findes ikke efter oprettelsen.`);
  const action = await createAgentAction(ctx.orgId, {
    mailboxUser: ctx.userId,
    inboxItemId: item.id,
    actionType: "quote_send",
    relatedIds: { lead_id: item.id, customer_id: created.customer.id, project_id: created.projectId, quote_id: created.quoteId },
    draft: { to: mail.to, subject: mail.subject, body: withSignature(mail.body, ctx.signature), attachment: pdf.fileName, totalExclVat: mail.totalExclVat },
  });
  return { kind: "quote_send", action };
}
