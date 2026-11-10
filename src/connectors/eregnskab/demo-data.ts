import PDFDocument from "pdfkit";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { EregnskabApiError, type EregnskabClient, type Params } from "./types.js";

// Demo mode for e-Regnskab: en fiktiv malervirksomhed med kunder, tilbud, aftaler (sager), fakturaer, tidsregistrering,
// lager og kontoplan. Alle navne, adresser og CVR-numre er opdigtede. Datoer regnes fra i dag, så demoen altid ser aktuel ud.
// Klienten besvarer de samme stier som publicapi.e-regnskab.dk, og det, der oprettes, gemmes i hukommelsen pr. bruger (scope),
// indtil serveren genstarter. Der sendes aldrig noget til e-Regnskab.

export const DEMO_COMPANY_NAME = "Demo Malerservice ApS";
const VAT_RATE = 0.25;
const DAY_MS = 86_400_000;

// --- Typer (de felter tools viser; samme navne som e-Regnskabs API, fx hnOfferID) ---

export interface DemoCustomer {
  accountNumber: string;
  name: string;
  cvr: string | null;
  ean: string | null;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  address: string;
  zipCode: string;
  city: string;
  paymentTermsDays: number;
  balance: number;
}

export type LineType = "Work" | "Item" | "Text";

export interface DemoOfferLine {
  lineID: number;
  lineType: LineType;
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotal: number;
  employee?: string;
  itemNumber?: string;
}

export type OfferStatus = "Kladde" | "Sendt" | "Accepteret" | "Afvist";

export interface DemoOffer {
  hnOfferID: number;
  offerNumber: string;
  accountNumber: string;
  customerName: string;
  title: string;
  description: string | null;
  workAddress: string | null;
  date: string;
  validUntil: string;
  status: OfferStatus;
  responsible: string;
  lines: DemoOfferLine[];
  totalExclVat: number;
  vatAmount: number;
  totalInclVat: number;
  acceptedDate: string | null;
  hnAppointmentID: number | null;
}

export interface DemoWorkLine {
  lineID: number;
  hnAppointmentID: number;
  date: string;
  userID: number;
  employee: string;
  hours: number;
  hourlyRate: number;
  description: string;
  invoiced: boolean;
}

export interface DemoItemLine {
  lineID: number;
  itemNumber: string;
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
}

export type AppointmentStatus = "Planlagt" | "Igangværende" | "Afsluttet";

export interface DemoAppointment {
  hnAppointmentID: number;
  appointmentNumber: string;
  accountNumber: string;
  customerName: string;
  title: string;
  description: string | null;
  workAddress: string;
  status: AppointmentStatus;
  startDate: string;
  endDate: string;
  responsible: string;
  hnOfferID: number | null;
  budgetExclVat: number;
  workLines: DemoWorkLine[];
  itemLines: DemoItemLine[];
  hnInvoiceID: number | null;
}

export type InvoiceStatus = "Betalt" | "Ikke betalt" | "Forfalden";

export interface DemoInvoice {
  hnInvoiceID: number;
  invoiceNumber: string;
  accountNumber: string;
  customerName: string;
  text: string;
  date: string;
  dueDate: string;
  totalExclVat: number;
  vatAmount: number;
  totalInclVat: number;
  paidDate: string | null;
  hnAppointmentID: number | null;
  lines: { description: string; quantity: number; unit: string; unitPrice: number; lineTotal: number }[];
}

export interface DemoUser {
  userID: number;
  name: string;
  title: string;
  trade: string;
  email: string;
  hourlyRate: number;
  weeklyHours: number;
}

export interface DemoItem {
  itemNumber: string;
  name: string;
  unit: string;
  costPrice: number;
  salesPrice: number;
  stock: number;
  location: string;
  vendor: string;
}

// --- Hjælpere ---

const round2 = (n: number) => Math.round(n * 100) / 100;
const isoDay = (date: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(date);
// Datoen offset dage fra i dag (YYYY-MM-DD).
const day = (offset: number, now: Date) => isoDay(new Date(now.getTime() + offset * DAY_MS));
const withVat = (net: number) => ({ totalExclVat: round2(net), vatAmount: round2(net * VAT_RATE), totalInclVat: round2(net * (1 + VAT_RATE)) });

// --- Stamdata ---

const COMPANY = {
  companyName: DEMO_COMPANY_NAME,
  cvr: "41275836",
  address: "Industrivej 14",
  zipCode: "4000",
  city: "Roskilde",
  phone: "46 32 18 00",
  email: "kontakt@demo-malerservice.dk",
  website: "www.demo-malerservice.dk",
  bank: "Reg. 4321 · Konto 0012345678",
  owner: "Jens Mikkelsen",
  defaultPaymentTermsDays: 14,
  vatPeriod: "Kvartal",
};

const USERS: DemoUser[] = [
  { userID: 1, name: "Jens Mikkelsen", title: "Indehaver, malermester", trade: "Maler", email: "jens@demo-malerservice.dk", hourlyRate: 495, weeklyHours: 37 },
  { userID: 2, name: "Lars Nielsen", title: "Malersvend", trade: "Maler", email: "lars@demo-malerservice.dk", hourlyRate: 475, weeklyHours: 37 },
  { userID: 3, name: "Peter Hansen", title: "Tømrer", trade: "Tømrer", email: "peter@demo-malerservice.dk", hourlyRate: 525, weeklyHours: 37 },
  { userID: 4, name: "Mette Sørensen", title: "VVS-montør", trade: "VVS", email: "mette@demo-malerservice.dk", hourlyRate: 550, weeklyHours: 37 },
  { userID: 5, name: "Ahmad Rahimi", title: "Malerlærling, 3. år", trade: "Maler", email: "ahmad@demo-malerservice.dk", hourlyRate: 325, weeklyHours: 37 },
];
const user = (name: string) => USERS.find((u) => u.name === name)!;

const VENDORS = [
  { vendorNumber: "20001", name: "Farvecentret Roskilde ApS", cvr: "35184927", category: "Maling og tilbehør", email: "ordre@farvecentret-roskilde.dk", phone: "46 35 77 10", paymentTermsDays: 30 },
  { vendorNumber: "20002", name: "Byggemarked Sjælland A/S", cvr: "26473819", category: "Træ, gips og byggematerialer", email: "proff@byggemarked-sjaelland.dk", phone: "46 30 50 00", paymentTermsDays: 30 },
  { vendorNumber: "20003", name: "VVS Engros Danmark A/S", cvr: "19738264", category: "VVS-artikler", email: "salg@vvs-engros.dk", phone: "70 22 41 41", paymentTermsDays: 30 },
  { vendorNumber: "20004", name: "Gulvgrossisten ApS", cvr: "40918273", category: "Gulvlak og slibemidler", email: "info@gulvgrossisten.dk", phone: "43 64 20 20", paymentTermsDays: 14 },
  { vendorNumber: "20005", name: "Værktøjsudlejning Midtsjælland", cvr: "33852917", category: "Leje af lift og stillads", email: "booking@vu-midtsjaelland.dk", phone: "57 61 18 18", paymentTermsDays: 8 },
];

const ITEMS: DemoItem[] = [
  { itemNumber: "MAL-VAEG10", name: "Vægmaling glans 10, hvid, 10 L", unit: "spand", costPrice: 689, salesPrice: 985, stock: 14, location: "Lager A1", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "MAL-LOFT05", name: "Loftmaling glans 5, hvid, 10 L", unit: "spand", costPrice: 612, salesPrice: 875, stock: 9, location: "Lager A1", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "MAL-TRAE40", name: "Træ- og metalmaling glans 40, 2,7 L", unit: "dåse", costPrice: 289, salesPrice: 429, stock: 11, location: "Lager A2", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "SPA-FAELLES", name: "Fællesspartel, 10 L", unit: "spand", costPrice: 249, salesPrice: 369, stock: 7, location: "Lager A2", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "AFD-TAPE50", name: "Afdækningstape 50 mm", unit: "rulle", costPrice: 28, salesPrice: 45, stock: 60, location: "Lager A3", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "AFD-PAP25", name: "Afdækningspap 1 × 25 m", unit: "rulle", costPrice: 145, salesPrice: 219, stock: 18, location: "Lager A3", vendor: "Farvecentret Roskilde ApS" },
  { itemNumber: "TRAE-4595", name: "Konstruktionstræ 45 × 95 mm C24", unit: "m", costPrice: 24, salesPrice: 38, stock: 240, location: "Lager B1", vendor: "Byggemarked Sjælland A/S" },
  { itemNumber: "GIPS-13", name: "Gipsplade 13 mm, 900 × 2400", unit: "stk", costPrice: 79, salesPrice: 119, stock: 85, location: "Lager B2", vendor: "Byggemarked Sjælland A/S" },
  { itemNumber: "VVS-ARM01", name: "Håndvaskarmatur, krom, etgrebs", unit: "stk", costPrice: 1295, salesPrice: 1895, stock: 4, location: "Lager C1", vendor: "VVS Engros Danmark A/S" },
  { itemNumber: "VVS-PEX16", name: "PEX-rør 16 mm i kappe", unit: "m", costPrice: 12, salesPrice: 22, stock: 300, location: "Lager C2", vendor: "VVS Engros Danmark A/S" },
  { itemNumber: "VVS-AFL110", name: "Gulvafløb Ø110 med rist", unit: "stk", costPrice: 489, salesPrice: 749, stock: 6, location: "Lager C1", vendor: "VVS Engros Danmark A/S" },
  { itemNumber: "VVS-RADV", name: "Termostatisk radiatorventil", unit: "stk", costPrice: 215, salesPrice: 335, stock: 22, location: "Lager C1", vendor: "VVS Engros Danmark A/S" },
  { itemNumber: "GUL-LAK5", name: "Gulvlak, 2-komponent, mat, 4,95 L", unit: "spand", costPrice: 1180, salesPrice: 1690, stock: 5, location: "Lager D1", vendor: "Gulvgrossisten ApS" },
  { itemNumber: "GUL-SLIB80", name: "Slibepapir korn 80, til gulvmaskine", unit: "stk", costPrice: 18, salesPrice: 32, stock: 150, location: "Lager D1", vendor: "Gulvgrossisten ApS" },
];
const item = (itemNumber: string) => ITEMS.find((i) => i.itemNumber === itemNumber)!;

const ACCOUNTS = [
  { accountNumber: 1000, name: "Salg af arbejde", type: "Drift", vatCode: "S25" },
  { accountNumber: 1010, name: "Salg af materialer", type: "Drift", vatCode: "S25" },
  { accountNumber: 1100, name: "Salg til offentlige kunder (EAN)", type: "Drift", vatCode: "S25" },
  { accountNumber: 2000, name: "Varekøb og materialer", type: "Drift", vatCode: "K25" },
  { accountNumber: 2100, name: "Underentreprenører", type: "Drift", vatCode: "K25" },
  { accountNumber: 2200, name: "Lønninger, produktion", type: "Drift", vatCode: null },
  { accountNumber: 2210, name: "Pension og ATP", type: "Drift", vatCode: null },
  { accountNumber: 3000, name: "Husleje og lokaler", type: "Drift", vatCode: "K25" },
  { accountNumber: 3100, name: "Biler og kørsel", type: "Drift", vatCode: "K25" },
  { accountNumber: 3200, name: "Værktøj og småanskaffelser", type: "Drift", vatCode: "K25" },
  { accountNumber: 3300, name: "Forsikringer", type: "Drift", vatCode: null },
  { accountNumber: 3400, name: "Administration og IT", type: "Drift", vatCode: "K25" },
  { accountNumber: 4000, name: "Renteudgifter", type: "Drift", vatCode: null },
  { accountNumber: 5600, name: "Debitorer", type: "Status", vatCode: null },
  { accountNumber: 5700, name: "Varelager", type: "Status", vatCode: null },
  { accountNumber: 5800, name: "Bank", type: "Status", vatCode: null },
  { accountNumber: 6000, name: "Kreditorer", type: "Status", vatCode: null },
  { accountNumber: 6100, name: "Skyldig moms", type: "Status", vatCode: null },
  { accountNumber: 6200, name: "Skyldig A-skat og AM-bidrag", type: "Status", vatCode: null },
  { accountNumber: 6900, name: "Egenkapital", type: "Status", vatCode: null },
];

// År-til-dato. Indtægter, gæld og egenkapital er negative (kredit), som i bogholderiet.
const BALANCES: Record<number, number> = {
  1000: -1_842_350, 1010: -612_480, 1100: -384_900, 2000: 498_210, 2100: 86_400, 2200: 1_215_600, 2210: 142_380,
  3000: 144_000, 3100: 118_750, 3200: 46_920, 3300: 38_400, 3400: 52_610, 4000: 9_870,
  5600: 287_465, 5700: 64_320, 5800: 412_780, 6000: -96_240, 6100: -118_530, 6200: -84_210, 6900: -379_495,
};

// --- Kunder, tilbud, aftaler og fakturaer ---

const SEED_CUSTOMERS: DemoCustomer[] = [
  { accountNumber: "10001", name: "Boligforeningen Søndergård", cvr: "29384756", ean: null, contactPerson: "Birgitte Holm, driftschef", email: "drift@bf-sondergaard.dk", phone: "46 35 12 80", address: "Søndergårdsvej 2", zipCode: "4000", city: "Roskilde", paymentTermsDays: 30, balance: 0 },
  { accountNumber: "10002", name: "Henrik & Søn Ejendomme ApS", cvr: "31457829", ean: null, contactPerson: "Henrik Bach", email: "henrik@hogs-ejendomme.dk", phone: "40 51 22 93", address: "Algade 41", zipCode: "4000", city: "Roskilde", paymentTermsDays: 14, balance: 0 },
  { accountNumber: "10003", name: "Kommune Teknik Roskilde", cvr: "19445321", ean: "5798000417253", contactPerson: "Thomas Vinther, bygningskonstruktør", email: "teknik.bygninger@kommune-teknik-roskilde.dk", phone: "46 31 30 00", address: "Køgevej 80", zipCode: "4000", city: "Roskilde", paymentTermsDays: 30, balance: 0 },
  { accountNumber: "10004", name: "Café Havnen v/ Louise Krogh", cvr: "38812045", ean: null, contactPerson: "Louise Krogh", email: "louise@cafehavnen-roskilde.dk", phone: "28 74 19 05", address: "Havnevej 8", zipCode: "4000", city: "Roskilde", paymentTermsDays: 8, balance: 0 },
  { accountNumber: "10005", name: "Mikkel og Sara Lund", cvr: null, ean: null, contactPerson: "Sara Lund", email: "sara.lund@mail.dk", phone: "22 90 31 47", address: "Bakkedraget 17", zipCode: "4040", city: "Jyllinge", paymentTermsDays: 8, balance: 0 },
  { accountNumber: "10006", name: "Andelsboligforeningen Bryggen", cvr: "27654310", ean: null, contactPerson: "Kasper Riis, formand", email: "bestyrelsen@abf-bryggen.dk", phone: "31 18 66 02", address: "Brygge Allé 5", zipCode: "2300", city: "København S", paymentTermsDays: 14, balance: 0 },
];

type LineSeed = [LineType, string, number, number?, string?];

interface Store {
  customers: DemoCustomer[];
  offers: DemoOffer[];
  appointments: DemoAppointment[];
  invoices: DemoInvoice[];
  items: DemoItem[];
  nextId: number;
}

function workLine(id: number, description: string, hours: number, employee: string): DemoOfferLine {
  const rate = user(employee).hourlyRate;
  return { lineID: id, lineType: "Work", description, quantity: hours, unit: "timer", unitPrice: rate, lineTotal: round2(hours * rate), employee };
}

function itemLine(id: number, itemNumber: string, quantity: number, description?: string, unitPrice?: number): DemoOfferLine {
  const i = ITEMS.find((x) => x.itemNumber === itemNumber);
  const price = unitPrice ?? i?.salesPrice ?? 0;
  return { lineID: id, lineType: "Item", description: description ?? i?.name ?? itemNumber, quantity, unit: i?.unit ?? "stk", unitPrice: price, lineTotal: round2(quantity * price), itemNumber };
}

const textLine = (id: number, description: string): DemoOfferLine => ({ lineID: id, lineType: "Text", description, quantity: 0, unit: "", unitPrice: 0, lineTotal: 0 });

function recalc(offer: DemoOffer): DemoOffer {
  Object.assign(offer, withVat(offer.lines.reduce((sum, l) => sum + l.lineTotal, 0)));
  return offer;
}

function seedStore(now: Date): Store {
  let lineId = 1;
  const customers = structuredClone(SEED_CUSTOMERS);
  const customerName = (acc: string) => customers.find((c) => c.accountNumber === acc)!.name;
  const offer = (hnOfferID: number, accountNumber: string, title: string, status: OfferStatus, dateOffset: number, responsible: string, lines: LineSeed[], extra: Partial<DemoOffer> = {}): DemoOffer => {
    const c = customers.find((x) => x.accountNumber === accountNumber)!;
    return recalc({
      hnOfferID,
      offerNumber: `T-2026-${String(hnOfferID - 4900).padStart(3, "0")}`,
      accountNumber,
      customerName: c.name,
      title,
      description: null,
      workAddress: `${c.address}, ${c.zipCode} ${c.city}`,
      date: day(dateOffset, now),
      validUntil: day(dateOffset + 30, now),
      status,
      responsible,
      lines: lines.map(([type, text, qty, , ref]) =>
        type === "Text" ? textLine(lineId++, text) : type === "Work" ? workLine(lineId++, text, qty, ref!) : itemLine(lineId++, ref!, qty, text || undefined),
      ),
      totalExclVat: 0,
      vatAmount: 0,
      totalInclVat: 0,
      acceptedDate: status === "Accepteret" ? day(dateOffset + 5, now) : null,
      hnAppointmentID: null,
      ...extra,
    });
  };

  const offers: DemoOffer[] = [
    offer(5001, "10001", "Maling af 3 opgange, blok C", "Sendt", -6, "Jens Mikkelsen", [
      ["Text", "Opgang 1-3, blok C: vægge og lofter i trappeopgange. Inkl. afdækning, spartling og 2 gange maling.", 0],
      ["Work", "Afdækning, spartling og slibning", 32, 0, "Lars Nielsen"],
      ["Work", "Maling af vægge og lofter, 2 gange", 64, 0, "Lars Nielsen"],
      ["Work", "Malerlærling, assistance", 32, 0, "Ahmad Rahimi"],
      ["Item", "", 8, 0, "MAL-VAEG10"],
      ["Item", "", 4, 0, "MAL-LOFT05"],
      ["Item", "", 3, 0, "SPA-FAELLES"],
      ["Item", "", 20, 0, "AFD-TAPE50"],
      ["Item", "", 6, 0, "AFD-PAP25"],
    ]),
    offer(5002, "10005", "Nyt badeværelse, 1. sal", "Accepteret", -18, "Mette Sørensen", [
      ["Text", "Totalrenovering af badeværelse ca. 6 m². Eksisterende fliser og inventar er fjernet af kunden.", 0],
      ["Work", "VVS: nye vand- og afløbsinstallationer", 38, 0, "Mette Sørensen"],
      ["Work", "Tømrer: forsatsvæg og loft i gips", 16, 0, "Peter Hansen"],
      ["Item", "", 1, 0, "VVS-ARM01"],
      ["Item", "", 1, 0, "VVS-AFL110"],
      ["Item", "", 25, 0, "VVS-PEX16"],
      ["Item", "", 12, 0, "GIPS-13"],
    ]),
    offer(5003, "10002", "Udskiftning af vinduer og indfatninger, Algade 41", "Kladde", -1, "Peter Hansen", [
      ["Text", "Udskiftning af 6 vinduer i forhus, 1. sal. Vinduer leveres af bygherre.", 0],
      ["Work", "Demontering af gamle vinduer og montering af nye", 30, 0, "Peter Hansen"],
      ["Work", "Nye indfatninger og fuger", 14, 0, "Peter Hansen"],
      ["Item", "", 60, 0, "TRAE-4595"],
      ["Work", "Maling af indfatninger", 8, 0, "Lars Nielsen"],
      ["Item", "", 2, 0, "MAL-TRAE40"],
    ]),
    offer(5004, "10006", "Gulvslibning og lakering, 4 lejligheder", "Sendt", -12, "Jens Mikkelsen", [
      ["Text", "Slibning og 3 gange lak af plankegulve i 4 lejligheder, i alt ca. 310 m². Møbler flyttes af beboerne.", 0],
      ["Work", "Gulvslibning, 3 slibninger", 48, 0, "Lars Nielsen"],
      ["Work", "Lakering, 3 gange", 24, 0, "Ahmad Rahimi"],
      ["Item", "", 6, 0, "GUL-LAK5"],
      ["Item", "", 40, 0, "GUL-SLIB80"],
    ]),
    offer(5005, "10004", "Indvendig maling af café og køkken", "Afvist", -40, "Jens Mikkelsen", [
      ["Work", "Maling af café, vægge og lofter", 36, 0, "Lars Nielsen"],
      ["Item", "", 5, 0, "MAL-VAEG10"],
      ["Item", "", 2, 0, "MAL-LOFT05"],
    ]),
    offer(5006, "10003", "Vedligehold af omklædningsrum, Roskilde Hallerne", "Accepteret", -35, "Lars Nielsen", [
      ["Text", "4 omklædningsrum og 2 gangarealer. Arbejdet udføres uden for hallens åbningstid.", 0],
      ["Work", "Afrensning, spartling og maling af vægge", 72, 0, "Lars Nielsen"],
      ["Work", "Malerlærling, assistance", 40, 0, "Ahmad Rahimi"],
      ["Work", "Udskiftning af radiatorventiler", 6, 0, "Mette Sørensen"],
      ["Item", "", 9, 0, "MAL-VAEG10"],
      ["Item", "", 6, 0, "VVS-RADV"],
    ]),
  ];

  const work = (hnAppointmentID: number, dayOffset: number, employee: string, hours: number, description: string, invoiced = false): DemoWorkLine => {
    const u = user(employee);
    return { lineID: lineId++, hnAppointmentID, date: day(dayOffset, now), userID: u.userID, employee, hours, hourlyRate: u.hourlyRate, description, invoiced };
  };
  const stock = (itemNumber: string, quantity: number): DemoItemLine => {
    const i = item(itemNumber);
    return { lineID: lineId++, itemNumber, description: i.name, quantity, unit: i.unit, unitPrice: i.salesPrice };
  };
  const appointment = (a: Omit<DemoAppointment, "appointmentNumber" | "customerName" | "workAddress"> & { workAddress?: string }): DemoAppointment => {
    const c = customers.find((x) => x.accountNumber === a.accountNumber)!;
    return { ...a, appointmentNumber: `S-${a.hnAppointmentID - 6000}`, customerName: c.name, workAddress: a.workAddress ?? `${c.address}, ${c.zipCode} ${c.city}` };
  };

  const appointments: DemoAppointment[] = [
    appointment({
      hnAppointmentID: 7001, accountNumber: "10003", title: "Vedligehold af omklædningsrum, Roskilde Hallerne", description: "Aftaleseddel efter tilbud T-2026-106",
      workAddress: "Roskilde Hallerne, Møllehusvej 15, 4000 Roskilde", status: "Igangværende", startDate: day(-14, now), endDate: day(7, now), responsible: "Lars Nielsen",
      hnOfferID: 5006, budgetExclVat: offers[5]!.totalExclVat, hnInvoiceID: null,
      workLines: [
        ...[-14, -13, -12, -11, -10, -7, -6, -5, -4, -3].map((d) => work(7001, d, "Lars Nielsen", 7.5, "Omklædningsrum, maling")),
        ...[-13, -12, -11, -6, -5].map((d) => work(7001, d, "Ahmad Rahimi", 7.5, "Afrensning og afdækning")),
        work(7001, -10, "Mette Sørensen", 6, "Radiatorventiler, omklædning 1-4"),
      ],
      itemLines: [stock("MAL-VAEG10", 6), stock("VVS-RADV", 6), stock("AFD-TAPE50", 12)],
    }),
    appointment({
      hnAppointmentID: 7002, accountNumber: "10005", title: "Nyt badeværelse, 1. sal", description: "Aftaleseddel efter tilbud T-2026-102",
      status: "Planlagt", startDate: day(5, now), endDate: day(19, now), responsible: "Mette Sørensen", hnOfferID: 5002, budgetExclVat: offers[1]!.totalExclVat, hnInvoiceID: null, workLines: [], itemLines: [],
    }),
    appointment({
      hnAppointmentID: 7003, accountNumber: "10002", title: "Reparation af tagrender og sternbrædder, Algade 41", description: "Regningsarbejde efter aftale med Henrik Bach",
      status: "Igangværende", startDate: day(-3, now), endDate: day(2, now), responsible: "Peter Hansen", hnOfferID: null, budgetExclVat: 28_000, hnInvoiceID: null,
      workLines: [work(7003, -3, "Peter Hansen", 7.5, "Nedtagning af gamle sternbrædder"), work(7003, -2, "Peter Hansen", 7.5, "Nye sternbrædder og tagrender"), work(7003, -1, "Lars Nielsen", 4, "Grunding og maling af stern")],
      itemLines: [stock("TRAE-4595", 36), stock("MAL-TRAE40", 2)],
    }),
    appointment({
      hnAppointmentID: 7004, accountNumber: "10001", title: "Maling af kælderrum, blok A", description: null,
      status: "Afsluttet", startDate: day(-45, now), endDate: day(-38, now), responsible: "Lars Nielsen", hnOfferID: null, budgetExclVat: 41_000, hnInvoiceID: 9003,
      workLines: [-45, -44, -43, -42, -41].map((d) => work(7004, d, "Lars Nielsen", 7.5, "Kælderrum, maling", true)),
      itemLines: [stock("MAL-VAEG10", 4), stock("SPA-FAELLES", 2)],
    }),
    appointment({
      hnAppointmentID: 7005, accountNumber: "10006", title: "Udskiftning af radiatorventiler, opgang 3", description: null,
      status: "Afsluttet", startDate: day(-70, now), endDate: day(-66, now), responsible: "Mette Sørensen", hnOfferID: null, budgetExclVat: 24_000, hnInvoiceID: 9001,
      workLines: [-70, -69, -68].map((d) => work(7005, d, "Mette Sørensen", 7.5, "Radiatorventiler", true)),
      itemLines: [stock("VVS-RADV", 18)],
    }),
    appointment({
      hnAppointmentID: 7006, accountNumber: "10004", title: "Vandskade: udbedring og maling af loft", description: "Akut opgave",
      status: "Afsluttet", startDate: day(-25, now), endDate: day(-22, now), responsible: "Jens Mikkelsen", hnOfferID: null, budgetExclVat: 15_000, hnInvoiceID: 9004,
      workLines: [work(7006, -25, "Peter Hansen", 6, "Nedtagning af skadet gips, ny gips", true), work(7006, -23, "Jens Mikkelsen", 7, "Spartling og maling af loft", true)],
      itemLines: [stock("GIPS-13", 6), stock("MAL-LOFT05", 1)],
    }),
  ];
  offers[1]!.hnAppointmentID = 7002;
  offers[5]!.hnAppointmentID = 7001;

  const invoice = (hnInvoiceID: number, number: string, accountNumber: string, text: string, dateOffset: number, termsDays: number, net: number, paidOffset: number | null, hnAppointmentID: number | null): DemoInvoice => ({
    hnInvoiceID,
    invoiceNumber: number,
    accountNumber,
    customerName: customerName(accountNumber),
    text,
    date: day(dateOffset, now),
    dueDate: day(dateOffset + termsDays, now),
    ...withVat(net),
    paidDate: paidOffset === null ? null : day(paidOffset, now),
    hnAppointmentID,
    lines: [{ description: text, quantity: 1, unit: "stk", unitPrice: net, lineTotal: net }],
  });
  const invoices: DemoInvoice[] = [
    invoice(9001, "2026-041", "10006", "Udskiftning af radiatorventiler, opgang 3", -64, 14, 17_718.75, -52, 7005),
    invoice(9002, "2026-044", "10002", "Maling af trappeopgang og forhus, Algade 41", -40, 14, 46_250, null, null),
    invoice(9003, "2026-047", "10001", "Maling af kælderrum, blok A", -36, 30, 20_830.5, -8, 7004),
    invoice(9004, "2026-049", "10004", "Vandskade: udbedring og maling af loft", -20, 8, 7_751, null, 7006),
    invoice(9005, "2026-052", "10003", "Acontofaktura 1: vedligehold af omklædningsrum", -3, 30, 45_000, null, 7001),
  ];
  // Kundernes saldo: deres ubetalte fakturaer inkl. moms.
  for (const c of customers) c.balance = round2(invoices.filter((i) => i.accountNumber === c.accountNumber && !i.paidDate).reduce((s, i) => s + i.totalInclVat, 0));

  return { customers, offers, appointments, invoices, items: structuredClone(ITEMS), nextId: lineId + 100 };
}

// --- Visninger, der regnes ved hvert kald (status afhænger af dagen) ---

export function invoiceStatus(invoice: DemoInvoice, today: string): InvoiceStatus {
  if (invoice.paidDate) return "Betalt";
  return invoice.dueDate < today ? "Forfalden" : "Ikke betalt";
}

function invoiceView(invoice: DemoInvoice, today: string) {
  const status = invoiceStatus(invoice, today);
  const overdueDays = status === "Forfalden" ? Math.round((Date.parse(today) - Date.parse(invoice.dueDate)) / DAY_MS) : 0;
  const { lines: _lines, ...rest } = invoice;
  return { ...rest, status, remainingAmount: invoice.paidDate ? 0 : invoice.totalInclVat, overdueDays };
}

function appointmentView(a: DemoAppointment) {
  const hours = a.workLines.reduce((s, l) => s + l.hours, 0);
  const work = a.workLines.reduce((s, l) => s + l.hours * l.hourlyRate, 0);
  const materials = a.itemLines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
  return { ...a, registeredHours: round2(hours), workAmount: round2(work), materialAmount: round2(materials), totalToDateExclVat: round2(work + materials), budgetUsedPct: a.budgetExclVat ? Math.round(((work + materials) / a.budgetExclVat) * 100) : null };
}

// --- Router: samme stier som e-Regnskabs API ---

const stores = new Map<string, Store>();

function storeFor(scope: string, now: Date): Store {
  let store = stores.get(scope);
  if (!store) {
    store = seedStore(now);
    stores.set(scope, store);
  }
  return store;
}

// Kun til tests: starter forfra med eksempeldataen.
export function resetDemoData(): void {
  stores.clear();
}

const notFound = (what: string) => new EregnskabApiError(404, `${what} findes ikke`);
const badRequest = (message: string) => new EregnskabApiError(400, message);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const matches = (haystack: (string | null | undefined)[], needle: unknown) => !text(needle) || haystack.some((h) => h?.toLowerCase().includes(text(needle).toLowerCase()));
const inPeriod = (date: string, params: Params) => (!params.fromDate || date >= String(params.fromDate)) && (!params.toDate || date <= String(params.toDate));

function findOffer(store: Store, id: string) {
  const offer = store.offers.find((o) => o.hnOfferID === Number(id));
  if (!offer) throw notFound(`Tilbud ${id}`);
  return offer;
}

function findAppointment(store: Store, id: string) {
  const appointment = store.appointments.find((a) => a.hnAppointmentID === Number(id));
  if (!appointment) throw notFound(`Aftale ${id}`);
  return appointment;
}

function findCustomer(store: Store, accountNumber: unknown) {
  const customer = store.customers.find((c) => c.accountNumber === String(accountNumber ?? ""));
  if (!customer) throw notFound(`Kunde ${String(accountNumber ?? "")}`);
  return customer;
}

function editableOffer(store: Store, id: unknown) {
  const offer = findOffer(store, String(id ?? ""));
  if (offer.status === "Accepteret" || offer.status === "Afvist") throw badRequest(`Tilbud ${offer.offerNumber} er ${offer.status.toLowerCase()} og kan ikke ændres`);
  return offer;
}

function offerStatistics(store: Store, today: string) {
  const year = today.slice(0, 4);
  const offers = store.offers.filter((o) => o.date.startsWith(year));
  const by = (status: OfferStatus) => offers.filter((o) => o.status === status);
  const sum = (list: DemoOffer[]) => round2(list.reduce((s, o) => s + o.totalExclVat, 0));
  const decided = by("Accepteret").length + by("Afvist").length;
  return {
    period: { from: `${year}-01-01`, to: today },
    count: offers.length,
    totalValueExclVat: sum(offers),
    byStatus: (["Kladde", "Sendt", "Accepteret", "Afvist"] as const).map((status) => ({ status, count: by(status).length, valueExclVat: sum(by(status)) })),
    hitRatePct: decided ? Math.round((by("Accepteret").length / decided) * 100) : null,
    averageOfferValueExclVat: offers.length ? round2(sum(offers) / offers.length) : 0,
    openPipelineExclVat: sum([...by("Kladde"), ...by("Sendt")]),
  };
}

function workHours(store: Store, params: Params, now: Date) {
  const from = String(params.fromDate ?? day(-13, now));
  const to = String(params.toDate ?? day(0, now));
  const weekdays = Array.from({ length: Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1 }, (_, i) => new Date(Date.parse(from) + i * DAY_MS)).filter((d) => d.getUTCDay() % 6 !== 0).length;
  const lines = store.appointments.flatMap((a) => a.workLines).filter((l) => inPeriod(l.date, { fromDate: from, toDate: to }));
  return {
    period: { from, to },
    employees: USERS.filter((u) => !params.userID || u.userID === Number(params.userID)).map((u) => {
      const mine = lines.filter((l) => l.userID === u.userID);
      const registered = round2(mine.reduce((s, l) => s + l.hours, 0));
      const norm = round2((weekdays * u.weeklyHours) / 5);
      return { userID: u.userID, name: u.name, trade: u.trade, normHours: norm, registeredHours: registered, billableHours: registered, coveragePct: norm ? Math.round((registered / norm) * 100) : null };
    }),
  };
}

function balance(params: Params, today: string) {
  const amount = (n: number) => BALANCES[n] ?? 0;
  const sum = (from: number, to: number) => round2(ACCOUNTS.filter((a) => a.accountNumber >= from && a.accountNumber <= to).reduce((s, a) => s + amount(a.accountNumber), 0));
  const revenue = -sum(1000, 1999);
  const direct = sum(2000, 2999);
  const capacity = sum(3000, 3999);
  return {
    period: { from: String(params.fromDate ?? `${today.slice(0, 4)}-01-01`), to: String(params.toDate ?? today) },
    note: "Indtægter, gæld og egenkapital vises med negativt fortegn (kredit).",
    accounts: ACCOUNTS.map((a) => ({ accountNumber: a.accountNumber, name: a.name, type: a.type, balance: amount(a.accountNumber) })),
    totals: { revenue: round2(revenue), directCosts: direct, grossProfit: round2(revenue - direct), capacityCosts: capacity, financialCosts: sum(4000, 4999), result: round2(revenue - direct - capacity - sum(4000, 4999)) },
  };
}

function addLine(store: Store, body: Record<string, unknown>, type: "Work" | "Item"): DemoOffer {
  const offer = editableOffer(store, body.hnOfferID);
  const id = store.nextId++;
  if (type === "Work") {
    const employee = text(body.employee) ? USERS.find((u) => u.name.toLowerCase() === text(body.employee).toLowerCase()) : undefined;
    const hours = num(body.hours);
    if (!hours) throw badRequest("hours skal være et positivt tal");
    const rate = num(body.hourlyRate) ?? employee?.hourlyRate;
    if (!rate) throw badRequest("Angiv hourlyRate eller en medarbejder med timepris");
    offer.lines.push({ lineID: id, lineType: "Work", description: text(body.description) || "Arbejdsløn", quantity: hours, unit: "timer", unitPrice: rate, lineTotal: round2(hours * rate), employee: employee?.name });
  } else {
    const stocked = text(body.itemNumber) ? store.items.find((i) => i.itemNumber === text(body.itemNumber)) : undefined;
    if (text(body.itemNumber) && !stocked) throw notFound(`Vare ${text(body.itemNumber)}`);
    const quantity = num(body.quantity);
    if (!quantity) throw badRequest("quantity skal være et positivt tal");
    const price = num(body.unitPrice) ?? stocked?.salesPrice;
    if (price === undefined) throw badRequest("Angiv unitPrice eller et varenummer fra lageret");
    offer.lines.push({ lineID: id, lineType: "Item", description: text(body.description) || stocked?.name || "Materialer", quantity, unit: text(body.unit) || stocked?.unit || "stk", unitPrice: price, lineTotal: round2(quantity * price), itemNumber: stocked?.itemNumber });
  }
  return recalc(offer);
}

function route(store: Store, method: string, path: string, params: Params, body: Record<string, unknown>, now: Date): unknown {
  const today = day(0, now);
  const p = path.replace(/\/+$/, "");
  let m: RegExpMatchArray | null;

  if (method === "GET" && p === "/Customer") return store.customers.filter((c) => matches([c.name, c.cvr, c.email, c.contactPerson, c.city], params.search));
  if (method === "GET" && (m = p.match(/^\/Customer\/([^/]+)$/))) {
    const c = findCustomer(store, decodeURIComponent(m[1]!));
    return { ...c, openInvoices: store.invoices.filter((i) => i.accountNumber === c.accountNumber && !i.paidDate).map((i) => invoiceView(i, today)), appointments: store.appointments.filter((a) => a.accountNumber === c.accountNumber).map((a) => ({ hnAppointmentID: a.hnAppointmentID, title: a.title, status: a.status })) };
  }
  if (method === "POST" && p === "/Customer") {
    if (!text(body.name)) throw badRequest("name er påkrævet");
    if (text(body.cvr) && store.customers.some((c) => c.cvr === text(body.cvr))) throw badRequest(`Der findes allerede en kunde med CVR ${text(body.cvr)}`);
    const accountNumber = String(Math.max(...store.customers.map((c) => Number(c.accountNumber))) + 1);
    const customer: DemoCustomer = {
      accountNumber, name: text(body.name), cvr: text(body.cvr) || null, ean: text(body.ean) || null, contactPerson: text(body.contactPerson) || null, email: text(body.email) || null,
      phone: text(body.phone) || null, address: text(body.address), zipCode: text(body.zipCode), city: text(body.city), paymentTermsDays: num(body.paymentTermsDays) ?? COMPANY.defaultPaymentTermsDays, balance: 0,
    };
    store.customers.push(customer);
    return customer;
  }

  if (method === "GET" && p === "/Offer/Standard") {
    return store.offers
      .filter((o) => (!params.status || o.status === params.status) && (!params.accountNumber || o.accountNumber === String(params.accountNumber)) && matches([o.title, o.customerName, o.offerNumber], params.search) && inPeriod(o.date, params))
      .map(({ lines: _lines, ...o }) => o);
  }
  if (method === "GET" && p === "/Offer/Statistics/Overview") return offerStatistics(store, today);
  if (method === "GET" && (m = p.match(/^\/Offer\/Standard\/(\d+)$/))) return findOffer(store, m[1]!);
  if (method === "POST" && p === "/Offer/Standard") {
    const c = findCustomer(store, body.accountNumber);
    if (!text(body.title)) throw badRequest("title er påkrævet");
    const hnOfferID = Math.max(...store.offers.map((o) => o.hnOfferID)) + 1;
    const date = text(body.date) || today;
    const offer: DemoOffer = {
      hnOfferID, offerNumber: `T-2026-${String(hnOfferID - 4900).padStart(3, "0")}`, accountNumber: c.accountNumber, customerName: c.name, title: text(body.title), description: text(body.description) || null,
      workAddress: text(body.workAddress) || `${c.address}, ${c.zipCode} ${c.city}`, date, validUntil: isoDay(new Date(Date.parse(date) + (num(body.validDays) ?? 30) * DAY_MS)), status: "Kladde",
      responsible: text(body.responsible) || COMPANY.owner, lines: [], totalExclVat: 0, vatAmount: 0, totalInclVat: 0, acceptedDate: null, hnAppointmentID: null,
    };
    if (text(body.description)) offer.lines.push(textLine(store.nextId++, text(body.description)));
    store.offers.push(offer);
    return offer;
  }
  if (method === "POST" && p === "/Offer/Standard/Line/Work") return addLine(store, body, "Work");
  if (method === "POST" && p === "/Offer/Standard/Line/Item") return addLine(store, body, "Item");
  if (method === "PATCH" && (m = p.match(/^\/Offer\/Standard\/(\d+)\/Accept$/))) {
    const offer = editableOffer(store, m[1]);
    if (!offer.lines.some((l) => l.lineTotal > 0)) throw badRequest("Tilbuddet har ingen linjer med pris");
    // Et accepteret tilbud bliver til en planlagt aftale (sag) med tilbuddets beløb som budget.
    const hnAppointmentID = Math.max(...store.appointments.map((a) => a.hnAppointmentID)) + 1;
    const appointment: DemoAppointment = {
      hnAppointmentID, appointmentNumber: `S-${hnAppointmentID - 6000}`, accountNumber: offer.accountNumber, customerName: offer.customerName, title: offer.title,
      description: `Aftaleseddel efter tilbud ${offer.offerNumber}`, workAddress: offer.workAddress ?? "", status: "Planlagt", startDate: day(7, now), endDate: day(21, now),
      responsible: offer.responsible, hnOfferID: offer.hnOfferID, budgetExclVat: offer.totalExclVat, workLines: [], itemLines: [], hnInvoiceID: null,
    };
    store.appointments.push(appointment);
    Object.assign(offer, { status: "Accepteret", acceptedDate: today, hnAppointmentID });
    return { offer, appointment: appointmentView(appointment) };
  }

  if (method === "GET" && p === "/Appointment/Standard") {
    return store.appointments
      .filter((a) => (!params.status || a.status === params.status) && (!params.accountNumber || a.accountNumber === String(params.accountNumber)) && matches([a.title, a.customerName, a.appointmentNumber, a.workAddress], params.search))
      .map((a) => {
        const { workLines: _w, itemLines: _i, ...view } = appointmentView(a);
        return view;
      });
  }
  if (method === "GET" && p === "/Appointment/Standard/Line/Work") {
    return store.appointments
      .flatMap((a) => a.workLines.map((l) => ({ ...l, appointmentTitle: a.title, customerName: a.customerName })))
      .filter((l) => (!params.hnAppointmentID || l.hnAppointmentID === Number(params.hnAppointmentID)) && (!params.userID || l.userID === Number(params.userID)) && inPeriod(l.date, params))
      .sort((a, b) => b.date.localeCompare(a.date));
  }
  if (method === "GET" && (m = p.match(/^\/Appointment\/Standard\/(\d+)$/))) return appointmentView(findAppointment(store, m[1]!));
  if (method === "POST" && p === "/Appointment/Standard") {
    const c = findCustomer(store, body.accountNumber);
    if (!text(body.title)) throw badRequest("title er påkrævet");
    const hnAppointmentID = Math.max(...store.appointments.map((a) => a.hnAppointmentID)) + 1;
    const appointment: DemoAppointment = {
      hnAppointmentID, appointmentNumber: `S-${hnAppointmentID - 6000}`, accountNumber: c.accountNumber, customerName: c.name, title: text(body.title), description: text(body.description) || null,
      workAddress: text(body.workAddress) || `${c.address}, ${c.zipCode} ${c.city}`, status: "Planlagt", startDate: text(body.startDate) || today, endDate: text(body.endDate) || text(body.startDate) || today,
      responsible: text(body.responsible) || COMPANY.owner, hnOfferID: num(body.hnOfferID) ?? null, budgetExclVat: num(body.budgetExclVat) ?? 0, workLines: [], itemLines: [], hnInvoiceID: null,
    };
    store.appointments.push(appointment);
    return appointmentView(appointment);
  }
  if (method === "PATCH" && (m = p.match(/^\/Appointment\/Standard\/(\d+)\/CreateInvoiceAndClose$/))) {
    const a = findAppointment(store, m[1]!);
    if (a.status === "Afsluttet") throw badRequest(`Aftale ${a.appointmentNumber} er allerede afsluttet`);
    const c = findCustomer(store, a.accountNumber);
    const open = a.workLines.filter((l) => !l.invoiced);
    const lines = [
      ...open.length ? [{ description: `Arbejdsløn, ${round2(open.reduce((s, l) => s + l.hours, 0))} timer`, quantity: 1, unit: "stk", unitPrice: round2(open.reduce((s, l) => s + l.hours * l.hourlyRate, 0)), lineTotal: round2(open.reduce((s, l) => s + l.hours * l.hourlyRate, 0)) }] : [],
      ...a.itemLines.map((l) => ({ description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice, lineTotal: round2(l.quantity * l.unitPrice) })),
    ];
    // Uden registreringer faktureres tilbuddets beløb (fast pris).
    if (!lines.length && a.budgetExclVat) lines.push({ description: a.title, quantity: 1, unit: "stk", unitPrice: a.budgetExclVat, lineTotal: a.budgetExclVat });
    if (!lines.length) throw badRequest("Aftalen har hverken registreringer eller budget at fakturere");
    const net = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
    const hnInvoiceID = Math.max(...store.invoices.map((i) => i.hnInvoiceID)) + 1;
    const lastNumber = Math.max(...store.invoices.map((i) => Number(i.invoiceNumber.split("-")[1])));
    const invoice: DemoInvoice = {
      hnInvoiceID, invoiceNumber: `${today.slice(0, 4)}-${String(lastNumber + 1).padStart(3, "0")}`, accountNumber: c.accountNumber, customerName: c.name, text: a.title, date: today,
      dueDate: day(c.paymentTermsDays, now), ...withVat(net), paidDate: null, hnAppointmentID: a.hnAppointmentID, lines,
    };
    store.invoices.push(invoice);
    for (const l of open) l.invoiced = true;
    Object.assign(a, { status: "Afsluttet", hnInvoiceID, endDate: a.endDate > today ? today : a.endDate });
    c.balance = round2(c.balance + invoice.totalInclVat);
    return { appointment: appointmentView(a), invoice: invoiceView(invoice, today) };
  }
  if (method === "PATCH" && (m = p.match(/^\/Appointment\/Standard\/(\d+)$/))) {
    const a = findAppointment(store, m[1]!);
    if (a.status === "Afsluttet") throw badRequest(`Aftale ${a.appointmentNumber} er afsluttet og kan ikke ændres`);
    for (const key of ["title", "description", "workAddress", "startDate", "endDate", "responsible"] as const) if (text(body[key])) a[key] = text(body[key]);
    if (body.status !== undefined) {
      if (body.status !== "Planlagt" && body.status !== "Igangværende") throw badRequest("status kan være Planlagt eller Igangværende; brug CreateInvoiceAndClose for at afslutte");
      a.status = body.status;
    }
    return appointmentView(a);
  }

  if (method === "GET" && p === "/Invoice/Sales/Sent") {
    return store.invoices
      .map((i) => invoiceView(i, today))
      .filter((i) => (!params.status || i.status === params.status) && (!params.accountNumber || i.accountNumber === String(params.accountNumber)) && inPeriod(i.date, params))
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  if (method === "GET" && p === "/Finance/Balance") return balance(params, today);
  if (method === "GET" && p === "/Finance/Account") return ACCOUNTS;
  if (method === "GET" && p === "/WorkTime/WorkHours") return workHours(store, params, now);
  if (method === "GET" && p === "/Inventory/Item") return store.items.filter((i) => matches([i.itemNumber, i.name, i.vendor], params.search));
  if (method === "GET" && p === "/User") return USERS;
  if (method === "GET" && p === "/Vendor/Standard") return VENDORS.filter((v) => matches([v.name, v.cvr, v.category], params.search));
  if (method === "GET" && p === "/CompanyInfo/Standard") return COMPANY;

  throw new EregnskabApiError(404, `Demo mode understøtter ikke ${method} ${path}`);
}

// --- Faktura-PDF i demo mode ---

const pdfAmount = (n: number) => new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

function invoicePdf(invoice: DemoInvoice, customer: DemoCustomer | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50, info: { Title: `Faktura ${invoice.invoiceNumber}`, Author: COMPANY.companyName } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(20).text(COMPANY.companyName).fontSize(9).fillColor("#555")
      .text(`${COMPANY.address}, ${COMPANY.zipCode} ${COMPANY.city} · CVR ${COMPANY.cvr} · ${COMPANY.phone}`).moveDown(2);
    doc.fillColor("#000").fontSize(10).text(customer?.name ?? invoice.customerName);
    if (customer) doc.text(customer.address).text(`${customer.zipCode} ${customer.city}`);
    if (customer?.ean) doc.text(`EAN ${customer.ean}`);
    doc.moveDown(2).fontSize(16).text(`Faktura ${invoice.invoiceNumber}`).fontSize(10)
      .text(`Fakturadato: ${invoice.date}    Forfaldsdato: ${invoice.dueDate}`).moveDown();
    doc.text(invoice.text).moveDown();
    for (const line of invoice.lines) {
      const y = doc.y;
      doc.text(`${line.quantity} ${line.unit} ${line.description}`, 50, y, { width: 380 });
      doc.text(`${pdfAmount(line.lineTotal)} kr.`, 430, y, { width: 115, align: "right" });
      doc.moveDown(0.5);
    }
    doc.moveDown();
    for (const [label, value] of [["Subtotal ekskl. moms", invoice.totalExclVat], ["Moms 25 %", invoice.vatAmount], ["I alt inkl. moms", invoice.totalInclVat]] as const) {
      const y = doc.y;
      doc.text(label, 300, y, { width: 130 });
      doc.text(`${pdfAmount(value)} kr.`, 430, y, { width: 115, align: "right" });
    }
    doc.moveDown(3).fontSize(9).fillColor("#555").text(`Betaling til ${COMPANY.bank}. Angiv fakturanummer ${invoice.invoiceNumber}.`, 50).moveDown()
      .text("DEMO — eksempeldata, ikke en rigtig faktura.", { align: "center" });
    doc.end();
  });
}

// --- Klienten ---

export function createDemoClient(scope: string, now: () => Date = () => new Date()): EregnskabClient {
  const call = async (method: string, path: string, params: Params = {}, body: unknown = {}) =>
    structuredClone(route(storeFor(scope, now()), method, path, params, (body ?? {}) as Record<string, unknown>, now()));
  return {
    demo: true,
    get: async <T>(path: string, params?: Params) => (await call("GET", path, params)) as T,
    post: async <T>(path: string, body: unknown) => (await call("POST", path, {}, body)) as T,
    patch: async <T>(path: string, body?: unknown) => (await call("PATCH", path, {}, body)) as T,
    getFile: async (path) => {
      const m = path.match(/^\/Invoice\/Sales\/Sent\/(\d+)\/PDF$/);
      if (!m) throw new EregnskabApiError(404, `Demo mode understøtter ikke filen ${path}`);
      const store = storeFor(scope, now());
      const invoice = store.invoices.find((i) => i.hnInvoiceID === Number(m[1]));
      if (!invoice) throw notFound(`Faktura ${m[1]}`);
      return { contentType: "application/pdf", data: await invoicePdf(invoice, store.customers.find((c) => c.accountNumber === invoice.accountNumber)) };
    },
  };
}
