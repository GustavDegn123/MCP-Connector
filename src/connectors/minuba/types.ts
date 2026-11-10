// Fælles for Minuba-connectoren: entiteterne, klient-interfacet, som tools bruger, og API-fejlen. Klienten findes i to udgaver
// med samme interface: mod app.minuba.dk/api (client.ts) og demo mode med eksempeldata (mock-data.ts). Felterne er vores
// bedste bud på API'ets svar; stierne står samlet i client.ts (PATHS).

export class MinubaApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MinubaApiError";
  }
}

// Ordrens livsforløb i Minuba: tilbud (proposalDraft → proposal), ordre (orderDraft → new → started → delayed → completed →
// closed) eller afvist (rejected).
export const MINUBA_ORDER_STATES = ["proposalDraft", "proposal", "orderDraft", "new", "started", "delayed", "completed", "closed", "rejected"] as const;
export type MinubaOrderState = (typeof MINUBA_ORDER_STATES)[number];

export const MINUBA_PRICE_BASES = ["CALCULATION", "EXPENSELINES", "FIXEDPRICE", "ENTERPRISE"] as const;
export type MinubaPriceBasis = (typeof MINUBA_PRICE_BASES)[number];

export interface MinubaOrder {
  id: number;
  orderNumber: string;
  title: string;
  description: string | null;
  state: string;
  priceBasis: string;
  clientId: number | null;
  address: string | null;
  zipCode: string | null;
  city: string | null;
  startDate: string | null;
  endDate: string | null;
  // Fast pris ekskl. moms ved FIXEDPRICE/ENTERPRISE.
  fixedPrice: number | null;
  departmentId: number | null;
  responsibleUserId: number | null;
  userIds: number[];
  createdAt: string;
  updatedAt: string;
}

// "Client" i Minubas API; hedder customer her, så det ikke forveksles med MinubaClient (API-klienten).
export interface MinubaCustomer {
  id: number;
  clientNumber: string;
  name: string;
  // Privat eller Erhverv.
  type: string;
  address: string | null;
  zipCode: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  cvr: string | null;
  contactPerson: string | null;
}

export interface MinubaTimesheetEntry {
  id: number;
  orderId: number;
  userId: number;
  date: string;
  hours: number;
  // Fx Normal, Overtid.
  wageType: string;
  description: string | null;
  approved: boolean;
}

// Udgiftslinjer dækker både arbejdstimer (type work) og materialer (type material) på en ordre.
export interface MinubaExpenseLine {
  id: number;
  orderId: number;
  date: string;
  type: "work" | "material";
  description: string;
  materialNo: string | null;
  userId: number | null;
  // Ekstraarbejde (Activity), linjen hører til.
  activityId: number | null;
  quantity: number;
  unit: string;
  // Kostpris og salgspris pr. enhed ekskl. moms.
  costPrice: number;
  salesPrice: number;
  invoiced: boolean;
}

export interface MinubaInvoiceLine {
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
}

export interface MinubaInvoice {
  id: number;
  invoiceNumber: string;
  orderId: number | null;
  clientId: number;
  // Fx Aconto, Slutfaktura.
  type: string;
  date: string;
  dueDate: string;
  // Kladde, Godkendt, Eksporteret eller Betalt; Forfalden regnes ud fra dueDate (tools.ts).
  status: string;
  paidDate: string | null;
  amountExclVat: number;
  vatAmount: number;
  amountInclVat: number;
  lines: MinubaInvoiceLine[];
}

// Ekstraarbejde: arbejde ud over aftalen, fx en skjult rørskade. Beløbet er summen af aktivitetens udgiftslinjer.
export interface MinubaActivity {
  id: number;
  orderId: number;
  title: string;
  description: string | null;
  date: string;
  // Fx Registreret, Godkendt af kunde, Faktureret.
  status: string;
  amountExclVat: number;
}

export interface MinubaCalculationLine {
  id: number;
  orderId: number;
  type: "work" | "material" | "subcontractor";
  description: string;
  quantity: number;
  unit: string;
  costPrice: number;
  salesPrice: number;
}

export interface MinubaBudgetLine {
  id: number;
  orderId: number;
  budgetLineTypeId: number;
  description: string;
  // Salgsbudget ekskl. moms.
  amount: number;
}

export interface MinubaBudgetLineType {
  id: number;
  name: string;
}

export interface MinubaUser {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  departmentId: number | null;
  // Fx Mester, Svend, Lærling, Kontor.
  role: string;
}

export interface MinubaDepartment {
  id: number;
  name: string;
}

export interface MinubaSupplierInvoice {
  id: number;
  supplierName: string;
  invoiceNumber: string;
  orderId: number | null;
  date: string;
  dueDate: string;
  description: string | null;
  amountExclVat: number;
  amountInclVat: number;
  // Fx Afventer godkendelse, Godkendt.
  status: string;
}

// Hver liste hentes helt (live: alle sider via offset/limit); tools filtrerer og summerer, så begge tilstande svarer ens.
export interface MinubaApi {
  // true, når svarene er eksempeldata.
  readonly demo: boolean;
  orders(): Promise<MinubaOrder[]>;
  orderById(id: number): Promise<MinubaOrder | null>;
  customers(): Promise<MinubaCustomer[]>;
  timesheetEntries(): Promise<MinubaTimesheetEntry[]>;
  expenseLines(): Promise<MinubaExpenseLine[]>;
  invoices(): Promise<MinubaInvoice[]>;
  invoiceById(id: number): Promise<MinubaInvoice | null>;
  activities(): Promise<MinubaActivity[]>;
  calculationLines(): Promise<MinubaCalculationLine[]>;
  budgetLines(): Promise<MinubaBudgetLine[]>;
  budgetLineTypes(): Promise<MinubaBudgetLineType[]>;
  users(): Promise<MinubaUser[]>;
  departments(): Promise<MinubaDepartment[]>;
  supplierInvoices(): Promise<MinubaSupplierInvoice[]>;
}
