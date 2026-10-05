import { personalConnectorBlocked } from "../../db/users.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { createEconomicClient, getEconomicTokens, MAX_PAGE_SIZE } from "./auth.js";

// Overblikket hentes før første svar; e-conomic må ikke kunne holde chatten hen længere end dette.
const OVERVIEW_TIMEOUT_MS = 5_000;
const MAX_CUSTOMERS = 10;

interface OverdueInvoice {
  dueDate?: string;
  remainderInBaseCurrency?: number;
  customer: { customerNumber: number };
  recipient?: { name?: string };
}

interface UnpaidTotals {
  invoiceCount?: number;
  grossRemainderInBaseCurrency?: number;
}

const amount = (value: number) =>
  new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

const dateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE });

// Hele dage mellem forfaldsdatoen og i dag (dansk tid), uden at tidszoner flytter datoen.
export function daysOverdue(dueDate: string): number {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());
  return Math.round((Date.parse(today) - Date.parse(dueDate)) / 86_400_000);
}

function buildOverview(overdue: OverdueInvoice[], overdueCount: number, unpaid: UnpaidTotals): string {
  const overdueSum = overdue.reduce((sum, i) => sum + (i.remainderInBaseCurrency ?? 0), 0);
  // Over én side forfaldne fakturaer er summen kun for de hentede; det skal AI'en vide.
  const partial = overdueCount > overdue.length;
  const notOverdue = Math.max(0, (unpaid.grossRemainderInBaseCurrency ?? 0) - overdueSum);
  const fetchedAt = new Intl.DateTimeFormat("da-DK", { dateStyle: "short", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE }).format(new Date());

  const lines = [
    `[E-CONOMIC OVERBLIK – hentet ${fetchedAt}]`,
    `Forfaldne fakturaer: ${overdueCount} stk. for i alt ${partial ? "mindst " : ""}${amount(overdueSum)} DKK`,
  ];
  if (!partial) lines.push(`Samlet udestående (ikke forfaldet endnu): ${amount(notOverdue)} DKK`);

  const oldest = overdue
    .map((i) => i.dueDate)
    .filter((d): d is string => !!d)
    .sort()[0];
  if (oldest) lines.push(`Ældste forfaldne faktura: ${dateFormat.format(new Date(`${oldest}T12:00:00`))} (${daysOverdue(oldest)} dage over forfald)`);

  if (overdue.length > 0) {
    const byCustomer = new Map<number, { name: string; count: number; sum: number }>();
    for (const invoice of overdue) {
      const key = invoice.customer.customerNumber;
      const entry = byCustomer.get(key) ?? { name: invoice.recipient?.name || `Kunde ${key}`, count: 0, sum: 0 };
      entry.count += 1;
      entry.sum += invoice.remainderInBaseCurrency ?? 0;
      byCustomer.set(key, entry);
    }
    const customers = [...byCustomer.values()].sort((a, b) => b.sum - a.sum);
    lines.push("", "Kunder med forfaldne fakturaer:", "");
    for (const c of customers.slice(0, MAX_CUSTOMERS)) {
      lines.push(`${c.name}: ${c.count} ${c.count === 1 ? "faktura" : "fakturaer"}, ${amount(c.sum)} DKK`);
    }
    if (customers.length > MAX_CUSTOMERS) lines.push(`… og ${customers.length - MAX_CUSTOMERS} kunder mere (se list_overdue_invoices).`);
  }

  lines.push(
    "",
    "Brug dette til at give brugeren et proaktivt overblik hvis deres besked er en hilsen eller et åbent spørgsmål. " +
      "Hvis de spørger om noget specifikt, svar på det men nævn kort overblikket hvis det er relevant. " +
      "Tallene er fra samtalens start; brug e-conomic-tools for opdaterede eller detaljerede tal.",
  );
  return lines.join("\n");
}

async function fetchOverview(userId: string): Promise<string | null> {
  if (await personalConnectorBlocked(userId, "economic")) return null;
  const tokens = await getEconomicTokens(userId);
  if (!tokens) return null;

  const client = createEconomicClient(tokens);
  const [overdue, unpaid] = await Promise.all([
    client.getPage<OverdueInvoice>("/invoices/overdue", { pagesize: MAX_PAGE_SIZE, sort: "date" }),
    client.get<UnpaidTotals>("/invoices/totals/booked/unpaid"),
  ]);
  return buildOverview(overdue.collection, overdue.pagination.results, unpaid);
}

// Sammendrag til systemprompten, eller null hvis brugeren ikke har e-conomic. Fejler aldrig: chatten skal virke uden.
export async function getEconomicOverview(userId: string): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fetchOverview(userId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout efter ${OVERVIEW_TIMEOUT_MS} ms`)), OVERVIEW_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.error("Kunne ikke hente e-conomic-overblik:", err instanceof Error ? err.message : err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
