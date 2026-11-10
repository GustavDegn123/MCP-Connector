import * as z from "zod/v4";
import { getCustomer } from "../../db/customers.js";
import { getInboxItemByQuote, leadSchema } from "../../db/inbox.js";
import { getProject, updateProject } from "../../db/projects.js";
import { estimatedLineTotal } from "../../db/quote-items.js";
import { getQuoteWithItems, quotedPrice, updateQuoteStatus } from "../../db/quotes.js";
import { errorMessage, logWarning } from "../../lib/log.js";
import { buildQuotePdf, quoteSender } from "../../lib/quote-pdf.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";

// Tilbud sendt til kunden som mail fra brugerens Outlook med tilbuds-PDF'en vedhæftet. Modtageren er kundens email på sagen,
// ellers kontaktmailen fra den henvendelse, tilbuddet blev oprettet fra. Efter afsendelsen er tilbuddet "sendt" (sent_at stemples),
// og en ny sag rykker til "tilbud_sendt". Alle opslag sker i brugerens organisation.

export const sendQuoteEmailSchema = z.object({
  quote_id: z.uuid().describe("Tilbuddets id, fx quoteId fra create_quote_from_lead"),
  custom_message: z.string().trim().min(1).max(5000).optional().describe("Mailens tekst, hvis brugeren vil skrive den selv; ellers bruges en standard dansk tilbudsmail"),
});

export type SendQuoteEmailInput = z.output<typeof sendQuoteEmailSchema>;

// Forventelige stop (ingen pris, ingen modtager, allerede besvaret); beskeden går direkte til AI'en.
export class QuoteEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuoteEmailError";
  }
}

export const NO_PRICE_ERROR = "Tilbuddet har ingen pris — sæt en pris først";

export interface QuoteEmail {
  quoteId: string;
  to: string;
  subject: string;
  body: string;
  customer: string;
  project: string;
  totalExclVat: number;
}

export const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
export const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const validEmail = (value: string | null | undefined) => (value && z.email().safeParse(value.trim()).success ? value.trim() : null);

// Det, mails om et tilbud bygger på: tilbuddet, sagen, kunden og modtageren. Modtageren er kundens email, ellers kontaktmailen
// fra den henvendelse, tilbuddet blev oprettet fra; null, hvis ingen er gyldig. null, hvis tilbuddet eller sagen ikke findes.
export async function loadQuoteMailContext(orgId: string, quoteId: string) {
  const quote = await getQuoteWithItems(orgId, quoteId);
  if (!quote) return null;
  const project = await getProject(orgId, quote.quote.projectId);
  if (!project) return null;
  const [customer, lead, sender] = await Promise.all([
    project.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
    getInboxItemByQuote(orgId, quote.quote.id),
    quoteSender(orgId),
  ]);
  const parsed = lead ? leadSchema.safeParse(lead.parsedData ?? {}) : null;
  const leadData = parsed?.success ? parsed.data : null;

  const to = validEmail(customer?.email) ?? validEmail(leadData?.contact_email) ?? validEmail(lead?.fromEmail);
  const customerName = customer?.name ?? leadData?.customer_name ?? lead?.fromName ?? to ?? "kunden";
  return {
    quote,
    project,
    // Alle adresser, kunden kan svare fra (til at koble svar til tilbuddet).
    customerEmails: [customer?.email, leadData?.contact_email, lead?.fromEmail].map(validEmail).filter((e): e is string => e !== null),
    to,
    customerName,
    contactPerson: customer?.contactPerson ?? leadData?.contact_person ?? customerName,
    // Én linje (som fra en henvendelse): dens tekst; flere linjer: sagens titel.
    description: quote.items.length === 1 ? quote.items[0]!.description : project.title,
    projectType: capitalize(project.type ?? project.title),
    total: quotedPrice(quote),
    sender,
  };
}

export type QuoteMailContext = NonNullable<Awaited<ReturnType<typeof loadQuoteMailContext>>>;

// Mailen, der sendes; ændrer intet. Bruges både til bekræftelseskortet og selve afsendelsen.
export async function buildQuoteEmail(orgId: string, input: SendQuoteEmailInput): Promise<QuoteEmail> {
  const context = await loadQuoteMailContext(orgId, input.quote_id);
  if (!context) throw new QuoteEmailError("Tilbuddet findes ikke.");
  const { quote, project, to, customerName, contactPerson, description, total, sender } = context;
  if (quote.quote.status === "accepteret" || quote.quote.status === "afvist") {
    throw new QuoteEmailError(`Tilbuddet er allerede ${quote.quote.status} af kunden, så det sendes ikke igen.`);
  }
  if (!quote.items.some((item) => estimatedLineTotal(item) > 0)) throw new QuoteEmailError(NO_PRICE_ERROR);
  if (!to) throw new QuoteEmailError("Kunden har ingen gyldig email. Tilføj en email på kunden, og prøv igen.");

  const body =
    input.custom_message ??
    [
      `Kære ${contactPerson},`,
      "",
      `Tak for din henvendelse. Vedhæftet finder du vores tilbud på ${description}.`,
      "",
      `Tilbudssum: ${amountFormat.format(total)} kr. ekskl. moms`,
      "",
      `Tilbuddet er gældende i ${sender.validityDays} dage.`,
      "",
      "Har du spørgsmål, er du velkommen til at kontakte os.",
      "",
      "Med venlig hilsen",
      sender.companyName,
    ].join("\n").trimEnd();

  return {
    quoteId: quote.quote.id,
    to,
    subject: `Tilbud: ${context.projectType} — ${customerName}`,
    body,
    customer: customerName,
    project: project.title,
    totalExclVat: total,
  };
}

// Sender mailen med PDF'en og markerer tilbuddet som sendt. accessToken er brugerens Microsoft-token. subject erstatter
// standardemnet (agentens udkast har sit eget emne, fx "Tilbud: Maling og gulvslibning, Nøjsomhedsvej 9").
export async function sendQuoteEmail(orgId: string, accessToken: string, input: SendQuoteEmailInput, options: { subject?: string } = {}) {
  const built = await buildQuoteEmail(orgId, input);
  const mail = { ...built, subject: options.subject?.trim() || built.subject };
  const pdf = await buildQuotePdf(mail.quoteId, orgId);
  if (!pdf) throw new QuoteEmailError("Tilbuddet findes ikke.");

  await sendMessage(accessToken, sendMessageSchema.parse({ to: [mail.to], subject: mail.subject, body: mail.body }), [
    { name: pdf.fileName, contentType: "application/pdf", content: pdf.buffer },
  ]);

  // Mailen er sendt: fejler statusopdateringen, svarer toolet stadig "sendt" (med en advarsel), så mailen ikke sendes igen.
  let quote: Awaited<ReturnType<typeof updateQuoteStatus>> = null;
  let warning: string | undefined;
  try {
    quote = await updateQuoteStatus(orgId, mail.quoteId, "sendt");
    const project = quote ? await getProject(orgId, quote.projectId) : null;
    if (project?.status === "ny") await updateProject(orgId, project.id, { status: "tilbud_sendt" });
  } catch (err) {
    logWarning(`Tilbud ${mail.quoteId} er sendt, men status kunne ikke opdateres`, err);
    warning = `Mailen er sendt, men tilbuddets status kunne ikke sættes til sendt (${errorMessage(err)}). Send ikke igen; brug update_quote_status.`;
  }

  return {
    sent: true,
    message: `Tilbud sendt til ${mail.to}`,
    to: mail.to,
    subject: mail.subject,
    attachment: pdf.fileName,
    quoteId: mail.quoteId,
    quoteNumber: pdf.number,
    status: quote?.status,
    sentAt: quote?.sentAt,
    warning,
  };
}
