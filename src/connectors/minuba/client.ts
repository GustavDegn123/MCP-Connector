import { defaultSleep, retryDelayMs } from "../../lib/listing.js";
import {
  MinubaApiError,
  type MinubaActivity,
  type MinubaApi,
  type MinubaBudgetLine,
  type MinubaBudgetLineType,
  type MinubaCalculationLine,
  type MinubaCustomer,
  type MinubaDepartment,
  type MinubaExpenseLine,
  type MinubaInvoice,
  type MinubaOrder,
  type MinubaSupplierInvoice,
  type MinubaTimesheetEntry,
  type MinubaUser,
} from "./types.js";

// REST-klient mod Minubas API v1 (app.minuba.dk/api). Alle kald sender to nøgler: ApiKey (integrationens nøgle fra Minuba)
// og AuthKey (brugerens nøgle fra Administration → Brugere → Udvidede indstillinger). Lister pagineres med offset/limit, og
// listAll henter side for side, til en side er kortere end limit eller total er nået. Ved 429/503 ventes Retry-After.
//
// Stier, query-parametre og svarformatet er vores bud ud fra API-dokumentationen; de står samlet i PATHS, PAGE_PARAMS og
// pageOf herunder, så de kan rettes ét sted.

export const MINUBA_API = "https://app.minuba.dk/api/";
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_LIMIT = 100;
// Stopklods, så en fejl i pagineringen aldrig giver en uendelig løkke (50 × 100 = 5.000 rækker).
const MAX_PAGES = 50;
const MAX_RETRIES = 3;

// --- Stier ---

export const PATHS = {
  orders: "Order",
  order: (id: number) => `Order/${id}`,
  clients: "Client",
  timesheetEntries: "TimesheetEntry",
  expenseLines: "ExpenseLine",
  invoices: "Invoice",
  invoice: (id: number) => `Invoice/${id}`,
  activities: "Activity",
  calculationLines: "CalculationLine",
  budgetLines: "BudgetLine",
  budgetLineTypes: "BudgetLineType",
  users: "User",
  departments: "Department",
  supplierInvoices: "SupplierInvoice",
} as const;

const PAGE_PARAMS = { offset: "offset", limit: "limit" } as const;

type Params = Record<string, string | number | boolean | undefined>;

// En side er enten en ren liste eller et objekt med listen og evt. det samlede antal.
export function pageOf<T>(body: unknown): { items: T[]; total: number | null } {
  if (Array.isArray(body)) return { items: body as T[], total: null };
  if (!body || typeof body !== "object") return { items: [], total: null };
  const record = body as Record<string, unknown>;
  const list = ["items", "data", "results", "list"].map((key) => record[key]).find(Array.isArray) as T[] | undefined;
  const total = ["total", "totalCount", "count"].map((key) => record[key]).find((v): v is number => typeof v === "number");
  return { items: list ?? [], total: total ?? null };
}

// Fejlsvar kan være { message }, ProblemDetails ({ title, detail, errors }) eller ren tekst.
function errorText(text: string, fallback: string): string {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const main = [body.message, body.Message, body.title, body.detail].find((v): v is string => typeof v === "string" && v.length > 0);
    if (main) return main.slice(0, 500);
  } catch {
    // Ikke JSON: teksten bruges som den er.
  }
  return text.trim().slice(0, 500) || fallback;
}

export function minubaHeaders(apiKey: string, authKey: string): Record<string, string> {
  return { ApiKey: apiKey, AuthKey: authKey, "Content-Type": "application/json", Accept: "application/json" };
}

export interface ClientOptions {
  // Kan udskiftes i tests, så retries ikke venter rigtigt.
  sleep?: (ms: number) => Promise<void>;
}

export class MinubaClient implements MinubaApi {
  readonly demo = false;
  readonly #apiKey: string;
  readonly #authKey: string;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(apiKey: string, authKey: string, { sleep = defaultSleep }: ClientOptions = {}) {
    this.#apiKey = apiKey;
    this.#authKey = authKey;
    this.#sleep = sleep;
  }

  get headers(): Record<string, string> {
    return minubaHeaders(this.#apiKey, this.#authKey);
  }

  private async request<T>(method: string, path: string, body?: unknown, params: Params = {}): Promise<T> {
    const url = new URL(path, MINUBA_API);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, { method, headers: this.headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if ((response.status === 429 || response.status === 503) && attempt < MAX_RETRIES) {
        await this.#sleep(retryDelayMs(response.headers.get("retry-after"), attempt));
        continue;
      }
      const text = await response.text().catch(() => "");
      if (!response.ok) throw new MinubaApiError(response.status, errorText(text, response.statusText || `HTTP ${response.status}`));
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  // Henter side for side med offset/limit (højst MAX_PAGES).
  async listAll<T>(path: string, params: Params = {}): Promise<T[]> {
    const items: T[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { items: batch, total } = pageOf<T>(await this.request<unknown>("GET", path, undefined, { ...params, [PAGE_PARAMS.offset]: items.length, [PAGE_PARAMS.limit]: PAGE_LIMIT }));
      items.push(...batch);
      if (batch.length < PAGE_LIMIT || (total !== null && items.length >= total)) break;
    }
    return items;
  }

  // 404 betyder, at rækken ikke findes.
  private async byId<T>(path: string): Promise<T | null> {
    try {
      return (await this.request<T>("GET", path)) ?? null;
    } catch (err) {
      if (err instanceof MinubaApiError && err.status === 404) return null;
      throw err;
    }
  }

  // Billigste kald, der viser at nøglerne virker (bruges, før forbindelsen gemmes).
  async verify(): Promise<void> {
    await this.request("GET", PATHS.orders, undefined, { [PAGE_PARAMS.offset]: 0, [PAGE_PARAMS.limit]: 1 });
  }

  orders = () => this.listAll<MinubaOrder>(PATHS.orders);
  orderById = (id: number) => this.byId<MinubaOrder>(PATHS.order(id));
  customers = () => this.listAll<MinubaCustomer>(PATHS.clients);
  timesheetEntries = () => this.listAll<MinubaTimesheetEntry>(PATHS.timesheetEntries);
  expenseLines = () => this.listAll<MinubaExpenseLine>(PATHS.expenseLines);
  invoices = () => this.listAll<MinubaInvoice>(PATHS.invoices);
  invoiceById = (id: number) => this.byId<MinubaInvoice>(PATHS.invoice(id));
  activities = () => this.listAll<MinubaActivity>(PATHS.activities);
  calculationLines = () => this.listAll<MinubaCalculationLine>(PATHS.calculationLines);
  budgetLines = () => this.listAll<MinubaBudgetLine>(PATHS.budgetLines);
  budgetLineTypes = () => this.listAll<MinubaBudgetLineType>(PATHS.budgetLineTypes);
  users = () => this.listAll<MinubaUser>(PATHS.users);
  departments = () => this.listAll<MinubaDepartment>(PATHS.departments);
  supplierInvoices = () => this.listAll<MinubaSupplierInvoice>(PATHS.supplierInvoices);
}
