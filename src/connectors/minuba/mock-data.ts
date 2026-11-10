import { addDays, danishDate, mondayOf, round2, weekdays } from "../../lib/listing.js";
import type {
  MinubaActivity,
  MinubaApi,
  MinubaBudgetLine,
  MinubaBudgetLineType,
  MinubaCalculationLine,
  MinubaCustomer,
  MinubaDepartment,
  MinubaExpenseLine,
  MinubaInvoice,
  MinubaInvoiceLine,
  MinubaOrder,
  MinubaOrderState,
  MinubaPriceBasis,
  MinubaSupplierInvoice,
  MinubaTimesheetEntry,
  MinubaUser,
} from "./types.js";

// Demo mode for Minuba: en fiktiv VVS-virksomhed i Valby med ordrer i alle faser, kunder i det vestlige København og på
// Amager, tidsregistrering, udgiftslinjer (timer og VVS-materialer med kost- og salgspris), kalkulationer og budgetter,
// ekstraarbejde, fakturaer og leverandørfakturaer. Alle navne, adresser, telefonnumre og CVR-numre er opdigtede (emails er
// @example.dk). Datoer regnes fra i dag, så demoen altid ser aktuel ud. Slutfakturaen følger ordrens prisgrundlag
// (EXPENSELINES: forbruget; CALCULATION: kalkulationen; FIXEDPRICE/ENTERPRISE: den faste pris) plus ekstraarbejde, minus
// a conto. Demoen er kun læsning; der sendes aldrig noget til Minuba.

export const DEMO_COMPANY_NAME = "Demo VVS & Varme ApS";
const VAT_RATE = 0.25;
const PAYMENT_DAYS = 14;

// --- Stamdata ---

const DEPARTMENTS: MinubaDepartment[] = [
  { id: 1, name: "VVS og sanitet" },
  { id: 2, name: "Varme og energi" },
];

// Salgs- og kostpris pr. time; overtid er 1,5 gange.
const USERS: (MinubaUser & { salesRate: number; costRate: number })[] = [
  { id: 1, name: "Kim Andersen", email: "kim@demo-vvs.example.dk", phone: "+45 23 61 40 18", departmentId: 2, role: "Mester", salesRate: 695, costRate: 340 },
  { id: 2, name: "Martin Poulsen", email: "martin@demo-vvs.example.dk", phone: "+45 29 84 13 52", departmentId: 1, role: "Svend", salesRate: 595, costRate: 285 },
  { id: 3, name: "Ali Hassan", email: "ali@demo-vvs.example.dk", phone: "+45 31 47 92 06", departmentId: 2, role: "Svend", salesRate: 595, costRate: 285 },
  { id: 4, name: "Freja Nygaard", email: "freja@demo-vvs.example.dk", phone: "+45 50 26 71 39", departmentId: 1, role: "Lærling", salesRate: 375, costRate: 150 },
  { id: 5, name: "Susanne Bak", email: "kontor@demo-vvs.example.dk", phone: "+45 36 30 52 70", departmentId: null, role: "Kontor", salesRate: 0, costRate: 0 },
];

const CUSTOMERS: MinubaCustomer[] = [
  { id: 201, clientNumber: "20001", name: "Lone og Jesper Kristensen", type: "Privat", address: "Valby Langgade 88", zipCode: "2500", city: "Valby", phone: "+45 24 18 63 90", email: "lone.kristensen@example.dk", cvr: null, contactPerson: "Lone Kristensen" },
  { id: 202, clientNumber: "20002", name: "Bente Hald", type: "Privat", address: "Jyllingevej 54", zipCode: "2720", city: "Vanløse", phone: "+45 42 70 15 33", email: "bente.hald@example.dk", cvr: null, contactPerson: null },
  { id: 203, clientNumber: "20003", name: "E/F Hvidovrevej 120", type: "Erhverv", address: "Hvidovrevej 120", zipCode: "2650", city: "Hvidovre", phone: "+45 36 49 21 07", email: "bestyrelse@ef-hvidovrevej.example.dk", cvr: "38264195", contactPerson: "Per Lauridsen (formand)" },
  { id: 204, clientNumber: "20004", name: "Niels Gregersen", type: "Privat", address: "Frederikssundsvej 212", zipCode: "2700", city: "Brønshøj", phone: "+45 61 33 82 49", email: "niels.gregersen@example.dk", cvr: null, contactPerson: null },
  { id: 205, clientNumber: "20005", name: "A/B Rentemestervej 40", type: "Erhverv", address: "Rentemestervej 40", zipCode: "2400", city: "København NV", phone: "+45 38 10 64 22", email: "administration@ab-rentemester.example.dk", cvr: "29371846", contactPerson: "Hanne Juul (administrator)" },
  { id: 206, clientNumber: "20006", name: "Café Amagerbro ApS", type: "Erhverv", address: "Amagerbrogade 101", zipCode: "2300", city: "København S", phone: "+45 32 57 18 44", email: "drift@cafe-amagerbro.example.dk", cvr: "42817563", contactPerson: "Sofie Mikkelsen" },
  { id: 207, clientNumber: "20007", name: "Karina og Thomas Holt", type: "Privat", address: "Englandsvej 210", zipCode: "2300", city: "København S", phone: "+45 28 91 46 05", email: "karina.holt@example.dk", cvr: null, contactPerson: "Karina Holt" },
];

const BUDGET_LINE_TYPES: MinubaBudgetLineType[] = [
  { id: 1, name: "Arbejdsløn" },
  { id: 2, name: "Materialer" },
  { id: 3, name: "Underleverandør" },
];

// --- Ordrer: start/slut er dage fra i dag ---

type Material = [description: string, quantity: number, unit: string, costPrice: number, salesPrice: number, materialNo: string | null];
type CalcLine = [type: MinubaCalculationLine["type"], description: string, quantity: number, unit: string, costPrice: number, salesPrice: number];

interface OrderSeed {
  id: number;
  title: string;
  description: string;
  state: MinubaOrderState;
  priceBasis: MinubaPriceBasis;
  fixedPrice?: number;
  clientId: number;
  start: number | null;
  end: number | null;
  departmentId: number;
  responsible: number;
  users: number[];
  // Timer pr. dag for svende og lærlinge; standard 7,5. Lavere, når folk deler dagen med andre ordrer.
  dailyHours?: number;
  work: string[];
  materials: Material[];
  calc: CalcLine[];
  supplier?: string;
}

const ORDERS: OrderSeed[] = [
  {
    id: 1, title: "Badeværelsesrenovering", description: "Nyt badeværelse: nye vand- og afløbsinstallationer, væghængt toilet, gulvafløb og termostatarmatur.", state: "closed", priceBasis: "EXPENSELINES",
    clientId: 201, start: -96, end: -72, departmentId: 1, responsible: 1, users: [2, 4], dailyHours: 4, supplier: "Brødrene Dahl",
    work: ["Nedtagning af gammel sanitet", "Nye vand- og afløbsrør", "Vådrumsmembran og gulvafløb", "Montering af toilet og armatur"],
    materials: [["Væghængt toilet inkl. indbygningscisterne", 1, "stk", 3_150, 4_200, "TOI-VH01"], ["Termostatarmatur til bruser", 1, "stk", 1_950, 2_650, "ARM-TB01"], ["Gulvafløb med vandlås", 1, "stk", 890, 1_250, "AFL-GA75"], ["Kobberrør 15 mm", 18, "m", 62, 89, "CU-15"], ["Pressfitting 15 mm, vinkel", 24, "stk", 32, 48, "PF-15V"], ["Vådrumsmembran, sæt", 2, "sæt", 690, 950, "VM-SAET"]],
    calc: [["work", "Arbejdsløn, VVS-montør", 64, "timer", 285, 595], ["material", "Sanitet, rør og vådrumssikring iflg. tilbud", 1, "stk", 9_500, 13_200]],
  },
  {
    id: 2, title: "Fjernvarmetilslutning", description: "Konvertering fra gasfyr til fjernvarme med ny fjernvarmeunit og omlægning af rør i kælder.", state: "completed", priceBasis: "CALCULATION",
    clientId: 204, start: -42, end: -30, departmentId: 2, responsible: 1, users: [1, 3], dailyHours: 5, supplier: "Sanistål",
    work: ["Afmontering af gasfyr", "Montering af fjernvarmeunit", "Omlægning af rør i kælder", "Indregulering og aflevering"],
    materials: [["Fjernvarmeunit med varmtvandsveksler", 1, "stk", 13_900, 18_500, "FJV-U22"], ["Kobberrør 22 mm", 14, "m", 95, 135, "CU-22"], ["Pressfitting 22 mm, vinkel", 18, "stk", 44, 65, "PF-22V"], ["Kugleventil 22 mm", 6, "stk", 145, 210, "KV-22"], ["Rørskål 22 mm, 30 mm isolering", 14, "m", 28, 39, "ISO-22"]],
    calc: [["work", "Arbejdsløn, VVS-montør", 52, "timer", 300, 610], ["material", "Fjernvarmeunit med varmtvandsveksler", 1, "stk", 13_900, 18_500], ["material", "Rør, fittings og ventiler", 1, "stk", 3_400, 4_700]],
  },
  {
    id: 3, title: "Gulvvarme-installation, 64 m²", description: "Vandbåren gulvvarme i stue og køkken med fordeler, shunt og trådløse rumtermostater.", state: "started", priceBasis: "FIXEDPRICE", fixedPrice: 86_000,
    clientId: 202, start: -15, end: 8, departmentId: 1, responsible: 1, users: [2, 4], dailyHours: 3.5, supplier: "Ahlsell",
    work: ["Udlægning af isoleringsplader", "Udlægning af gulvvarmerør", "Montering af fordeler og shunt", "Trykprøvning og termostater"],
    materials: [["Gulvvarmerør PE-RT 16 mm", 420, "m", 9, 14, "GV-PERT16"], ["Gulvvarmefordeler, 6 kredse", 1, "stk", 3_650, 4_890, "GV-FORD6"], ["Trådløs rumtermostat", 6, "stk", 520, 745, "GV-TERM"], ["Isoleringsplade til gulvvarme", 64, "m²", 72, 98, "GV-ISO"], ["Shunt med pumpe", 1, "stk", 2_950, 3_950, "GV-SHUNT"]],
    calc: [["work", "Arbejdsløn, VVS-montør og lærling", 70, "timer", 230, 520], ["material", "Gulvvarmesystem iflg. tilbud", 1, "stk", 22_000, 30_000], ["material", "Småmaterialer", 1, "stk", 1_200, 1_600]],
  },
  {
    id: 4, title: "Vandskade-udbedring, café", description: "Akut lækage under bardisk: lokalisering, udskiftning af rør og affugtning.", state: "started", priceBasis: "EXPENSELINES",
    clientId: 206, start: -6, end: 4, departmentId: 1, responsible: 1, users: [3], supplier: "Brødrene Dahl",
    work: ["Lokalisering af lækage", "Udskiftning af beskadigede rør", "Affugtning og kontrol"],
    materials: [["Affugter, leje 7 døgn", 1, "stk", 1_400, 2_100, null], ["PEX-rør 16 mm", 25, "m", 16, 24, "PEX-16"], ["Pressfitting PEX 16 mm", 14, "stk", 28, 42, "PF-PEX16"], ["Kugleventil 15 mm", 2, "stk", 95, 145, "KV-15"]],
    calc: [["work", "Arbejdsløn, VVS-montør (overslag)", 24, "timer", 285, 595], ["material", "Rør, fittings og affugter (overslag)", 1, "stk", 2_000, 3_000]],
  },
  {
    id: 5, title: "Brugsvandscirkulation, opgang A–C", description: "Ny cirkulationsledning og pumpe, så der hurtigt kommer varmt vand i alle tre opgange.", state: "started", priceBasis: "CALCULATION",
    clientId: 205, start: -20, end: 12, departmentId: 2, responsible: 1, users: [1, 3], dailyHours: 3, supplier: "Sanistål",
    work: ["Opmåling af eksisterende anlæg", "Ny cirkulationsledning i kælder", "Strengreguleringsventiler i opgange", "Montering af pumpe og isolering"],
    materials: [["Cirkulationspumpe til brugsvand", 1, "stk", 2_550, 3_450, "PUMP-BV"], ["Kobberrør 15 mm", 60, "m", 62, 89, "CU-15"], ["Strengreguleringsventil 15 mm", 6, "stk", 410, 560, "SRV-15"], ["Rørskål 15 mm, 30 mm isolering", 60, "m", 22, 32, "ISO-15"], ["Pressfitting 15 mm, vinkel", 40, "stk", 32, 48, "PF-15V"]],
    calc: [["work", "Arbejdsløn, VVS-montør", 90, "timer", 300, 610], ["material", "Pumpe, rør, ventiler og isolering", 1, "stk", 14_500, 19_800]],
  },
  {
    id: 6, title: "Kloakrenovering, gårdmiljø", description: "Udskiftning af faldstammer og kloakrør i gården. Forsinket: afventer TV-inspektion efter spuling.", state: "delayed", priceBasis: "ENTERPRISE", fixedPrice: 168_000,
    clientId: 203, start: -30, end: 10, departmentId: 1, responsible: 1, users: [2, 4], dailyHours: 4, supplier: "Ahlsell",
    work: ["Opgravning og afdækning", "Udskiftning af kloakrør", "Nye faldstammer", "Retablering"],
    materials: [["PVC-kloakrør 110 mm", 36, "m", 105, 145, "KL-110"], ["Kloakbøjning 110 mm, 45°", 12, "stk", 65, 95, "KL-B110"], ["Rensebrønd 315 mm", 1, "stk", 2_400, 3_250, "KL-RB315"], ["Faldstamme PP 110 mm", 18, "m", 120, 165, "FS-110"]],
    calc: [["work", "Arbejdsløn, VVS-montør og lærling", 120, "timer", 230, 520], ["material", "Kloakrør, brønd og faldstammer", 1, "stk", 9_800, 13_500], ["subcontractor", "TV-inspektion og spuling", 1, "stk", 6_800, 8_500], ["subcontractor", "Gravearbejde, minigraver", 1, "stk", 18_000, 23_000]],
  },
  {
    id: 7, title: "Varmepumpe-installation, luft/vand", description: "Tilbud på luft/vand-varmepumpe 8 kW med varmtvandsbeholder, som erstatning for oliefyr.", state: "proposal", priceBasis: "CALCULATION",
    clientId: 207, start: null, end: null, departmentId: 2, responsible: 1, users: [1, 3],
    work: [], materials: [],
    calc: [["work", "Arbejdsløn, VVS-montør", 32, "timer", 300, 610], ["material", "Luft/vand-varmepumpe 8 kW", 1, "stk", 48_000, 64_000], ["material", "Varmtvandsbeholder 200 l", 1, "stk", 9_800, 13_200], ["material", "Rør, fittings og el-tilslutning", 1, "stk", 4_200, 5_800]],
  },
  {
    id: 8, title: "Legionella-sikring, varmtvandsanlæg", description: "Hævning af varmtvandstemperatur, ny vandvarmer, blandingsventiler og temperaturovervågning.", state: "closed", priceBasis: "CALCULATION",
    clientId: 205, start: -62, end: -52, departmentId: 2, responsible: 1, users: [3], dailyHours: 4, supplier: "Brødrene Dahl",
    work: ["Gennemgang af anlæg og temperaturmåling", "Udskiftning af vandvarmer", "Blandingsventiler og følere"],
    materials: [["Termostatisk blandingsventil", 2, "stk", 1_550, 2_150, "TBV-22"], ["Vandvarmer 160 l", 1, "stk", 9_600, 12_900, "VV-160"], ["Rørskål 22 mm, 30 mm isolering", 30, "m", 28, 39, "ISO-22"], ["Temperaturføler", 4, "stk", 290, 410, "TF-01"]],
    calc: [["work", "Arbejdsløn, VVS-montør", 30, "timer", 300, 610], ["material", "Vandvarmer, ventiler, følere og isolering", 1, "stk", 13_000, 17_000]],
  },
  {
    id: 9, title: "Udskiftning af vandvarmer 60 l", description: "Ny 60 l vandvarmer i bryggers; den gamle drypper fra sikkerhedsventilen.", state: "new", priceBasis: "FIXEDPRICE", fixedPrice: 14_800,
    clientId: 201, start: 5, end: 5, departmentId: 1, responsible: 1, users: [2],
    work: [], materials: [],
    calc: [["work", "Arbejdsløn, VVS-montør", 6, "timer", 285, 595], ["material", "Vandvarmer 60 l", 1, "stk", 5_900, 7_950], ["material", "Sikkerhedsventil og småmaterialer", 1, "stk", 450, 650]],
  },
];

// Ekstraarbejde: [ordre, dage fra start, titel, beskrivelse, status, linjer: timer for en medarbejder og materialer].
interface ActivitySeed {
  orderId: number;
  offset: number;
  title: string;
  description: string;
  status: string;
  hours: [userId: number, hours: number];
  materials: Material[];
  supplier?: string;
}

const ACTIVITIES: ActivitySeed[] = [
  { orderId: 1, offset: 8, title: "Udskiftning af rådden gulvbjælke under bruser", description: "Fundet ved nedrivning; godkendt af kunden på stedet.", status: "Faktureret", hours: [2, 6], materials: [["Gulvbjælke og krydsfiner", 1, "sæt", 650, 950, null]] },
  { orderId: 2, offset: 5, title: "Flytning af radiator i køkken", description: "Kunden ønskede radiatoren flyttet til ydervæg under montagen.", status: "Faktureret", hours: [3, 4], materials: [["Radiator 600×1000 med ventilsæt", 1, "stk", 1_450, 1_990, "RAD-6010"]] },
  { orderId: 4, offset: 1, title: "Fundet skjult rørskade i væg — ny stigstreng", description: "Ved åbning af væg bag bardisk var stigstrengen tæret igennem; 3 m udskiftet.", status: "Godkendt af kunde", hours: [3, 7.5], materials: [["Kobberrør 22 mm og pressfittings", 1, "sæt", 780, 1_120, null]] },
  { orderId: 5, offset: 12, title: "Ekstra strengreguleringsventil på 3. sal", description: "Opgang C havde en ekstra streng, som ikke stod på tegningerne.", status: "Registreret", hours: [3, 3], materials: [["Strengreguleringsventil 15 mm", 1, "stk", 410, 560, "SRV-15"]] },
  { orderId: 6, offset: 6, title: "Rodindtrængning — ekstra spuling og strømpeforing 6 m", description: "TV-inspektionen viste rødder i hovedledningen; strømpeforing i stedet for opgravning.", status: "Godkendt af kunde", hours: [2, 4], materials: [["Strømpeforing 110 mm, 6 m (underleverandør)", 1, "stk", 7_200, 9_400, null]], supplier: "Rørinspektion Vest ApS" },
];

// A conto pr. ordre: [dage fra start, beløb ekskl. moms, betalt efter dage (null = ikke betalt), kladde].
const ACONTO: Record<number, [offset: number, amount: number, paidAfter: number | null, draft?: boolean][]> = {
  1: [[7, 45_000, 5]],
  3: [[7, 34_400, null]],
  4: [[5, 15_000, null, true]],
  5: [[2, 40_000, null]],
  6: [[5, 60_000, 8]],
};

// Slutfakturaer: [dage efter slut, betalt efter dage (null = ikke betalt)].
const FINAL: Record<number, [offset: number, paidAfter: number | null]> = {
  1: [3, 9],
  2: [5, null],
  8: [2, 10],
};

// --- Datasættet for én dag ---

export interface DemoDataset {
  orders: MinubaOrder[];
  customers: MinubaCustomer[];
  timesheetEntries: MinubaTimesheetEntry[];
  expenseLines: MinubaExpenseLine[];
  invoices: MinubaInvoice[];
  activities: MinubaActivity[];
  calculationLines: MinubaCalculationLine[];
  budgetLines: MinubaBudgetLine[];
  budgetLineTypes: MinubaBudgetLineType[];
  users: MinubaUser[];
  departments: MinubaDepartment[];
  supplierInvoices: MinubaSupplierInvoice[];
}

const BUDGET_TYPE: Record<CalcLine[0], number> = { work: 1, material: 2, subcontractor: 3 };

function buildDataset(today: string): DemoDataset {
  const year = today.slice(0, 4);
  const day = (offset: number) => addDays(today, offset);
  const user = (id: number) => USERS.find((u) => u.id === id)!;
  const customer = (id: number) => CUSTOMERS.find((c) => c.id === id)!;
  // Ugens timer er endnu ikke godkendt.
  const weekStart = mondayOf(today);

  const orders: MinubaOrder[] = ORDERS.map((o) => {
    const c = customer(o.clientId);
    const created = o.start !== null ? day(o.start - 18) : day(-9);
    const lastActivity = ["started", "delayed"].includes(o.state) ? today : o.end !== null && o.end < 0 ? day(o.end + 6) : created;
    return {
      id: o.id,
      orderNumber: `${year}${String(o.id + 100).padStart(4, "0")}`,
      title: o.title,
      description: o.description,
      state: o.state,
      priceBasis: o.priceBasis,
      clientId: o.clientId,
      address: c.address,
      zipCode: c.zipCode,
      city: c.city,
      startDate: o.start !== null ? day(o.start) : null,
      endDate: o.end !== null ? day(o.end) : null,
      fixedPrice: o.fixedPrice ?? null,
      departmentId: o.departmentId,
      responsibleUserId: o.responsible,
      userIds: o.users,
      createdAt: `${created}T07:30:00Z`,
      updatedAt: `${lastActivity}T14:45:00Z`,
    };
  });

  const timesheetEntries: MinubaTimesheetEntry[] = [];
  const expenseLines: MinubaExpenseLine[] = [];
  const activities: MinubaActivity[] = [];
  const invoicedOrders = new Set(Object.keys(FINAL).map(Number));

  const workLine = (orderId: number, userId: number, date: string, hours: number, wageType: string, description: string, activityId: number | null) => {
    const u = user(userId);
    const factor = wageType === "Overtid" ? 1.5 : 1;
    timesheetEntries.push({ id: timesheetEntries.length + 1, orderId, userId, date, hours, wageType, description, approved: date < weekStart });
    expenseLines.push({ id: expenseLines.length + 1, orderId, date, type: "work", description: `${description} (${u.name}${wageType === "Overtid" ? ", overtid" : ""})`, materialNo: null, userId, activityId, quantity: hours, unit: "timer", costPrice: round2(u.costRate * factor), salesPrice: round2(u.salesRate * factor), invoiced: invoicedOrders.has(orderId) });
  };
  const materialLine = (orderId: number, date: string, [description, quantity, unit, costPrice, salesPrice, materialNo]: Material, activityId: number | null) =>
    expenseLines.push({ id: expenseLines.length + 1, orderId, date, type: "material", description, materialNo, userId: null, activityId, quantity, unit, costPrice, salesPrice, invoiced: invoicedOrders.has(orderId) });

  // Timer: hver hverdag fra start til slut (eller i dag); mesteren kommer forbi hver tredje dag, og svende på fuld tid har
  // overtid hver 7. dag.
  for (const o of ORDERS) {
    if (o.start === null || o.start > 0 || o.work.length === 0) continue;
    const days = weekdays(day(o.start), day(Math.min(o.end ?? 0, 0)));
    days.forEach((date, i) => {
      const description = o.work[Math.min(Math.floor((i / days.length) * o.work.length), o.work.length - 1)]!;
      for (const userId of o.users) {
        const role = user(userId).role;
        if (role === "Mester" && i % 3 !== 0) continue;
        const hours = o.dailyHours ?? 7.5;
        workLine(o.id, userId, date, role === "Mester" ? 2.5 : hours, "Normal", description, null);
        if (role === "Svend" && hours >= 7.5 && i % 7 === 6) workLine(o.id, userId, date, 2, "Overtid", description, null);
      }
    });
    o.materials.forEach((m, i) => materialLine(o.id, days[Math.floor((i / o.materials.length) * days.length)] ?? day(o.start!), m, null));
  }

  for (const a of ACTIVITIES) {
    const o = ORDERS.find((x) => x.id === a.orderId)!;
    const date = day(o.start! + a.offset);
    if (date > today) continue;
    const activityId = activities.length + 1;
    const first = expenseLines.length;
    workLine(o.id, a.hours[0], date, a.hours[1], "Normal", `Ekstraarbejde: ${a.title}`, activityId);
    for (const m of a.materials) materialLine(o.id, date, m, activityId);
    const amount = expenseLines.slice(first).reduce((s, l) => s + l.quantity * l.salesPrice, 0);
    activities.push({ id: activityId, orderId: o.id, title: a.title, description: a.description, date, status: a.status, amountExclVat: round2(amount) });
  }

  const calculationLines: MinubaCalculationLine[] = [];
  const budgetLines: MinubaBudgetLine[] = [];
  for (const o of ORDERS) {
    for (const [type, description, quantity, unit, costPrice, salesPrice] of o.calc) calculationLines.push({ id: calculationLines.length + 1, orderId: o.id, type, description, quantity, unit, costPrice, salesPrice });
    for (const type of BUDGET_LINE_TYPES) {
      const lines = o.calc.filter(([t]) => BUDGET_TYPE[t] === type.id);
      if (lines.length) budgetLines.push({ id: budgetLines.length + 1, orderId: o.id, budgetLineTypeId: type.id, description: type.name, amount: round2(lines.reduce((s, l) => s + l[2] * l[5], 0)) });
    }
  }

  const invoices: MinubaInvoice[] = [];
  const addInvoice = (o: OrderSeed, type: string, date: string, lines: MinubaInvoiceLine[], paidAfter: number | null, draft = false) => {
    const amountExclVat = round2(lines.reduce((s, l) => s + l.total, 0));
    const vatAmount = round2(amountExclVat * VAT_RATE);
    const paidDate = paidAfter !== null ? addDays(date, paidAfter) : null;
    const paid = paidDate !== null && paidDate <= today;
    invoices.push({
      id: 7000 + invoices.length + 1,
      // Kladder får først nummer, når de godkendes.
      invoiceNumber: draft ? "" : String(31_200 + invoices.filter((i) => i.status !== "Kladde").length + 1),
      orderId: o.id,
      clientId: o.clientId,
      type,
      date,
      dueDate: addDays(date, PAYMENT_DAYS),
      status: draft ? "Kladde" : paid ? "Betalt" : "Eksporteret",
      paidDate: paid ? paidDate : null,
      amountExclVat,
      vatAmount,
      amountInclVat: round2(amountExclVat + vatAmount),
      lines,
    });
  };
  const line = (description: string, quantity: number, unit: string, unitPrice: number): MinubaInvoiceLine => ({ description, quantity, unit, unitPrice, total: round2(quantity * unitPrice) });

  for (const o of ORDERS) {
    if (o.start === null) continue;
    const orderNumber = orders.find((x) => x.id === o.id)!.orderNumber;
    const acontos = (ACONTO[o.id] ?? []).filter(([offset]) => o.start! + offset <= 0);
    acontos.forEach(([offset, amount, paidAfter, draft], i) => addInvoice(o, "Aconto", day(o.start! + offset), [line(`A conto nr. ${i + 1}, ordre ${orderNumber} ${o.title}`, 1, "stk", amount)], paidAfter, draft));
    const final = FINAL[o.id];
    if (!final || o.end === null) continue;

    const lines: MinubaInvoiceLine[] = [];
    const ordinary = expenseLines.filter((l) => l.orderId === o.id && l.activityId === null);
    if (o.priceBasis === "EXPENSELINES") {
      for (const u of USERS) {
        for (const wage of [false, true]) {
          const work = ordinary.filter((l) => l.type === "work" && l.userId === u.id && l.description.endsWith(", overtid)") === wage);
          if (work.length) lines.push(line(`${wage ? "Overtid" : "Arbejdsløn"}, ${u.role.toLowerCase()} (${u.name})`, work.reduce((s, l) => s + l.quantity, 0), "timer", work[0]!.salesPrice));
        }
      }
      for (const m of ordinary.filter((l) => l.type === "material")) lines.push(line(m.description, m.quantity, m.unit, m.salesPrice));
    } else if (o.priceBasis === "CALCULATION") {
      lines.push(line(`${o.title} iflg. kalkulation`, 1, "stk", round2(o.calc.reduce((s, c) => s + c[2] * c[5], 0))));
    } else {
      lines.push(line(`${o.title} iflg. aftale (fast pris)`, 1, "stk", o.fixedPrice!));
    }
    for (const a of activities.filter((x) => x.orderId === o.id)) lines.push(line(`Ekstraarbejde: ${a.title}`, 1, "stk", a.amountExclVat));
    for (const [i, [, amount]] of acontos.entries()) lines.push(line(`Fradrag a conto nr. ${i + 1}`, 1, "stk", -amount));
    addInvoice(o, "Slutfaktura", day(o.end + final[0]), lines, final[1]);
  }

  // Leverandørfakturaer: én pr. ordre for materialerne (kostpris) og én for underleverandøren på ekstraarbejdet.
  const supplierInvoices: MinubaSupplierInvoice[] = [];
  const addSupplierInvoice = (supplierName: string, orderId: number, date: string, amountExclVat: number, description: string) =>
    supplierInvoices.push({
      id: 9000 + supplierInvoices.length + 1,
      supplierName,
      invoiceNumber: String(4_810_000 + supplierInvoices.length * 137),
      orderId,
      date,
      dueDate: addDays(date, 30),
      description,
      amountExclVat: round2(amountExclVat),
      amountInclVat: round2(amountExclVat * (1 + VAT_RATE)),
      status: date < addDays(today, -7) ? "Godkendt" : "Afventer godkendelse",
    });
  for (const o of ORDERS) {
    const materials = expenseLines.filter((l) => l.orderId === o.id && l.type === "material" && l.activityId === null);
    if (!o.supplier || !materials.length) continue;
    const orderNumber = orders.find((x) => x.id === o.id)!.orderNumber;
    addSupplierInvoice(o.supplier, o.id, materials[0]!.date, materials.reduce((s, l) => s + l.quantity * l.costPrice, 0), `Materialer til ordre ${orderNumber}`);
  }
  for (const a of ACTIVITIES.filter((x) => x.supplier)) {
    const activity = activities.find((x) => x.title === a.title);
    if (activity) addSupplierInvoice(a.supplier!, a.orderId, activity.date, a.materials.reduce((s, m) => s + m[1] * m[3], 0), a.materials[0]![0]);
  }

  return {
    orders,
    customers: CUSTOMERS,
    timesheetEntries,
    expenseLines,
    invoices,
    activities,
    calculationLines,
    budgetLines,
    budgetLineTypes: BUDGET_LINE_TYPES,
    users: USERS.map(({ salesRate: _sales, costRate: _cost, ...u }) => u),
    departments: DEPARTMENTS,
    supplierInvoices,
  };
}

// Datasættet bygges én gang pr. dag.
let cached: { today: string; data: DemoDataset } | null = null;

export function demoDataset(now: Date = new Date()): DemoDataset {
  const today = danishDate(now);
  if (cached?.today !== today) cached = { today, data: buildDataset(today) };
  return cached.data;
}

// --- Klienten ---

export function createDemoClient(now: () => Date = () => new Date()): MinubaApi {
  const data = () => structuredClone(demoDataset(now()));
  return {
    demo: true,
    orders: async () => data().orders,
    orderById: async (id) => data().orders.find((o) => o.id === id) ?? null,
    customers: async () => data().customers,
    timesheetEntries: async () => data().timesheetEntries,
    expenseLines: async () => data().expenseLines,
    invoices: async () => data().invoices,
    invoiceById: async (id) => data().invoices.find((i) => i.id === id) ?? null,
    activities: async () => data().activities,
    calculationLines: async () => data().calculationLines,
    budgetLines: async () => data().budgetLines,
    budgetLineTypes: async () => data().budgetLineTypes,
    users: async () => data().users,
    departments: async () => data().departments,
    supplierInvoices: async () => data().supplierInvoices,
  };
}
