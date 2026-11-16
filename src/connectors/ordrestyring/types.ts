// Fælles for Ordrestyring.dk-connectoren: entiteterne, klient-interfacet, som tools bruger, og API-fejlen. Klienten findes i
// to udgaver med samme interface: mod graphql.ordrestyring.dk (client.ts) og demo mode med eksempeldata (mock-data.ts).
// Felterne er vores bedste bud på API'ets skema; GraphQL-felterne, der hentes, står samlet i client.ts (FIELDS).

export class OrdrestyringApiError extends Error {
  constructor(
    // HTTP-status; 200, når fejlen kom i GraphQL-svarets errors-liste.
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "OrdrestyringApiError";
  }
}

export interface OrdrestyringCase {
  id: number;
  caseNumber: string;
  title: string;
  description: string | null;
  // Fx Tilbud, Planlagt, Igangværende, Afsluttet.
  status: string;
  debtorId: number | null;
  address: string | null;
  zipCode: string | null;
  city: string | null;
  startDate: string | null;
  endDate: string | null;
  // Budget ekskl. moms.
  budget: number | null;
  departmentId: number | null;
  assignedUserIds: number[];
  createdAt: string;
  updatedAt: string;
}

export interface OrdrestyringDebtor {
  id: number;
  debtorNumber: string;
  name: string;
  address: string | null;
  zipCode: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  cvr: string | null;
  contactPerson: string | null;
}

export interface OrdrestyringHours {
  id: number;
  caseId: number;
  userId: number;
  date: string;
  hours: number;
  description: string | null;
  // Fx Normal, Overtid, Kørsel.
  hourType: string;
  // Salgspris pr. time ekskl. moms.
  hourlyRate: number;
  invoiced: boolean;
}

export interface OrdrestyringMaterial {
  id: number;
  caseId: number;
  date: string;
  itemNumber: string | null;
  description: string;
  quantity: number;
  unit: string;
  // Salgspris pr. enhed ekskl. moms.
  unitPrice: number;
  invoiced: boolean;
}

export interface OrdrestyringInvoiceLine {
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
}

export interface OrdrestyringInvoice {
  id: number;
  invoiceNumber: string;
  caseId: number | null;
  debtorId: number;
  // Fx Aconto, Slutfaktura.
  type: string;
  date: string;
  dueDate: string;
  // Udkast, Sendt eller Betalt; Forfalden regnes ud fra dueDate (tools.ts).
  status: string;
  paidDate: string | null;
  amountExclVat: number;
  vatAmount: number;
  amountInclVat: number;
  lines: OrdrestyringInvoiceLine[];
}

export interface OrdrestyringUser {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  departmentId: number | null;
  // Fx Mester, Svend, Lærling, Kontor.
  role: string;
}

export interface OrdrestyringDepartment {
  id: number;
  name: string;
}

export interface OrdrestyringCalendarEvent {
  id: number;
  title: string;
  start: string;
  end: string;
  userId: number | null;
  caseId: number | null;
}

// --- Input til de skrivende kald ---

// En tilbudslinje, der følger med en ny sag (fx fra et accepteret tilbud i Absalo). Priser ekskl. moms.
export interface OrdrestyringQuoteLine {
  description: string;
  unit: string;
  quantity: number;
  unitPrice: number;
}

export interface OrdrestyringCreateCaseInput {
  title: string;
  description?: string | null;
  debtorId?: number | null;
  // Fx Renovering, Tilbygning; sendes som sagstype.
  caseType?: string | null;
  address?: string | null;
  zipCode?: string | null;
  city?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  quoteLines?: OrdrestyringQuoteLine[];
}

export interface OrdrestyringCreateDebtorInput {
  name: string;
  email?: string | null;
  phone?: string | null;
  cvr?: string | null;
  address?: string | null;
  zipCode?: string | null;
  city?: string | null;
  contactPerson?: string | null;
}

export interface OrdrestyringCaseDocument {
  id: number;
  caseId: number;
  name: string;
  url: string;
  // Fx Tilbud, Tegning, Billede, Andet.
  type: string;
  createdAt: string;
}

// Hver liste hentes helt (live: alle sider via nextCursor); tools filtrerer og summerer, så begge tilstande svarer ens.
// De skrivende kald returnerer det oprettede eller ændrede objekt; i demo mode huskes det i processen (mock-data.ts).
export interface OrdrestyringApi {
  // true, når svarene er eksempeldata.
  readonly demo: boolean;
  cases(): Promise<OrdrestyringCase[]>;
  caseById(id: number): Promise<OrdrestyringCase | null>;
  debtors(): Promise<OrdrestyringDebtor[]>;
  hours(): Promise<OrdrestyringHours[]>;
  materials(): Promise<OrdrestyringMaterial[]>;
  invoices(): Promise<OrdrestyringInvoice[]>;
  invoiceById(id: number): Promise<OrdrestyringInvoice | null>;
  users(): Promise<OrdrestyringUser[]>;
  departments(): Promise<OrdrestyringDepartment[]>;
  calendarEvents(): Promise<OrdrestyringCalendarEvent[]>;
  createCase(input: OrdrestyringCreateCaseInput): Promise<OrdrestyringCase>;
  createDebtor(input: OrdrestyringCreateDebtorInput): Promise<OrdrestyringDebtor>;
  // status er Ordrestyrings egen (Tilbud, Planlagt, Igangværende, Afsluttet, Annulleret).
  updateCaseStatus(caseId: number, status: string): Promise<OrdrestyringCase>;
  addCaseDocument(input: { caseId: number; name: string; url: string; type: string }): Promise<OrdrestyringCaseDocument>;
}
