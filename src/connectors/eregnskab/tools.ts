import * as z from "zod/v4";
import { personalConnectorBlocked } from "../../db/users.js";
import { SERVER_URL } from "../../lib/env.js";
import { logWarning } from "../../lib/log.js";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { getEregnskabClient, withEregnskabClient } from "./auth.js";
import type { EregnskabClient, Params } from "./types.js";

// e-Regnskab-tools: kunder, tilbud, aftaler (sager), fakturaer, finans, tidsregistrering, lager og stamdata. Stierne er
// publicapi.e-regnskab.dk's; i demo mode svarer demo-data.ts med eksempeldata (auth.ts), og svarene siger det.
// Skrivende tools (opret kunde, tilbud, linjer, aftaler, accept og fakturering) kræver brugerens bekræftelse i chatten
// (api/chat-tools.ts, eregnskabConfirmDetails nedenfor).

const MAX_ITEMS = 100;
const DEMO_NOTE = "Demo mode: eksempeldata fra en fiktiv malervirksomhed. Intet er sendt til e-Regnskab.";

const id = (what: string) => z.number().int().min(1).describe(what);
const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();
const date = (what: string) => z.iso.date().optional().describe(`${what} (YYYY-MM-DD)`);
const search = optionalText(200).describe("Fritekstsøgning (delvist match)");
const accountNumber = z.string().trim().min(1).max(20).describe("Kundens kontonummer i e-Regnskab, fx 10001 (find det med list_eregnskab_customers)");
const period = { fromDate: date("Fra dato"), toDate: date("Til dato") };

// --- Schemas ---

export const emptySchema = z.object({});
export const searchSchema = z.object({ search });

export const getCustomerSchema = z.object({ accountNumber });

export const createCustomerSchema = z.object({
  name: z.string().trim().min(1).max(200).describe("Firma- eller personnavn"),
  cvr: z.string().trim().regex(/^\d{8}$/, "CVR-nummeret skal være 8 cifre").optional().describe("CVR-nummer (8 cifre); udelades for private"),
  ean: z.string().trim().regex(/^\d{13}$/, "EAN-nummeret skal være 13 cifre").optional().describe("EAN-nummer til offentlige kunder"),
  contactPerson: optionalText(200).describe("Kontaktperson"),
  email: z.email().optional().describe("Email"),
  phone: optionalText(30).describe("Telefon"),
  address: optionalText(200).describe("Adresse"),
  zipCode: optionalText(10).describe("Postnummer"),
  city: optionalText(100).describe("By"),
  paymentTermsDays: z.number().int().min(0).max(120).optional().describe("Betalingsfrist i dage; standard er firmaets"),
});

const OFFER_STATUSES = ["Kladde", "Sendt", "Accepteret", "Afvist"] as const;

export const listOffersSchema = z.object({
  status: z.enum(OFFER_STATUSES).optional().describe("Kun tilbud med denne status"),
  accountNumber: accountNumber.optional(),
  search,
  ...period,
});

export const offerIdSchema = z.object({ hnOfferID: id("Tilbuddets hnOfferID") });

const workLineFields = {
  description: z.string().trim().min(1).max(500).describe("Hvad arbejdet består af, fx 'Maling af vægge, 2 gange'"),
  hours: z.number().positive().max(10_000).describe("Antal timer"),
  hourlyRate: z.number().positive().max(10_000).optional().describe("Timepris ekskl. moms; udelades, hvis medarbejderens timepris skal bruges"),
  employee: optionalText(100).describe("Medarbejderens navn (se list_eregnskab_users), fx 'Lars Nielsen'"),
};

const itemLineFields = {
  itemNumber: optionalText(50).describe("Varenummer fra lageret (list_eregnskab_inventory); pris og enhed tages derfra"),
  description: optionalText(500).describe("Linjetekst; standard er varens navn"),
  quantity: z.number().positive().max(100_000).describe("Antal"),
  unit: optionalText(20).describe("Enhed, fx stk, m, spand"),
  unitPrice: z.number().min(0).max(10_000_000).optional().describe("Stykpris ekskl. moms; påkrævet uden varenummer"),
};

export const addWorkLineSchema = z.object({ hnOfferID: id("Tilbuddets hnOfferID"), ...workLineFields });
export const addItemLineSchema = z.object({ hnOfferID: id("Tilbuddets hnOfferID"), ...itemLineFields });

export const createOfferSchema = z.object({
  accountNumber,
  title: z.string().trim().min(1).max(200).describe("Overskrift, fx 'Maling af 3 opgange, blok C'"),
  description: optionalText(2000).describe("Beskrivelse af opgaven; vises som tekstlinje øverst i tilbuddet"),
  workAddress: optionalText(200).describe("Arbejdsadresse; standard er kundens adresse"),
  date: date("Tilbudsdato; standard er i dag"),
  validDays: z.number().int().min(1).max(365).optional().describe("Antal dage tilbuddet gælder; standard 30"),
  responsible: optionalText(100).describe("Ansvarlig medarbejder"),
  lines: z
    .array(z.discriminatedUnion("type", [z.object({ type: z.literal("work"), ...workLineFields }), z.object({ type: z.literal("item"), ...itemLineFields })]))
    .max(50)
    .optional()
    .describe("Linjer, der tilføjes med det samme: type 'work' (arbejdsløn) eller 'item' (materialer)"),
});

const APPOINTMENT_STATUSES = ["Planlagt", "Igangværende", "Afsluttet"] as const;

export const listAppointmentsSchema = z.object({
  status: z.enum(APPOINTMENT_STATUSES).optional().describe("Kun aftaler med denne status"),
  accountNumber: accountNumber.optional(),
  search,
});

export const appointmentIdSchema = z.object({ hnAppointmentID: id("Aftalens hnAppointmentID") });

export const createAppointmentSchema = z.object({
  accountNumber,
  title: z.string().trim().min(1).max(200).describe("Aftalens titel"),
  description: optionalText(2000).describe("Beskrivelse"),
  workAddress: optionalText(200).describe("Arbejdsadresse; standard er kundens adresse"),
  startDate: date("Startdato"),
  endDate: date("Slutdato"),
  responsible: optionalText(100).describe("Ansvarlig medarbejder"),
  hnOfferID: id("Tilbud, aftalen bygger på").optional(),
  budgetExclVat: z.number().min(0).max(100_000_000).optional().describe("Budget ekskl. moms"),
});

export const updateAppointmentSchema = z.object({
  hnAppointmentID: id("Aftalens hnAppointmentID"),
  title: optionalText(200).describe("Ny titel"),
  description: optionalText(2000).describe("Ny beskrivelse"),
  workAddress: optionalText(200).describe("Ny arbejdsadresse"),
  startDate: date("Ny startdato"),
  endDate: date("Ny slutdato"),
  responsible: optionalText(100).describe("Ny ansvarlig"),
  status: z.enum(["Planlagt", "Igangværende"]).optional().describe("Ny status; afslut med invoice_and_close_eregnskab_appointment"),
});

export const listInvoicesSchema = z.object({
  status: z.enum(["Betalt", "Ikke betalt", "Forfalden"]).optional().describe("Kun fakturaer med denne betalingsstatus"),
  accountNumber: accountNumber.optional(),
  ...period,
});

export const invoiceIdSchema = z.object({ hnInvoiceID: id("Fakturaens hnInvoiceID") });
export const periodSchema = z.object(period);

export const listWorkTimeSchema = z.object({
  hnAppointmentID: id("Kun registreringer på denne aftale").optional(),
  userID: id("Kun denne medarbejders registreringer (list_eregnskab_users)").optional(),
  ...period,
});

export const listWorkHoursSchema = z.object({ userID: id("Kun denne medarbejder").optional(), ...period });

// --- Formatering ---

// Lister afkortes, så svaret ikke fylder hele konteksten; demo-svar siger, at det er eksempeldata.
function answer(client: EregnskabClient, value: unknown): string {
  let result: Record<string, unknown>;
  if (Array.isArray(value)) {
    result = { count: value.length, items: value.slice(0, MAX_ITEMS) };
    if (value.length > MAX_ITEMS) result.note = `Viser de første ${MAX_ITEMS} af ${value.length}. Brug søgning eller filtre for at indsnævre.`;
  } else {
    result = value && typeof value === "object" ? (value as Record<string, unknown>) : { value };
  }
  return JSON.stringify(client.demo ? { demo: DEMO_NOTE, ...result } : result, null, 2);
}

// Kun de felter, der er sat.
const defined = (values: Record<string, unknown>): Params =>
  Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== null && v !== "")) as Params;

const get = (path: string) => (client: EregnskabClient, args: Record<string, unknown>) => client.get(path, defined(args)).then((v) => answer(client, v));

// --- Kald, der gør mere end ét GET ---

async function createOffer(client: EregnskabClient, { lines, ...offer }: z.output<typeof createOfferSchema>): Promise<string> {
  let created = await client.post<{ hnOfferID: number }>("/Offer/Standard", defined(offer));
  for (const { type, ...line } of lines ?? []) {
    created = await client.post(type === "work" ? "/Offer/Standard/Line/Work" : "/Offer/Standard/Line/Item", { hnOfferID: created.hnOfferID, ...defined(line) });
  }
  return answer(client, created);
}

const encode = (value: number | string) => encodeURIComponent(String(value));

export function invoicePdfUrl(hnInvoiceID: number): string {
  return `${SERVER_URL}/api/eregnskab/invoices/${hnInvoiceID}/pdf`;
}

async function invoicePdf(client: EregnskabClient, { hnInvoiceID }: z.output<typeof invoiceIdSchema>): Promise<string> {
  // Filen hentes for at se, at den findes; brugeren åbner den via linket (api/eregnskab.ts).
  const file = await client.getFile(`/Invoice/Sales/Sent/${encode(hnInvoiceID)}/PDF`);
  return answer(client, { hnInvoiceID, url: invoicePdfUrl(hnInvoiceID), contentType: file.contentType, sizeKb: Math.round(file.data.length / 1024), note: "Vis linket til brugeren, så PDF'en kan åbnes." });
}

// --- Definition ---

// e-Regnskab er en personlig connector: kræver at organisationen har slået den til, og at brugeren har forbundet (evt. i demo mode).
function defineEregnskabTool<S extends z.ZodObject>(tool: ToolSpec<S, EregnskabClient>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "eregnskab");
      if (blocked) throw new Error(blocked);
      return withEregnskabClient(ctx.userId, (client) => tool.run(client, args));
    },
  };
}

const read = { readOnlyHint: true } as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;

export const eregnskabTools: ConnectorTool[] = [
  // Kunder
  defineEregnskabTool({
    name: "list_eregnskab_customers",
    description: "Viser kunder i e-Regnskab med kontonummer, CVR, kontaktperson, adresse og saldo. Kan søge på navn, CVR, email og by.",
    schema: searchSchema,
    annotations: read,
    run: get("/Customer"),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_customer",
    description: "Henter én e-Regnskab-kunde med kontaktoplysninger, betalingsbetingelser, ubetalte fakturaer og aftaler",
    schema: getCustomerSchema,
    annotations: read,
    run: (client, { accountNumber }) => client.get(`/Customer/${encode(accountNumber)}`).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "create_eregnskab_customer",
    auditAction: "contact.create",
    description: "Opretter en kunde i e-Regnskab. Søg først med list_eregnskab_customers, så der ikke oprettes dubletter.",
    schema: createCustomerSchema,
    annotations: write,
    run: (client, args) => client.post("/Customer", defined(args)).then((v) => answer(client, v)),
  }),

  // Tilbud
  defineEregnskabTool({
    name: "list_eregnskab_offers",
    description: "Viser tilbud i e-Regnskab med status (Kladde, Sendt, Accepteret, Afvist), kunde, dato og beløb ekskl./inkl. moms. Kan filtrere på status, kunde, periode og tekst.",
    schema: listOffersSchema,
    annotations: read,
    run: get("/Offer/Standard"),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_offer",
    description: "Henter ét e-Regnskab-tilbud med alle linjer: arbejdslinjer (timer × timepris), materialelinjer (varer) og tekstlinjer, samt totaler",
    schema: offerIdSchema,
    annotations: read,
    run: (client, { hnOfferID }) => client.get(`/Offer/Standard/${encode(hnOfferID)}`).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "create_eregnskab_offer",
    auditAction: "quote.create",
    description:
      "Opretter et tilbud (kladde) i e-Regnskab til en eksisterende kunde, evt. med arbejds- og materialelinjer med det samme. Arbejdslinjer bruger medarbejderens timepris, hvis ingen timepris angives (maler 475, tømrer 525, VVS 550 kr./t). Materialelinjer med varenummer får pris fra lageret. Priser er ekskl. moms.",
    schema: createOfferSchema,
    annotations: write,
    run: createOffer,
  }),
  defineEregnskabTool({
    name: "add_eregnskab_offer_line_work",
    auditAction: "quote.update",
    description: "Tilføjer en arbejdslinje (timer × timepris) til et e-Regnskab-tilbud, der ikke er accepteret eller afvist",
    schema: addWorkLineSchema,
    annotations: write,
    run: (client, args) => client.post("/Offer/Standard/Line/Work", defined(args)).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "add_eregnskab_offer_line_item",
    auditAction: "quote.update",
    description: "Tilføjer en materialelinje til et e-Regnskab-tilbud: en vare fra lageret (pris og enhed derfra) eller fri tekst med pris",
    schema: addItemLineSchema,
    annotations: write,
    run: (client, args) => client.post("/Offer/Standard/Line/Item", defined(args)).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "accept_eregnskab_offer",
    auditAction: "quote.accept",
    description: "Markerer et e-Regnskab-tilbud som accepteret af kunden. Der oprettes en planlagt aftale (sag) med tilbuddets beløb som budget.",
    schema: offerIdSchema,
    annotations: write,
    run: (client, { hnOfferID }) => client.patch(`/Offer/Standard/${encode(hnOfferID)}/Accept`).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_offer_statistics",
    description: "Tilbudsstatistik fra e-Regnskab for i år: antal og værdi pr. status, hitrate (accepterede ud af afgjorte), gennemsnitlig tilbudsværdi og åben pipeline",
    schema: emptySchema,
    annotations: read,
    run: get("/Offer/Statistics/Overview"),
  }),

  // Aftaler
  defineEregnskabTool({
    name: "list_eregnskab_appointments",
    description: "Viser aftaler (sager) i e-Regnskab med status (Planlagt, Igangværende, Afsluttet), kunde, datoer, ansvarlig, budget, registrerede timer og forbrug i forhold til budget",
    schema: listAppointmentsSchema,
    annotations: read,
    run: get("/Appointment/Standard"),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_appointment",
    description: "Henter én e-Regnskab-aftale med tidsregistreringer, materialeforbrug, budget og forbrug til dato",
    schema: appointmentIdSchema,
    annotations: read,
    run: (client, { hnAppointmentID }) => client.get(`/Appointment/Standard/${encode(hnAppointmentID)}`).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "create_eregnskab_appointment",
    auditAction: "project.create",
    description: "Opretter en aftale (sag) i e-Regnskab til en eksisterende kunde, evt. koblet til et tilbud. Aftalen starter som Planlagt.",
    schema: createAppointmentSchema,
    annotations: write,
    run: (client, args) => client.post("/Appointment/Standard", defined(args)).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "update_eregnskab_appointment",
    auditAction: "project.update",
    description: "Ændrer en e-Regnskab-aftale: titel, beskrivelse, adresse, datoer, ansvarlig eller status (Planlagt/Igangværende). Afsluttede aftaler kan ikke ændres.",
    schema: updateAppointmentSchema,
    annotations: write,
    run: (client, { hnAppointmentID, ...changes }) => client.patch(`/Appointment/Standard/${encode(hnAppointmentID)}`, defined(changes)).then((v) => answer(client, v)),
  }),
  defineEregnskabTool({
    name: "invoice_and_close_eregnskab_appointment",
    auditAction: "invoice.create",
    description: "Fakturerer en e-Regnskab-aftale og afslutter den: ufakturerede timer og materialer (eller tilbuddets beløb ved fast pris) bliver til en faktura til kunden",
    schema: appointmentIdSchema,
    annotations: write,
    run: (client, { hnAppointmentID }) => client.patch(`/Appointment/Standard/${encode(hnAppointmentID)}/CreateInvoiceAndClose`).then((v) => answer(client, v)),
  }),

  // Fakturaer
  defineEregnskabTool({
    name: "list_eregnskab_invoices",
    description: "Viser sendte salgsfakturaer i e-Regnskab med beløb, forfaldsdato og betalingsstatus (Betalt, Ikke betalt, Forfalden med antal dage). Kan filtrere på status, kunde og periode.",
    schema: listInvoicesSchema,
    annotations: read,
    run: get("/Invoice/Sales/Sent"),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_invoice_pdf",
    description: "Giver et link til PDF'en for en sendt e-Regnskab-faktura, som brugeren kan åbne",
    schema: invoiceIdSchema,
    annotations: read,
    run: invoicePdf,
  }),

  // Finans
  defineEregnskabTool({
    name: "get_eregnskab_balance",
    description: "Saldobalance fra e-Regnskab for en periode (standard: år til dato): saldo pr. konto og totaler for omsætning, direkte omkostninger, dækningsbidrag, kapacitetsomkostninger og resultat",
    schema: periodSchema,
    annotations: read,
    run: get("/Finance/Balance"),
  }),
  defineEregnskabTool({
    name: "list_eregnskab_accounts",
    description: "Viser kontoplanen i e-Regnskab: kontonummer, navn, type (drift eller status) og momskode",
    schema: emptySchema,
    annotations: read,
    run: get("/Finance/Account"),
  }),

  // Tidsregistrering
  defineEregnskabTool({
    name: "list_eregnskab_work_time",
    description: "Viser tidsregistreringer på aftaler i e-Regnskab: dato, medarbejder, timer, timepris, beskrivelse og om de er faktureret. Kan filtrere på aftale, medarbejder og periode.",
    schema: listWorkTimeSchema,
    annotations: read,
    run: get("/Appointment/Standard/Line/Work"),
  }),
  defineEregnskabTool({
    name: "list_eregnskab_work_hours",
    description: "Timeopgørelse pr. medarbejder i e-Regnskab for en periode (standard: de seneste 14 dage): normtid, registrerede timer og dækningsgrad",
    schema: listWorkHoursSchema,
    annotations: read,
    run: get("/WorkTime/WorkHours"),
  }),

  // Lager
  defineEregnskabTool({
    name: "list_eregnskab_inventory",
    description: "Viser varer på lager i e-Regnskab med varenummer, navn, enhed, kostpris, salgspris, beholdning, placering og leverandør. Brug varenumre på tilbuddenes materialelinjer.",
    schema: searchSchema,
    annotations: read,
    run: get("/Inventory/Item"),
  }),

  // Stamdata
  defineEregnskabTool({
    name: "list_eregnskab_users",
    description: "Viser medarbejdere i e-Regnskab med fag, titel, timepris og ugentlig normtid",
    schema: emptySchema,
    annotations: read,
    run: get("/User"),
  }),
  defineEregnskabTool({
    name: "list_eregnskab_vendors",
    description: "Viser leverandører i e-Regnskab med CVR, kategori, kontaktoplysninger og betalingsfrist",
    schema: searchSchema,
    annotations: read,
    run: get("/Vendor/Standard"),
  }),
  defineEregnskabTool({
    name: "get_eregnskab_company_info",
    description: "Firmaoplysninger fra e-Regnskab: navn, CVR, adresse, kontaktoplysninger, bankkonto og standard betalingsfrist",
    schema: emptySchema,
    annotations: read,
    run: get("/CompanyInfo/Standard"),
  }),
];

// --- Bekræftelseskortet i chatten (api/chat-tools.ts): titel, rækker og evt. linjer ---

export const EREGNSKAB_CONFIRM_TOOLS = [
  "create_eregnskab_customer",
  "create_eregnskab_offer",
  "add_eregnskab_offer_line_work",
  "add_eregnskab_offer_line_item",
  "accept_eregnskab_offer",
  "create_eregnskab_appointment",
  "update_eregnskab_appointment",
  "invoice_and_close_eregnskab_appointment",
] as const;
export type EregnskabConfirmTool = (typeof EREGNSKAB_CONFIRM_TOOLS)[number];

export interface EregnskabConfirmDetails {
  title: string;
  confirmLabel: string;
  rows: [string, string][];
  body: string | null;
  demo: boolean;
}

const kr = (n: number) => `${new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)} kr.`;
const rows = (pairs: [string, unknown][]): [string, string][] => pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]);

// Navnet på kunden, tilbuddet eller aftalen, så kortet ikke kun viser numre; undefined, hvis opslaget fejler.
async function lookup<T>(client: EregnskabClient | null, path: string, pick: (value: T) => string | undefined): Promise<string | undefined> {
  if (!client) return undefined;
  try {
    return pick(await client.get<T>(path));
  } catch (err) {
    logWarning(`e-Regnskab: opslag til bekræftelseskortet fejlede (${path})`, err);
    return undefined;
  }
}

type LineInput = { description?: string; hours?: number; hourlyRate?: number; employee?: string; itemNumber?: string; quantity?: number; unit?: string; unitPrice?: number };

function lineText(line: LineInput & { type?: "work" | "item" }): string {
  if (line.type === "work" || line.hours !== undefined) {
    return `${line.hours} t × ${line.description}${line.employee ? ` (${line.employee})` : ""}${line.hourlyRate ? ` à ${kr(line.hourlyRate)}` : " (medarbejderens timepris)"}`;
  }
  const what = line.description ?? (line.itemNumber ? `vare ${line.itemNumber}` : "materialer");
  return `${line.quantity} ${line.unit ?? ""} ${what}${line.unitPrice !== undefined ? ` à ${kr(line.unitPrice)}` : " (lagerets pris)"}`.replace(/\s+/g, " ");
}

export async function eregnskabConfirmDetails(userId: string, name: EregnskabConfirmTool, input: unknown): Promise<EregnskabConfirmDetails | unknown> {
  const client = await getEregnskabClient(userId).catch(() => null);
  const demo = client?.demo ?? false;
  const customer = (acc: string) => lookup<{ name?: string }>(client, `/Customer/${encode(acc)}`, (c) => (c.name ? `${c.name} (konto ${acc})` : undefined)).then((n) => n ?? `Konto ${acc}`);
  const offer = (hnOfferID: number) => lookup<{ offerNumber?: string; title?: string; customerName?: string }>(client, `/Offer/Standard/${hnOfferID}`, (o) => [o.offerNumber, o.title, o.customerName].filter(Boolean).join(" · ") || undefined).then((n) => n ?? `Tilbud ${hnOfferID}`);
  const appointment = (hnAppointmentID: number) => lookup<{ appointmentNumber?: string; title?: string; customerName?: string; totalToDateExclVat?: number }>(client, `/Appointment/Standard/${hnAppointmentID}`, (a) => [a.appointmentNumber, a.title, a.customerName].filter(Boolean).join(" · ") || undefined).then((n) => n ?? `Aftale ${hnAppointmentID}`);
  const card = (title: string, confirmLabel: string, pairs: [string, unknown][], body: string | null = null): EregnskabConfirmDetails => ({ title, confirmLabel, rows: rows(pairs), body, demo });

  switch (name) {
    case "create_eregnskab_customer": {
      const p = createCustomerSchema.safeParse(input);
      if (!p.success) return input;
      const c = p.data;
      return card("Opret kunde i e-Regnskab?", "Opret kunde", [["Navn", c.name], ["CVR", c.cvr], ["EAN", c.ean], ["Kontaktperson", c.contactPerson], ["Email", c.email], ["Telefon", c.phone], ["Adresse", [c.address, [c.zipCode, c.city].filter(Boolean).join(" ")].filter(Boolean).join(", ")], ["Betalingsfrist", c.paymentTermsDays !== undefined ? `${c.paymentTermsDays} dage` : undefined]]);
    }
    case "create_eregnskab_offer": {
      const p = createOfferSchema.safeParse(input);
      if (!p.success) return input;
      const o = p.data;
      const lines = o.lines ?? [];
      const known = lines.every((l) => (l.type === "work" ? l.hourlyRate !== undefined : l.unitPrice !== undefined));
      const total = known ? lines.reduce((s, l) => s + (l.type === "work" ? l.hours * l.hourlyRate! : l.quantity * l.unitPrice!), 0) : undefined;
      return card(
        "Opret tilbud i e-Regnskab?",
        "Opret tilbud",
        [["Kunde", await customer(o.accountNumber)], ["Titel", o.title], ["Arbejdsadresse", o.workAddress], ["Dato", o.date ?? "I dag"], ["Gyldigt", `${o.validDays ?? 30} dage`], ["Ansvarlig", o.responsible], ["Beløb ekskl. moms", total !== undefined && lines.length ? kr(total) : lines.length ? "Beregnes ud fra timepriser og lagerpriser" : undefined]],
        [o.description, ...lines.map(lineText)].filter(Boolean).join("\n") || null,
      );
    }
    case "add_eregnskab_offer_line_work": {
      const p = addWorkLineSchema.safeParse(input);
      if (!p.success) return input;
      return card("Tilføj arbejdslinje til tilbuddet?", "Tilføj linje", [["Tilbud", await offer(p.data.hnOfferID)]], lineText(p.data));
    }
    case "add_eregnskab_offer_line_item": {
      const p = addItemLineSchema.safeParse(input);
      if (!p.success) return input;
      return card("Tilføj materialelinje til tilbuddet?", "Tilføj linje", [["Tilbud", await offer(p.data.hnOfferID)]], lineText(p.data));
    }
    case "accept_eregnskab_offer": {
      const p = offerIdSchema.safeParse(input);
      if (!p.success) return input;
      return card("Markér tilbuddet som accepteret?", "Markér som accepteret", [["Tilbud", await offer(p.data.hnOfferID)], ["Herefter", "Der oprettes en planlagt aftale med tilbuddets beløb som budget"]]);
    }
    case "create_eregnskab_appointment": {
      const p = createAppointmentSchema.safeParse(input);
      if (!p.success) return input;
      const a = p.data;
      return card("Opret aftale i e-Regnskab?", "Opret aftale", [["Kunde", await customer(a.accountNumber)], ["Titel", a.title], ["Arbejdsadresse", a.workAddress], ["Periode", [a.startDate, a.endDate].filter(Boolean).join(" – ")], ["Ansvarlig", a.responsible], ["Tilbud", a.hnOfferID ? await offer(a.hnOfferID) : undefined], ["Budget ekskl. moms", a.budgetExclVat !== undefined ? kr(a.budgetExclVat) : undefined]], a.description ?? null);
    }
    case "update_eregnskab_appointment": {
      const p = updateAppointmentSchema.safeParse(input);
      if (!p.success) return input;
      const { hnAppointmentID, ...c } = p.data;
      return card("Ændr aftalen i e-Regnskab?", "Gem ændringer", [["Aftale", await appointment(hnAppointmentID)], ["Ny titel", c.title], ["Ny status", c.status], ["Ny adresse", c.workAddress], ["Ny startdato", c.startDate], ["Ny slutdato", c.endDate], ["Ny ansvarlig", c.responsible]], c.description ?? null);
    }
    case "invoice_and_close_eregnskab_appointment": {
      const p = appointmentIdSchema.safeParse(input);
      if (!p.success) return input;
      const total = await lookup<{ totalToDateExclVat?: number; budgetExclVat?: number }>(client, `/Appointment/Standard/${p.data.hnAppointmentID}`, (a) => (a.totalToDateExclVat ? kr(a.totalToDateExclVat) : a.budgetExclVat ? `${kr(a.budgetExclVat)} (fast pris)` : undefined));
      return card("Fakturér og afslut aftalen?", "Fakturér og afslut", [["Aftale", await appointment(p.data.hnAppointmentID)], ["Faktureres ekskl. moms", total], ["Herefter", "Fakturaen oprettes til kunden, og aftalen afsluttes"]]);
    }
  }
}
