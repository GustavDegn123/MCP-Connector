import {
  OrdrestyringApiError,
  type OrdrestyringApi,
  type OrdrestyringCalendarEvent,
  type OrdrestyringCase,
  type OrdrestyringDebtor,
  type OrdrestyringDepartment,
  type OrdrestyringHours,
  type OrdrestyringInvoice,
  type OrdrestyringMaterial,
  type OrdrestyringUser,
} from "./types.js";

// GraphQL-klient mod graphql.ordrestyring.dk. Tokenet sendes som "Authorization: Bearer". Lister er cursor-paginerede
// (pagination: { cursor, limit } → items + nextCursor), og queryAll følger nextCursor til sidste side. GraphQL-fejl kommer
// i svarets errors-liste, også ved HTTP 200. Ved 429 (1000 kald/min i dagtimerne, 4500 udenfor) ventes Retry-After.
//
// Felt- og query-navnene er vores bud ud fra API-dokumentationen og kendes først præcist med adgang til GraphiQL; de står
// samlet i ENTITIES og FIELDS herunder, så de kan rettes ét sted.

export const ORDRESTYRING_GRAPHQL = "https://graphql.ordrestyring.dk/graphql";
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_LIMIT = 100;
// Stopklods, så en fejl i cursoren aldrig giver en uendelig løkke (50 × 100 = 5.000 rækker).
const MAX_PAGES = 50;
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 60_000;

// --- Felter og queries ---

const FIELDS = {
  case: "id caseNumber title description status debtorId address zipCode city startDate endDate budget departmentId assignedUserIds createdAt updatedAt",
  debtor: "id debtorNumber name address zipCode city phone email cvr contactPerson",
  hours: "id caseId userId date hours description hourType hourlyRate invoiced",
  material: "id caseId date itemNumber description quantity unit unitPrice invoiced",
  invoice: "id invoiceNumber caseId debtorId type date dueDate status paidDate amountExclVat vatAmount amountInclVat lines { description quantity unit unitPrice total }",
  user: "id name email phone departmentId role",
  department: "id name",
  calendarEvent: "id title start end userId caseId",
} as const;

const UPDATED_DESC = `orderBy: {field: "updatedAt", direction: DESC}`;

// root er listens query-navn; byId er opslaget på én række, hvor API'et har det.
const ENTITIES = {
  cases: { root: "cases", fields: FIELDS.case, orderBy: UPDATED_DESC, byId: "caseById" },
  debtors: { root: "debtors", fields: FIELDS.debtor },
  hours: { root: "hours", fields: FIELDS.hours },
  materials: { root: "materials", fields: FIELDS.material },
  invoices: { root: "debtorInvoices", fields: FIELDS.invoice, byId: "debtorInvoiceById" },
  users: { root: "users", fields: FIELDS.user },
  departments: { root: "departments", fields: FIELDS.department },
  calendarEvents: { root: "calendarEvents", fields: FIELDS.calendarEvent },
} as const;

type Entity = keyof typeof ENTITIES;

export function listQuery(entity: Entity): string {
  const { root, fields, ...rest } = ENTITIES[entity];
  const orderBy = "orderBy" in rest ? `, ${rest.orderBy}` : "";
  return `query List_${root}($cursor: String, $limit: Int) { ${root}(pagination: {cursor: $cursor, limit: $limit}${orderBy}) { items { ${fields} } nextCursor } }`;
}

function byIdQuery(entity: "cases" | "invoices"): string {
  const { byId, fields } = ENTITIES[entity];
  return `query ${byId}($id: Int!) { ${byId}(id: $id) { ${fields} } }`;
}

// --- Klienten ---

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: { message?: string; extensions?: { code?: string } }[];
}

export interface ClientOptions {
  // Kan udskiftes i tests, så retries ikke venter rigtigt.
  sleep?: (ms: number) => Promise<void>;
}

export function ordrestyringHeaders(apiToken: string): Record<string, string> {
  return { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json", Accept: "application/json" };
}

// Retry-After er sekunder eller en HTTP-dato; uden header bruges eksponentiel backoff (1, 2, 4 s).
export function retryDelayMs(header: string | null, attempt: number, now = Date.now()): number {
  const fallback = 1000 * 2 ** attempt;
  if (!header) return fallback;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_WAIT_MS) : fallback;
}

// GraphQL-fejl med en auth-kode oversættes til 401/403, så de håndteres som HTTP-fejlene.
function graphqlError(errors: NonNullable<GraphQLResponse<unknown>["errors"]>): OrdrestyringApiError {
  const codes = errors.map((e) => e.extensions?.code);
  const status = codes.includes("UNAUTHENTICATED") ? 401 : codes.includes("FORBIDDEN") ? 403 : codes.includes("NOT_FOUND") ? 404 : 200;
  const message = errors.map((e) => e.message).filter(Boolean).join("; ") || "Ukendt GraphQL-fejl";
  return new OrdrestyringApiError(status, message.slice(0, 500));
}

export class OrdrestyringClient implements OrdrestyringApi {
  readonly demo = false;
  readonly #apiToken: string;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(apiToken: string, { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: ClientOptions = {}) {
    this.#apiToken = apiToken;
    this.#sleep = sleep;
  }

  get headers(): Record<string, string> {
    return ordrestyringHeaders(this.#apiToken);
  }

  private async query<T>(queryStr: string, variables?: Record<string, unknown>): Promise<T> {
    const body = JSON.stringify({ query: queryStr, variables: variables ?? {} });
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(ORDRESTYRING_GRAPHQL, { method: "POST", headers: this.headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if ((response.status === 429 || response.status === 503) && attempt < MAX_RETRIES) {
        await this.#sleep(retryDelayMs(response.headers.get("retry-after"), attempt));
        continue;
      }
      const text = await response.text().catch(() => "");
      let parsed: GraphQLResponse<T> | undefined;
      try {
        parsed = text ? (JSON.parse(text) as GraphQLResponse<T>) : undefined;
      } catch {
        // Ikke JSON: teksten bruges i fejlbeskeden.
      }
      if (parsed?.errors?.length) throw graphqlError(parsed.errors);
      if (!response.ok) throw new OrdrestyringApiError(response.status, text.trim().slice(0, 500) || response.statusText || `HTTP ${response.status}`);
      if (!parsed?.data) throw new OrdrestyringApiError(response.status, "Svaret fra Ordrestyring indeholdt ingen data");
      return parsed.data;
    }
  }

  // Følger nextCursor, til der ikke er flere sider (højst MAX_PAGES).
  async queryAll<T>(queryStr: string, variables: Record<string, unknown>, extractItems: (data: unknown) => T[], extractCursor: (data: unknown) => string | null | undefined): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: unknown = await this.query<unknown>(queryStr, { ...variables, cursor, limit: PAGE_LIMIT });
      items.push(...extractItems(data));
      cursor = extractCursor(data) ?? null;
      if (!cursor) break;
    }
    return items;
  }

  private list<T>(entity: Entity): Promise<T[]> {
    const { root } = ENTITIES[entity];
    const page = (data: unknown) => (data as Record<string, Page<T> | undefined>)[root];
    return this.queryAll<T>(listQuery(entity), {}, (data) => page(data)?.items ?? [], (data) => page(data)?.nextCursor);
  }

  private async byId<T>(entity: "cases" | "invoices", id: number): Promise<T | null> {
    const data = await this.query<Record<string, T | null>>(byIdQuery(entity), { id });
    return data[ENTITIES[entity].byId] ?? null;
  }

  // Billigste kald, der viser at tokenet virker (bruges, før forbindelsen gemmes).
  async verify(): Promise<void> {
    await this.query(listQuery("cases"), { cursor: null, limit: 1 });
  }

  cases = () => this.list<OrdrestyringCase>("cases");
  caseById = (id: number) => this.byId<OrdrestyringCase>("cases", id);
  debtors = () => this.list<OrdrestyringDebtor>("debtors");
  hours = () => this.list<OrdrestyringHours>("hours");
  materials = () => this.list<OrdrestyringMaterial>("materials");
  invoices = () => this.list<OrdrestyringInvoice>("invoices");
  invoiceById = (id: number) => this.byId<OrdrestyringInvoice>("invoices", id);
  users = () => this.list<OrdrestyringUser>("users");
  departments = () => this.list<OrdrestyringDepartment>("departments");
  calendarEvents = () => this.list<OrdrestyringCalendarEvent>("calendarEvents");
}
