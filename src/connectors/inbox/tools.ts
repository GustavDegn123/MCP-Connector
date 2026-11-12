import * as z from "zod/v4";
import type { ConnectorTool, ToolContext } from "../../tools/types.js";
import { listInboxItems } from "../../db/inbox.js";
import { getAgentOverview } from "./agent-overview.js";
import { personalConnectorBlocked, resolveOrg } from "../../db/users.js";
import { errorMessage, logWarning } from "../../lib/log.js";
import { createQuoteFromLead, createQuoteFromLeadSchema, LeadError, leadPlanDetails, planQuoteFromLead } from "./quote-from-lead.js";
import { buildQuoteEmail, QuoteEmailError, sendQuoteEmail, sendQuoteEmailSchema } from "./quote-email.js";
import {
  buildFollowupEmail,
  FollowupError,
  listPendingFollowups,
  markQuoteLostDetails,
  markQuoteLostSchema,
  markQuoteLostTool,
  sendQuoteFollowup,
  sendQuoteFollowupSchema,
} from "./followups.js";

// Tilbuds-agenten: kundehenvendelser, som indbakke-agenten (jobs/inbox-scan.ts) har fundet i organisationens Outlook-indbakker,
// bliver til sag og tilbud (create_quote_from_lead), som sendes til kunden fra brugerens Outlook (send_quote_email) og følges op
// (list_pending_followups, send_quote_followup, mark_quote_lost). Alt filtrerer på brugerens org_id.
// I chatten kræver de skrivende tools brugerens bekræftelse (api/chat-tools.ts).

const orgIdFor = async (userId: string) => (await resolveOrg(userId, "Indbakken")).orgId;

export const listInboxLeadsSchema = z.object({
  include_processed: z.boolean().default(false).describe("Medtag også henvendelser, der allerede er behandlet (blevet til en sag eller et tilbud)"),
});

async function listInboxLeads(userId: string, { include_processed }: z.output<typeof listInboxLeadsSchema>): Promise<string> {
  const orgId = await orgIdFor(userId);
  const leads = await listInboxItems(orgId, { classification: "lead", processed: include_processed ? undefined : false });
  if (!leads.length) {
    return include_processed ? "Indbakke-agenten har ikke fundet nogen kundehenvendelser endnu." : "Der er ingen nye kundehenvendelser, der venter på at blive behandlet.";
  }
  return JSON.stringify(
    leads.map((lead) => ({
      id: lead.id,
      received: lead.receivedAt,
      from: lead.fromName ? `${lead.fromName} <${lead.fromEmail ?? ""}>` : lead.fromEmail,
      subject: lead.subject,
      processed: lead.processed,
      projectId: lead.projectId ?? undefined,
      quoteId: lead.quoteId ?? undefined,
      // null, hvis detaljerne ikke kunne udtrækkes; så står henvendelsen i preview.
      details: lead.parsedData,
      preview: lead.parsedData ? undefined : lead.bodyPreview,
    })),
    null,
    2,
  );
}

// Mail fra brugerens Outlook: Outlook skal være slået til for organisationen. OutlookNotConnectedError kastes videre med sin besked:
// intet er sendt.
async function outlookToken(ctx: ToolContext): Promise<string> {
  const blocked = await personalConnectorBlocked(ctx.userId, "outlook");
  if (blocked) throw new Error(blocked);
  return ctx.accessToken();
}

async function sendQuoteEmailTool(ctx: ToolContext, input: unknown): Promise<string> {
  const args = sendQuoteEmailSchema.parse(input);
  const orgId = await orgIdFor(ctx.userId);
  return JSON.stringify(await sendQuoteEmail(orgId, await outlookToken(ctx), args), null, 2);
}

async function sendQuoteFollowupTool(ctx: ToolContext, input: unknown): Promise<string> {
  const args = sendQuoteFollowupSchema.parse(input);
  const orgId = await orgIdFor(ctx.userId);
  return JSON.stringify(await sendQuoteFollowup(orgId, await outlookToken(ctx), args), null, 2);
}

// --- Bekræftelseskort i chatten ---

type Prepared = { kind: "confirm"; input: unknown; details: unknown } | { kind: "answer"; result: string; isError: boolean };

// Forventelige stop (fx allerede behandlet, ingen pris) går direkte til AI'en i stedet for et kort.
async function prepare<S extends z.ZodObject>(schema: S, input: unknown, build: (args: z.output<S>) => Promise<unknown>, stops: (new (...a: any[]) => Error)[]): Promise<Prepared> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { kind: "answer", result: z.prettifyError(parsed.error), isError: true };
  try {
    return { kind: "confirm", input: parsed.data, details: await build(parsed.data) };
  } catch (err) {
    if (!stops.some((stop) => err instanceof stop)) logWarning("Bekræftelseskort kunne ikke forberedes", err);
    return { kind: "answer", result: errorMessage(err), isError: true };
  }
}

export function prepareQuoteFromLead(input: unknown, ctx: ToolContext): Promise<Prepared> {
  return prepare(createQuoteFromLeadSchema, input, async (args) => leadPlanDetails(await planQuoteFromLead(await orgIdFor(ctx.userId), args)), [LeadError]);
}

export function prepareQuoteEmail(input: unknown, ctx: ToolContext): Promise<Prepared> {
  return prepare(
    sendQuoteEmailSchema,
    input,
    async (args) => {
      const blocked = await personalConnectorBlocked(ctx.userId, "outlook");
      if (blocked) throw new QuoteEmailError(blocked);
      const mail = await buildQuoteEmail(await orgIdFor(ctx.userId), args);
      return { from: "Outlook", customer: mail.customer, project: mail.project, to: mail.to, subject: mail.subject, totalExclVat: mail.totalExclVat, attachment: "Tilbud som PDF", body: mail.body };
    },
    [QuoteEmailError],
  );
}

export function prepareQuoteFollowup(input: unknown, ctx: ToolContext): Promise<Prepared> {
  return prepare(
    sendQuoteFollowupSchema,
    input,
    async (args) => {
      const blocked = await personalConnectorBlocked(ctx.userId, "outlook");
      if (blocked) throw new FollowupError(blocked);
      const mail = await buildFollowupEmail(await orgIdFor(ctx.userId), args);
      return {
        from: "Outlook",
        followup: `Opfølgning ${mail.followupNumber} af 3 (${mail.tone})`,
        customer: mail.customer,
        project: mail.project,
        to: mail.to,
        subject: mail.subject,
        totalExclVat: mail.totalExclVat,
        body: mail.body,
      };
    },
    [FollowupError],
  );
}

export function prepareMarkQuoteLost(input: unknown, ctx: ToolContext): Promise<Prepared> {
  return prepare(markQuoteLostSchema, input, async (args) => markQuoteLostDetails(await orgIdFor(ctx.userId), args), [FollowupError]);
}

export const inboxTools: ConnectorTool[] = [
  {
    name: "get_agent_overview",
    auditAction: "agent.overview",
    description:
      "Viser en samlet oversigt over ventende opgaver: henvendelser, tilbud, opfølgninger, økonomi og aktive projekter, der kræver opmærksomhed (overskredet budget, passeret deadline, ingen dokumenter). " +
      "count er det fulde antal; items er højst de 5 første. id på en henvendelse bruges i create_quote_from_lead, quote_id i send_quote_email og send_quote_followup. Ufaktureret arbejde er tilbudsbeløb ekskl. moms; forfaldne fakturaer er beløb inkl. moms i DKK.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx) => JSON.stringify(await getAgentOverview(await orgIdFor(ctx.userId)), null, 2),
  },
  {
    name: "list_inbox_leads",
    auditAction: "inbox.list_leads",
    description: "Viser nye kundehenvendelser fra indbakken der endnu ikke er behandlet",
    schema: listInboxLeadsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (ctx, input) => listInboxLeads(ctx.userId, listInboxLeadsSchema.parse(input)),
  },
  {
    name: "create_quote_from_lead",
    auditAction: "lead.create_quote",
    description:
      "Opretter sag og tilbud fra en kundehenvendelse fra list_inbox_leads: genbruger kunden, hvis den findes (samme email eller navn), ellers oprettes den; " +
      "sagen får type, adresse, areal og beskrivelse fra henvendelsen; tilbuddet er et udkast med én samlet linje, med price_override som pris eller uden pris. " +
      "Henvendelsen markeres som behandlet. Svaret har også BBR-data for adressen (bbr; byggeår, materialer, etager, opvarmning) og et prisestimat " +
      "ud fra prisregler og lignende sager (estimate; total, pris pr. m², poster, grundlag og tillid); begge kan mangle uden at det er en fejl. " +
      "Vis bagefter kunde og kontaktinfo, sag, beskrivelse og beløb (eller at prisen mangler), en linje med BBR-data (hvis bbr.found) " +
      "og estimatet med poster, grundlag (prisregel og antal lignende sager) og tillid (hvis estimate.total). Brug ikke estimatet som pris uden brugerens ja; " +
      "tilbyd at sætte pris (update_quote_item med fixedPrice på quoteItemId) og at sende tilbuddet (send_quote_email).",
    schema: createQuoteFromLeadSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (ctx, input) => {
      const args = createQuoteFromLeadSchema.parse(input);
      return JSON.stringify(await createQuoteFromLead(await orgIdFor(ctx.userId), args), null, 2);
    },
  },
  {
    name: "send_quote_email",
    auditAction: "quote.send_email",
    description:
      "Sender et tilbud til kunden som mail fra brugerens Outlook med tilbuddet som PDF vedhæftet, og sætter tilbuddet til sendt. " +
      "Modtageren er kundens email (eller kontaktmailen fra henvendelsen). Uden custom_message bruges en standard dansk tilbudsmail med tilbudssummen ekskl. moms. " +
      "Afvises, hvis tilbuddet ingen pris har. Brug dette tool i stedet for send_message og update_quote_status, når et tilbud skal sendes.",
    schema: sendQuoteEmailSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: sendQuoteEmailTool,
  },
  {
    name: "list_pending_followups",
    auditAction: "quote.list_followups",
    description:
      "Viser sendte tilbud der mangler opfølgning, grupperet efter antal opfølgninger (tilbud vises først 3 dage efter afsendelsen), " +
      "tilbud der afventer svar efter 3 opfølgninger, kundesvar der venter på brugeren (spørgsmål og uklare svar) og accept/afslag, " +
      "som indbakke-agenten har registreret den seneste uge. For hvert tilbud: kunde, beløb, dage siden afsendelse og antal opfølgninger.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx) => JSON.stringify(await listPendingFollowups(await orgIdFor(ctx.userId)), null, 2),
  },
  {
    name: "send_quote_followup",
    auditAction: "quote.followup",
    description:
      "Sender en opfølgningsmail på et sendt tilbud fra brugerens Outlook til kunden og registrerer opfølgningen. Højst 3 opfølgninger pr. tilbud, " +
      "med stigende tone: 1 mild (har I kigget på tilbuddet?), 2 direkte (skal vi kigge forbi?), 3 sidste (tilbuddet gælder til en dato). " +
      "Uden custom_message bruges standardteksten for opfølgningens nummer.",
    schema: sendQuoteFollowupSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: sendQuoteFollowupTool,
  },
  {
    name: "mark_quote_lost",
    auditAction: "quote.lost",
    description: "Markér et tilbud som tabt/afvist med valgfri årsag",
    schema: markQuoteLostSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (ctx, input) => JSON.stringify(await markQuoteLostTool(await orgIdFor(ctx.userId), markQuoteLostSchema.parse(input)), null, 2),
  },
];
