import * as z from "zod/v4";
import type { ToolContext } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { getTokens } from "../../db/supabase.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
import { sendGmail, sendGmailSchema } from "../google/gmail.js";
import { getGoogleTokens, withGoogleClient } from "../google/auth.js";
import { createEconomicClient, ECONOMIC_NOT_CONNECTED, type EconomicClient, economicError, getEconomicTokens, MAX_PAGE_SIZE } from "./auth.js";
import { daysOverdue } from "./overview.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";

export const TONES = ["venlig", "bestemt", "sidste_varsel"] as const;

export const sendPaymentReminderSchema = z.object({
  customerNumber: z.number().int().min(1).describe("Kundenummer i e-conomic"),
  invoiceNumbers: z
    .array(z.number().int().min(1))
    .min(1)
    .max(100)
    .optional()
    .describe("Bogførte fakturanumre der skal med; udelades for alle kundens forfaldne fakturaer"),
  tone: z.enum(TONES).default("venlig").describe("venlig (første påmindelse), bestemt eller sidste_varsel"),
  customMessage: z.string().trim().min(1).max(2000).optional().describe("Ekstra tekst der indsættes i mailen"),
});

export type PaymentReminderInput = z.output<typeof sendPaymentReminderSchema>;

// Forventelige stop (ingen email, ingen forfaldne fakturaer); beskeden går direkte til brugeren/AI'en.
export class ReminderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReminderError";
  }
}

export interface PaymentReminder {
  to: string[];
  subject: string;
  body: string;
  customerName: string;
  // Fakturaerne i mailen; låses fast ved bekræftelse, så den sendte mail svarer til den godkendte.
  invoiceNumbers: number[];
}

interface Customer {
  customerNumber: number;
  name: string;
  email?: string;
  attention?: { customerContactNumber: number };
}

interface OverdueInvoice {
  bookedInvoiceNumber: number;
  date: string;
  dueDate?: string;
  currency: string;
  remainder?: number;
}

interface Self {
  company?: {
    name?: string;
    addressLine1?: string;
    addressLine2?: string;
    zip?: string;
    city?: string;
    phoneNumber?: string;
    email?: string;
    companyIdentificationNumber?: string;
  };
  bankInformation?: {
    bankName?: string;
    bankSortCode?: string;
    bankAccountNumber?: string;
    ibanNumber?: string;
    swiftCode?: string;
  };
}

// --- Formatering ---

const amount = (value: number, currency: string) =>
  `${new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)} ${currency}`;

const longDate = (iso: string) =>
  new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE }).format(new Date(`${iso}T12:00:00`));

function deadline(days: number): string {
  return new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE }).format(new Date(Date.now() + days * 86_400_000));
}

// e-conomic tillader flere adresser i ét felt, adskilt af ; eller ,.
function customerEmails(email: string | undefined): string[] {
  return (email ?? "")
    .split(/[;,]/)
    .map((e) => e.trim())
    .filter((e) => z.email().safeParse(e).success);
}

const OPENINGS: Record<PaymentReminderInput["tone"], (plural: boolean) => string> = {
  venlig: (plural) => `Vi tillader os at minde om, at ${plural ? "nedenstående fakturaer" : "nedenstående faktura"} endnu ikke er betalt.`,
  bestemt: (plural) => `Vi skal hermed gøre opmærksom på, at ${plural ? "nedenstående fakturaer er forfaldne" : "nedenstående faktura er forfalden"} og fortsat ubetalt.`,
  sidste_varsel: () => "Trods tidligere henvendelser er nedenstående fortsat ubetalt.",
};

// Fristerne følger almindelig dansk praksis: 10 dage ved sidste varsel (som et inkassovarsel kræver).
const CLOSINGS: Record<PaymentReminderInput["tone"], () => string> = {
  venlig: () => "Har du allerede betalt, kan du se bort fra denne påmindelse.",
  bestemt: () => `Vi beder om, at beløbet indbetales senest ${deadline(8)}. Har du allerede betalt, kan du se bort fra denne mail.`,
  sidste_varsel: () =>
    `Beløbet skal være os i hænde senest ${deadline(10)}. Modtager vi ikke betaling inden da, vil vi tage stilling til videre skridt.`,
};

function paymentInstructions(self: Self | undefined, invoiceNumbers: number[]): string {
  const bank = self?.bankInformation;
  const reference = invoiceNumbers.length === 1 ? `fakturanummer ${invoiceNumbers[0]}` : "fakturanumrene";
  const accounts = [
    bank?.bankSortCode && bank.bankAccountNumber ? `Reg.nr. ${bank.bankSortCode}, kontonr. ${bank.bankAccountNumber}` : undefined,
    bank?.ibanNumber ? `IBAN ${bank.ibanNumber}${bank.swiftCode ? ` (SWIFT/BIC ${bank.swiftCode})` : ""}` : undefined,
  ].filter(Boolean);
  if (accounts.length === 0) return `Beløbet bedes indbetalt med angivelse af ${reference}.`;
  return [`Beløbet bedes indbetalt til${bank?.bankName ? ` ${bank.bankName}` : ""}:`, ...accounts.map((a) => `  ${a}`), `Angiv venligst ${reference} ved betaling.`].join("\n");
}

function signature(self: Self | undefined): string[] {
  const c = self?.company;
  if (!c?.name) return [];
  const address = [c.addressLine1, c.addressLine2, [c.zip, c.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const contact = [c.phoneNumber && `Tlf. ${c.phoneNumber}`, c.email].filter(Boolean).join(" · ");
  return [c.name, address, contact, c.companyIdentificationNumber && `CVR ${c.companyIdentificationNumber}`].filter((l): l is string => !!l);
}

function buildMail(
  args: PaymentReminderInput,
  customer: Customer,
  contactName: string | undefined,
  invoices: OverdueInvoice[],
  self: Self | undefined,
): Omit<PaymentReminder, "to" | "customerName"> {
  const numbers = invoices.map((i) => i.bookedInvoiceNumber);
  const plural = invoices.length > 1;

  const totals = new Map<string, number>();
  for (const i of invoices) totals.set(i.currency, (totals.get(i.currency) ?? 0) + (i.remainder ?? 0));

  const lines = invoices.map((i) => {
    const overdue = i.dueDate ? `, forfaldt ${longDate(i.dueDate)} (${daysOverdue(i.dueDate)} dage siden)` : "";
    return `• Faktura ${i.bookedInvoiceNumber} af ${longDate(i.date)}${overdue}: ${amount(i.remainder ?? 0, i.currency)}`;
  });

  const companyContact = [self?.company?.phoneNumber && `på ${self.company.phoneNumber}`, self?.company?.email && `på ${self.company.email}`]
    .filter(Boolean)
    .join(" eller ");

  const body = [
    `Kære ${contactName ?? customer.name}`,
    "",
    OPENINGS[args.tone](plural),
    "",
    ...lines,
    "",
    `Samlet udestående: ${[...totals].map(([currency, sum]) => amount(sum, currency)).join(" + ")}`,
    ...(args.customMessage ? ["", args.customMessage] : []),
    "",
    paymentInstructions(self, numbers),
    "",
    CLOSINGS[args.tone](),
    `Har du spørgsmål til ${plural ? "fakturaerne" : "fakturaen"}, er du velkommen til at kontakte os${companyContact ? ` ${companyContact}` : ""}.`,
    "",
    "Med venlig hilsen",
    ...signature(self),
  ].join("\n");

  return { subject: `Betalingspåmindelse - Faktura ${numbers.join(", ")}`, body, invoiceNumbers: numbers };
}

// --- Opslag i e-conomic ---

export async function buildPaymentReminder(client: EconomicClient, args: PaymentReminderInput): Promise<PaymentReminder> {
  const [customer, overdue, self] = await Promise.all([
    client.get<Customer>(`/customers/${args.customerNumber}`),
    client.getPage<OverdueInvoice>("/invoices/overdue", {
      pagesize: MAX_PAGE_SIZE,
      filter: `customer.customerNumber$eq:${args.customerNumber}`,
      sort: "date",
    }),
    // Firma- og bankoplysninger er pænt at have med, men mailen kan sendes uden.
    warnOnFailure(client.get<Self>("/self"), "e-conomic: firmaoplysninger til rykkeren kunne ikke hentes", undefined),
  ]);

  let invoices = overdue.collection.filter((i) => (i.remainder ?? 0) > 0);
  if (args.invoiceNumbers) {
    const wanted = new Set(args.invoiceNumbers);
    const missing = args.invoiceNumbers.filter((n) => !invoices.some((i) => i.bookedInvoiceNumber === n));
    if (missing.length) {
      throw new ReminderError(
        `Faktura ${missing.join(", ")} er ikke forfalden og ubetalt for ${customer.name} (kunde ${customer.customerNumber}), så der er ikke sendt nogen påmindelse. Tjek med list_overdue_invoices.`,
      );
    }
    invoices = invoices.filter((i) => wanted.has(i.bookedInvoiceNumber));
  }
  if (invoices.length === 0) {
    throw new ReminderError(`${customer.name} (kunde ${customer.customerNumber}) har ingen forfaldne, ubetalte fakturaer. Der er ikke noget at rykke for.`);
  }

  const to = customerEmails(customer.email);
  if (to.length === 0) {
    throw new ReminderError(
      `${customer.name} (kunde ${customer.customerNumber}) har ingen gyldig email i e-conomic. Tilføj en email på kunden i e-conomic og prøv igen.`,
    );
  }

  const contactName = customer.attention
    ? await client
        .get<{ name?: string }>(`/customers/${customer.customerNumber}/contacts/${customer.attention.customerContactNumber}`)
        .then((c) => c.name?.trim() || undefined, () => undefined)
    : undefined;

  return { to, customerName: customer.name, ...buildMail(args, customer, contactName, invoices, self) };
}

// --- Afsendelse via brugerens mail-connector ---

export type ReminderSender = "outlook" | "gmail";

export const SENDER_NAMES: Record<ReminderSender, string> = { outlook: "Outlook", gmail: "Gmail" };

// Outlook foretrækkes; Gmail hvis Outlook ikke er forbundet eller slået fra. null hvis ingen af dem kan bruges.
export async function reminderSender(userId: string): Promise<ReminderSender | null> {
  if (!(await personalConnectorBlocked(userId, "outlook")) && (await getTokens(userId, "outlook"))) return "outlook";
  if (!(await personalConnectorBlocked(userId, "google")) && (await getGoogleTokens(userId))) return "gmail";
  return null;
}

export function reminderAsText(reminder: PaymentReminder): string {
  return `Til: ${reminder.to.join(", ")}\nEmne: ${reminder.subject}\n\n${reminder.body}`;
}

async function sendReminder(ctx: ToolContext, sender: ReminderSender, reminder: PaymentReminder): Promise<string> {
  const mail = { to: reminder.to, subject: reminder.subject, body: reminder.body };
  if (sender === "gmail") return withGoogleClient(ctx.userId, (auth) => sendGmail(auth, sendGmailSchema.parse(mail)));
  // OutlookNotConnectedError kastes videre: mailen er ikke sendt.
  return sendMessage(await ctx.accessToken(), sendMessageSchema.parse(mail));
}

async function economicClient(userId: string): Promise<EconomicClient | string> {
  const blocked = await personalConnectorBlocked(userId, "economic");
  if (blocked) return blocked;
  const tokens = await getEconomicTokens(userId);
  return tokens ? createEconomicClient(tokens) : ECONOMIC_NOT_CONNECTED;
}

// Selve tool'et: bygger mailen og sender den. I chatten kører det først, når brugeren har godkendt preview'et.
export async function sendPaymentReminder(ctx: ToolContext, input: unknown): Promise<string> {
  const args = sendPaymentReminderSchema.parse(input);
  const client = await economicClient(ctx.userId);
  if (typeof client === "string") throw new Error(client);

  const reminder = await buildPaymentReminder(client, args).catch((err) => {
    throw economicError(err);
  });
  const sender = await reminderSender(ctx.userId);
  if (!sender) {
    throw new Error(`Ingen mail-connector (Outlook eller Gmail) er forbundet, så mailen er ikke sendt. Her er den, klar til at kopiere:\n\n${reminderAsText(reminder)}`);
  }
  const status = await sendReminder(ctx, sender, reminder);
  return JSON.stringify(
    {
      status,
      sentVia: SENDER_NAMES[sender],
      customer: reminder.customerName,
      to: reminder.to,
      subject: reminder.subject,
      invoiceNumbers: reminder.invoiceNumbers,
    },
    null,
    2,
  );
}

export type PreparedReminder =
  | { kind: "confirm"; input: PaymentReminderInput; details: Record<string, unknown> }
  | { kind: "answer"; result: string; isError: boolean };

// Til chattens bekræftelse: preview af præcis den mail, der sendes – eller et direkte svar, når der intet er at bekræfte.
export async function preparePaymentReminder(input: unknown, ctx: ToolContext): Promise<PreparedReminder> {
  const parsed = sendPaymentReminderSchema.safeParse(input);
  if (!parsed.success) return { kind: "answer", result: z.prettifyError(parsed.error), isError: true };

  try {
    const client = await economicClient(ctx.userId);
    if (typeof client === "string") return { kind: "answer", result: client, isError: true };

    const [reminder, sender] = await Promise.all([buildPaymentReminder(client, parsed.data), reminderSender(ctx.userId)]);
    if (!sender) {
      return {
        kind: "answer",
        result: `Ingen mail-connector (Outlook eller Gmail) er forbundet, så mailen kan ikke sendes herfra. Vis brugeren mailen, så den kan kopieres:\n\n${reminderAsText(reminder)}`,
        isError: false,
      };
    }
    return {
      kind: "confirm",
      // Fakturanumrene låses, så en faktura der betales imens, stopper afsendelsen i stedet for at ændre mailen.
      input: { ...parsed.data, invoiceNumbers: reminder.invoiceNumbers },
      details: { from: SENDER_NAMES[sender], customer: reminder.customerName, to: reminder.to, subject: reminder.subject, body: reminder.body },
    };
  } catch (err) {
    logWarning("Betalingspåmindelse kunne ikke forberedes", err);
    const mapped = economicError(err);
    return { kind: "answer", result: mapped instanceof Error ? mapped.message : String(mapped), isError: true };
  }
}
