import { addDays, danishDate, round2, weekdays } from "../../lib/listing.js";
import type {
  OrdrestyringApi,
  OrdrestyringCalendarEvent,
  OrdrestyringCase,
  OrdrestyringCaseDocument,
  OrdrestyringCreateCaseInput,
  OrdrestyringCreateDebtorInput,
  OrdrestyringDebtor,
  OrdrestyringDepartment,
  OrdrestyringHours,
  OrdrestyringInvoice,
  OrdrestyringInvoiceLine,
  OrdrestyringMaterial,
  OrdrestyringUser,
} from "./types.js";

// Demo mode for Ordrestyring.dk: en fiktiv tømrer- og snedkervirksomhed nord for København med sager, kunder,
// tidsregistrering, materialer, fakturaer, medarbejdere og kalender. Alle navne, adresser, telefonnumre og CVR-numre er
// opdigtede (emails er @example.dk). Datoer regnes fra i dag, så demoen altid ser aktuel ud: igangværende sager har timer
// til og med i dag, og fakturaer forfalder i forhold til dags dato. Timer og materialer bliver til slutfakturaernes linjer,
// så tallene hænger sammen. Der sendes aldrig noget til Ordrestyring: skrivende kald (opret sag, debitor, dokument og
// statusskift) huskes i processen oven på eksempeldataene, så de kan ses i de næste kald, indtil serveren genstartes.

export const DEMO_COMPANY_NAME = "Demo Tømrer & Snedker ApS";
const VAT_RATE = 0.25;

// --- Stamdata ---

const DEPARTMENTS: OrdrestyringDepartment[] = [
  { id: 1, name: "Tømrer" },
  { id: 2, name: "Snedker" },
];

const USERS: (OrdrestyringUser & { hourlyRate: number })[] = [
  { id: 1, name: "Mikkel Holm", email: "mikkel@demo-toemrer.example.dk", phone: "+45 20 41 18 90", departmentId: 1, role: "Mester", hourlyRate: 625 },
  { id: 2, name: "Rasmus Lund", email: "rasmus@demo-toemrer.example.dk", phone: "+45 28 33 61 07", departmentId: 1, role: "Svend", hourlyRate: 545 },
  { id: 3, name: "Jonas Berg", email: "jonas@demo-toemrer.example.dk", phone: "+45 31 72 05 44", departmentId: 2, role: "Svend", hourlyRate: 545 },
  { id: 4, name: "Emil Kjær", email: "emil@demo-toemrer.example.dk", phone: "+45 42 19 86 23", departmentId: 1, role: "Lærling", hourlyRate: 345 },
  { id: 5, name: "Camilla Dahl", email: "kontor@demo-toemrer.example.dk", phone: "+45 39 64 20 10", departmentId: null, role: "Kontor", hourlyRate: 0 },
];

const DEBTORS: OrdrestyringDebtor[] = [
  { id: 101, debtorNumber: "1001", name: "Anne og Peter Lindberg", address: "Strandvejen 112", zipCode: "2900", city: "Hellerup", phone: "+45 22 14 87 30", email: "anne.lindberg@example.dk", cvr: null, contactPerson: "Anne Lindberg" },
  { id: 102, debtorNumber: "1002", name: "Søren Bech", address: "Jægersborg Allé 45", zipCode: "2920", city: "Charlottenlund", phone: "+45 40 56 12 98", email: "soeren.bech@example.dk", cvr: null, contactPerson: null },
  { id: 103, debtorNumber: "1003", name: "Ejerforeningen Gentoftegade 18", address: "Gentoftegade 18", zipCode: "2820", city: "Gentofte", phone: "+45 33 21 40 55", email: "bestyrelsen@ef-gentoftegade.example.dk", cvr: "39481726", contactPerson: "Birgitte Kragh (formand)" },
  { id: 104, debtorNumber: "1004", name: "Marie Thygesen", address: "Gammel Kongevej 150, 3. tv.", zipCode: "1850", city: "Frederiksberg C", phone: "+45 26 90 33 71", email: "marie.thygesen@example.dk", cvr: null, contactPerson: null },
  { id: 105, debtorNumber: "1005", name: "A/B Kastelsvej 22", address: "Kastelsvej 22", zipCode: "2100", city: "København Ø", phone: "+45 35 26 18 40", email: "administration@ab-kastelsvej.example.dk", cvr: "28174953", contactPerson: "Thomas Vinther (administrator)" },
  { id: 106, debtorNumber: "1006", name: "Henrik Møller", address: "Ordrupvej 77", zipCode: "2920", city: "Charlottenlund", phone: "+45 51 82 47 16", email: "henrik.moeller@example.dk", cvr: null, contactPerson: null },
  { id: 107, debtorNumber: "1007", name: "Villa Bernstorff ApS", address: "Bernstorffsvej 140", zipCode: "2900", city: "Hellerup", phone: "+45 70 21 66 08", email: "post@villabernstorff.example.dk", cvr: "41593827", contactPerson: "Louise Brandt" },
];

// --- Sager: start/slut er dage fra i dag ---

interface CaseSeed {
  id: number;
  seq: number;
  title: string;
  description: string;
  status: "Tilbud" | "Planlagt" | "Igangværende" | "Afsluttet";
  debtorId: number;
  start: number | null;
  end: number | null;
  budget: number;
  departmentId: number;
  users: number[];
  work: string[];
  materials: [description: string, quantity: number, unit: string, unitPrice: number, itemNumber: string | null][];
}

const CASES: CaseSeed[] = [
  {
    id: 1, seq: 1, title: "Badeværelsesrenovering", description: "Nedrivning af gammelt bad, nyt vådrumsgulv, vægge i vådrumsgips og indbygget spejlskab.", status: "Afsluttet",
    debtorId: 101, start: -112, end: -84, budget: 185_000, departmentId: 1, users: [2, 4],
    work: ["Nedrivning og bortskaffelse", "Opsætning af vådrumsgips", "Undergulv og fald til afløb", "Montering af spejlskab og lister"],
    materials: [["Vådrumsgips 13 mm, 900×2400", 18, "stk", 165, "GIPS-VR13"], ["Konstruktionstræ C24 45×95", 60, "m", 34, "KT-4595"], ["Gulvkrydsfiner 18 mm", 6, "stk", 389, "KRYDS-18"], ["Skruer og beslag", 1, "pk", 640, null]],
  },
  {
    id: 2, seq: 2, title: "Tagudskiftning, nyt tegltag", description: "Udskiftning af eternittag til vingetegl inkl. nyt undertag, lægter og inddækninger.", status: "Afsluttet",
    debtorId: 106, start: -88, end: -52, budget: 342_000, departmentId: 1, users: [1, 2, 4],
    work: ["Afdækning og nedtagning af gammelt tag", "Montering af undertag", "Lægtning", "Oplægning af tegl", "Inddækninger og rygning"],
    materials: [["Vingetegl, rød blank", 1_850, "stk", 14.5, "TEGL-VR"], ["Undertag, diffusionsåbent 1,5×50 m", 6, "rulle", 3_450, "UT-150"], ["Trykimprægneret lægte 38×73", 640, "m", 18, "LAEG-3873"], ["Zinkinddækning, skorsten", 1, "sæt", 4_200, null]],
  },
  {
    id: 3, seq: 3, title: "Tilbygning 32 m²", description: "Tilbygning i træ med fladt tag, nye vinduer og forbindelse til eksisterende stue.", status: "Igangværende",
    debtorId: 102, start: -40, end: 35, budget: 685_000, departmentId: 1, users: [1, 2, 4],
    work: ["Bundrem og vægkonstruktion", "Spær og tagkonstruktion", "Isolering af vægge", "Tagpap og inddækning", "Montering af vinduer"],
    materials: [["Konstruktionstræ C24 45×195", 420, "m", 68, "KT-45195"], ["Trykimprægneret træ 45×95", 180, "m", 32, "TRYK-4595"], ["Rockwool A-Batts 195 mm", 96, "m²", 98, "ISO-195"], ["Tagpap, overlag 1×8 m", 6, "rulle", 1_195, "TP-OVER"], ["Gipsplade 13 mm, 900×2400", 42, "stk", 89, "GIPS-13"]],
  },
  {
    id: 4, seq: 4, title: "Køkkenombygning", description: "Snedkerkøkken i eg med fast bordplade, nye låger og flytning af væg.", status: "Igangværende",
    debtorId: 104, start: -18, end: 10, budget: 148_000, departmentId: 2, users: [3],
    work: ["Nedtagning af gammelt køkken", "Ny skillevæg", "Montering af korpusser", "Tilpasning af bordplade i eg"],
    materials: [["Bordplade massiv eg 40 mm", 2, "stk", 6_800, "BP-EG40"], ["Gipsplade 13 mm, 900×2400", 10, "stk", 89, "GIPS-13"], ["Stålskinner og regler", 1, "sæt", 1_150, null]],
  },
  {
    id: 5, seq: 5, title: "Facaderenovering, træbeklædning", description: "Udskiftning af rådden facadebeklædning til lærk på gavl og gårdfacade.", status: "Igangværende",
    debtorId: 103, start: -25, end: 14, budget: 412_000, departmentId: 1, users: [2, 4],
    work: ["Nedtagning af gammel beklædning", "Udskiftning af vindspærre", "Opsætning af klinkbeklædning i lærk", "Inddækning ved vinduer"],
    materials: [["Lærk klinkbeklædning 22×120", 860, "m", 59, "LAERK-22120"], ["Vindspærre, plade 9 mm", 40, "stk", 215, "VS-9"], ["Trykimprægneret afstandsliste 25×50", 520, "m", 11, "TRYK-2550"], ["Rustfri facadeskruer", 4, "pk", 489, null]],
  },
  {
    id: 6, seq: 6, title: "Altanprojekt, 6 altaner", description: "Montering af 6 hængealtaner med kompositdæk og glasværn mod gården.", status: "Planlagt",
    debtorId: 105, start: 12, end: 50, budget: 520_000, departmentId: 1, users: [1, 2],
    work: [], materials: [],
  },
  {
    id: 7, seq: 7, title: "Trappeprojekt, ny egetræstrappe", description: "Ny åben trappe i eg mellem stue og 1. sal inkl. gelænder.", status: "Igangværende",
    debtorId: 107, start: -8, end: 6, budget: 96_000, departmentId: 2, users: [3],
    work: ["Opmåling og tilpasning af vanger", "Montering af trin", "Gelænder og håndliste"],
    materials: [["Trappetrin massiv eg", 14, "stk", 1_450, "TRIN-EG"], ["Vange i eg, limtræ", 2, "stk", 4_900, "VANGE-EG"], ["Håndliste eg, rund 50 mm", 4, "m", 395, null]],
  },
  {
    id: 8, seq: 8, title: "Vinduesudskiftning, 14 vinduer", description: "Udskiftning af 14 vinduer i opgang og lejligheder til træ/alu med 3-lags glas.", status: "Afsluttet",
    debtorId: 105, start: -70, end: -50, budget: 238_000, departmentId: 1, users: [2, 3],
    work: ["Udtagning af gamle vinduer", "Montering af nye vinduer", "Fuger og indvendige lysninger"],
    materials: [["Vindue træ/alu 1-fag, 3-lags", 14, "stk", 8_950, "VIN-TA1"], ["Fugeskum og fugebånd", 14, "sæt", 145, null], ["Indvendige lysningsplader", 28, "stk", 119, "LYS-12"]],
  },
  {
    id: 9, seq: 9, title: "Terrassedæk i hårdttræ", description: "Nyt terrassedæk på ca. 40 m² i bangkirai på trykimprægneret underkonstruktion. Afventer kundens svar på tilbud.", status: "Tilbud",
    debtorId: 102, start: null, end: null, budget: 64_000, departmentId: 1, users: [2],
    work: [], materials: [],
  },
];

// A conto-fakturaer pr. sag: [dage fra start, beløb ekskl. moms, betalt efter dage (null = ikke betalt), udkast].
const ACONTO: Record<number, [offset: number, amount: number, paidAfter: number | null, draft?: boolean][]> = {
  1: [[10, 60_000, 6]],
  2: [[12, 120_000, 9]],
  3: [[14, 150_000, 12], [22, 120_000, null], [35, 100_000, null]],
  4: [[16, 40_000, null, true]],
  5: [[14, 100_000, 5]],
  8: [[8, 80_000, 4]],
};

// Slutfakturaer for afsluttede sager: [dage efter slut, betalt efter dage (null = ikke betalt)].
const FINAL: Record<number, [offset: number, paidAfter: number | null]> = {
  1: [3, 11],
  2: [4, null],
  8: [2, null],
};

const PAYMENT_DAYS = 14;

// --- Datasættet for én dag ---

export interface DemoDataset {
  cases: OrdrestyringCase[];
  debtors: OrdrestyringDebtor[];
  hours: OrdrestyringHours[];
  materials: OrdrestyringMaterial[];
  invoices: OrdrestyringInvoice[];
  users: OrdrestyringUser[];
  departments: OrdrestyringDepartment[];
  calendarEvents: OrdrestyringCalendarEvent[];
}

function buildDataset(today: string): DemoDataset {
  const year = today.slice(0, 4);
  const day = (offset: number) => addDays(today, offset);
  const user = (id: number) => USERS.find((u) => u.id === id)!;
  const debtor = (id: number) => DEBTORS.find((d) => d.id === id)!;

  const cases: OrdrestyringCase[] = CASES.map((c) => {
    const d = debtor(c.debtorId);
    const created = c.start !== null ? day(c.start - 21) : day(-6);
    const lastActivity = c.status === "Igangværende" ? today : c.end !== null && c.end < 0 ? day(c.end + 4) : created;
    return {
      id: c.id,
      caseNumber: `${year}-${String(c.seq).padStart(3, "0")}`,
      title: c.title,
      description: c.description,
      status: c.status,
      debtorId: c.debtorId,
      address: d.address,
      zipCode: d.zipCode,
      city: d.city,
      startDate: c.start !== null ? day(c.start) : null,
      endDate: c.end !== null ? day(c.end) : null,
      budget: c.budget,
      departmentId: c.departmentId,
      assignedUserIds: c.users,
      createdAt: `${created}T08:00:00Z`,
      updatedAt: `${lastActivity}T15:30:00Z`,
    };
  });

  // Timer: hver hverdag fra start til slut (eller i dag) for sagens folk; mesteren kommer forbi hver tredje dag,
  // og svendene har overtid hver 7. dag.
  const hours: OrdrestyringHours[] = [];
  const materials: OrdrestyringMaterial[] = [];
  for (const c of CASES) {
    if (c.start === null || c.start > 0 || c.work.length === 0) continue;
    const invoiced = c.status === "Afsluttet";
    const days = weekdays(day(c.start), day(Math.min(c.end ?? 0, 0)));
    days.forEach((date, i) => {
      const description = c.work[Math.min(Math.floor((i / days.length) * c.work.length), c.work.length - 1)]!;
      for (const userId of c.users) {
        const u = user(userId);
        if (u.role === "Mester" && i % 3 !== 0) continue;
        const base = { caseId: c.id, userId, date, description, hourlyRate: u.hourlyRate, invoiced };
        hours.push({ id: hours.length + 1, ...base, hours: u.role === "Mester" ? 2.5 : 7.5, hourType: "Normal" });
        if (u.role === "Svend" && i % 7 === 6) hours.push({ id: hours.length + 1, ...base, hours: 2, hourType: "Overtid", hourlyRate: Math.round(u.hourlyRate * 1.5) });
      }
    });
    // Materialerne leveres spredt over sagens forløb.
    c.materials.forEach(([description, quantity, unit, unitPrice, itemNumber], i) => {
      const date = days[Math.floor((i / c.materials.length) * days.length)] ?? day(c.start!);
      materials.push({ id: materials.length + 1, caseId: c.id, date, itemNumber, description, quantity, unit, unitPrice, invoiced });
    });
  }

  const invoices: OrdrestyringInvoice[] = [];
  const addInvoice = (c: CaseSeed, type: string, date: string, lines: OrdrestyringInvoiceLine[], paidAfter: number | null, draft = false) => {
    const amountExclVat = round2(lines.reduce((s, l) => s + l.total, 0));
    const vatAmount = round2(amountExclVat * VAT_RATE);
    const paidDate = paidAfter !== null ? addDays(date, paidAfter) : null;
    invoices.push({
      id: 5000 + invoices.length + 1,
      // Udkast får først nummer, når de sendes.
      invoiceNumber: draft ? "" : String(24_100 + invoices.filter((i) => i.status !== "Udkast").length + 1),
      caseId: c.id,
      debtorId: c.debtorId,
      type,
      date,
      dueDate: addDays(date, PAYMENT_DAYS),
      status: draft ? "Udkast" : paidDate && paidDate <= today ? "Betalt" : "Sendt",
      paidDate: paidDate && paidDate <= today ? paidDate : null,
      amountExclVat,
      vatAmount,
      amountInclVat: round2(amountExclVat + vatAmount),
      lines,
    });
  };

  for (const c of CASES) {
    if (c.start === null) continue;
    const caseNumber = cases.find((x) => x.id === c.id)!.caseNumber;
    const acontos = (ACONTO[c.id] ?? []).filter(([offset]) => c.start! + offset <= 0);
    acontos.forEach(([offset, amount, paidAfter, draft], i) =>
      addInvoice(c, "Aconto", day(c.start! + offset), [{ description: `A conto nr. ${i + 1} iflg. aftale, sag ${caseNumber} ${c.title}`, quantity: 1, unit: "stk", unitPrice: amount, total: amount }], paidAfter, draft),
    );
    const final = FINAL[c.id];
    if (!final || c.end === null) continue;
    const caseHours = hours.filter((h) => h.caseId === c.id);
    const lines: OrdrestyringInvoiceLine[] = [];
    for (const type of ["Normal", "Overtid"]) {
      for (const u of USERS) {
        const entries = caseHours.filter((h) => h.userId === u.id && h.hourType === type);
        if (!entries.length) continue;
        const quantity = entries.reduce((s, h) => s + h.hours, 0);
        const rate = entries[0]!.hourlyRate;
        lines.push({ description: `${type === "Overtid" ? "Overtid" : "Arbejdsløn"}, ${u.role.toLowerCase()} (${u.name})`, quantity, unit: "timer", unitPrice: rate, total: round2(quantity * rate) });
      }
    }
    for (const m of materials.filter((x) => x.caseId === c.id)) lines.push({ description: m.description, quantity: m.quantity, unit: m.unit, unitPrice: m.unitPrice, total: round2(m.quantity * m.unitPrice) });
    for (const [i, [, amount]] of acontos.entries()) lines.push({ description: `Fradrag a conto nr. ${i + 1}`, quantity: 1, unit: "stk", unitPrice: -amount, total: -amount });
    addInvoice(c, "Slutfaktura", day(c.end + final[0]), lines, final[1]);
  }

  // Kalender: de næste 10 dage for igangværende og planlagte sager, plus besigtigelse og møder.
  const calendarEvents: OrdrestyringCalendarEvent[] = [];
  const event = (title: string, date: string, from: string, to: string, userId: number | null, caseId: number | null) =>
    calendarEvents.push({ id: calendarEvents.length + 1, title, start: `${date}T${from}:00`, end: `${date}T${to}:00`, userId, caseId });
  for (const date of weekdays(day(-3), day(10))) {
    for (const c of CASES) {
      if (c.start === null || c.end === null || date < day(c.start) || date > day(c.end) || c.status === "Afsluttet") continue;
      const n = cases.find((x) => x.id === c.id)!;
      for (const userId of c.users.filter((id) => user(id).role !== "Mester")) event(`${n.caseNumber} ${c.title} — ${n.address}`, date, "07:00", "15:00", userId, c.id);
    }
  }
  event(`Besigtigelse: ${CASES[8]!.title}, ${debtor(102).address}`, day(2), "08:00", "09:00", 1, 9);
  event(`Byggemøde ${cases[2]!.caseNumber} med ${debtor(102).name}`, day(3), "15:30", "16:30", 1, 3);
  event(`Opstartsmøde altaner med ${debtor(105).contactPerson}`, day(8), "09:00", "10:30", 1, 6);
  event("Leverandørmøde, trælast (tilbud på lærk og konstruktionstræ)", day(4), "13:00", "14:00", 1, null);
  event("Lønkørsel og a conto-fakturering", day(5), "09:00", "12:00", 5, null);

  return { cases, debtors: DEBTORS, hours, materials, invoices, users: USERS.map(({ hourlyRate: _rate, ...u }) => u), departments: DEPARTMENTS, calendarEvents };
}

// Datasættet bygges én gang pr. dag.
let cached: { today: string; data: DemoDataset } | null = null;

export function demoDataset(now: Date = new Date()): DemoDataset {
  const today = danishDate(now);
  if (cached?.today !== today) cached = { today, data: buildDataset(today) };
  return cached.data;
}

// --- Skrivende kald i demo mode ---

// Oprettede sager, debitorer og dokumenter samt statusskift; fælles for alle demo-klienter i processen.
const writes = {
  cases: [] as OrdrestyringCase[],
  debtors: [] as OrdrestyringDebtor[],
  documents: [] as OrdrestyringCaseDocument[],
  statuses: new Map<number, string>(),
};

// Til tests: glemmer alt, der er skrevet i demo mode.
export function resetDemoWrites(): void {
  writes.cases.length = 0;
  writes.debtors.length = 0;
  writes.documents.length = 0;
  writes.statuses.clear();
}

const nextId = (rows: { id: number }[]) => Math.max(0, ...rows.map((r) => r.id)) + 1;

function demoCases(base: DemoDataset): OrdrestyringCase[] {
  return [...base.cases, ...writes.cases].map((c) => (writes.statuses.has(c.id) ? { ...c, status: writes.statuses.get(c.id)! } : c));
}

// Ny sag med næste ledige id og sagsnummer; budgettet er summen af tilbudslinjerne. En sag med tilbudslinjer er accepteret
// og starter som Planlagt, ellers som Tilbud.
export function mockCreateCase(input: OrdrestyringCreateCaseInput, now: Date = new Date()): OrdrestyringCase {
  const base = demoDataset(now);
  const all = demoCases(base);
  const day = danishDate(now);
  const year = day.slice(0, 4);
  const seq = all.filter((c) => c.caseNumber.startsWith(`${year}-`)).length + 1;
  const debtor = input.debtorId ? [...base.debtors, ...writes.debtors].find((d) => d.id === input.debtorId) : undefined;
  if (input.debtorId && !debtor) throw new Error(`Debitoren med id ${input.debtorId} findes ikke i Ordrestyring.`);
  const lines = input.quoteLines ?? [];
  const created: OrdrestyringCase = {
    id: nextId(all),
    caseNumber: `${year}-${String(seq).padStart(3, "0")}`,
    title: input.title,
    description: input.description ?? null,
    status: lines.length ? "Planlagt" : "Tilbud",
    debtorId: input.debtorId ?? null,
    address: input.address ?? debtor?.address ?? null,
    zipCode: input.zipCode ?? debtor?.zipCode ?? null,
    city: input.city ?? debtor?.city ?? null,
    startDate: input.startDate ?? null,
    endDate: input.endDate ?? null,
    budget: lines.length ? round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0)) : null,
    departmentId: null,
    assignedUserIds: [],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  writes.cases.push(created);
  return structuredClone(created);
}

export function mockCreateDebtor(input: OrdrestyringCreateDebtorInput, now: Date = new Date()): OrdrestyringDebtor {
  const all = [...demoDataset(now).debtors, ...writes.debtors];
  const id = nextId(all);
  const created: OrdrestyringDebtor = {
    id,
    debtorNumber: String(Math.max(0, ...all.map((d) => Number(d.debtorNumber) || 0)) + 1),
    name: input.name,
    address: input.address ?? null,
    zipCode: input.zipCode ?? null,
    city: input.city ?? null,
    phone: input.phone ?? null,
    email: input.email ?? null,
    cvr: input.cvr ?? null,
    contactPerson: input.contactPerson ?? null,
  };
  writes.debtors.push(created);
  return structuredClone(created);
}

export function mockUpdateCaseStatus(caseId: number, status: string, now: Date = new Date()): OrdrestyringCase {
  const found = demoCases(demoDataset(now)).find((c) => c.id === caseId);
  if (!found) throw new Error(`Sagen med id ${caseId} findes ikke i Ordrestyring.`);
  writes.statuses.set(caseId, status);
  const created = writes.cases.find((c) => c.id === caseId);
  if (created) created.updatedAt = now.toISOString();
  return { ...structuredClone(found), status, updatedAt: now.toISOString() };
}

export function mockAddCaseDocument(input: { caseId: number; name: string; url: string; type: string }, now: Date = new Date()): OrdrestyringCaseDocument {
  if (!demoCases(demoDataset(now)).some((c) => c.id === input.caseId)) throw new Error(`Sagen med id ${input.caseId} findes ikke i Ordrestyring.`);
  const document: OrdrestyringCaseDocument = { id: 9000 + writes.documents.length + 1, ...input, createdAt: now.toISOString() };
  writes.documents.push(document);
  return structuredClone(document);
}

// --- Klienten ---

export function createDemoClient(now: () => Date = () => new Date()): OrdrestyringApi {
  const data = () => {
    const base = structuredClone(demoDataset(now()));
    return { ...base, cases: structuredClone(demoCases(base)), debtors: [...base.debtors, ...structuredClone(writes.debtors)] };
  };
  return {
    demo: true,
    cases: async () => data().cases,
    caseById: async (id) => data().cases.find((c) => c.id === id) ?? null,
    debtors: async () => data().debtors,
    hours: async () => data().hours,
    materials: async () => data().materials,
    invoices: async () => data().invoices,
    invoiceById: async (id) => data().invoices.find((i) => i.id === id) ?? null,
    users: async () => data().users,
    departments: async () => data().departments,
    calendarEvents: async () => data().calendarEvents,
    createCase: async (input) => mockCreateCase(input, now()),
    createDebtor: async (input) => mockCreateDebtor(input, now()),
    updateCaseStatus: async (caseId, status) => mockUpdateCaseStatus(caseId, status, now()),
    addCaseDocument: async (input) => mockAddCaseDocument(input, now()),
  };
}
