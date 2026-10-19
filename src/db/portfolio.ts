import { supabase } from "./supabase.js";

// Porteføljedata (properties, leases, property_financials, debt; oprettes af supabase/013_portfolio.sql).
// Én kilde til nøgletal for rapporter, chat-tools og præsentationer, så tallene altid stemmer på tværs af modulerne.
// Serveren bruger service-nøglen, så ejerskab tjekkes her: alle opslag filtrerer på org_id.
// Beløb gemmes i ejendommens valuta; nøgletal på tværs af ejendomme regnes i DKK.

export type Country = "DK" | "SE" | "DE";
export type Currency = "DKK" | "SEK" | "EUR";
export type PropertyType = "kontor" | "bolig" | "retail" | "logistik";

// Faste kurser til demoen (DKK pr. enhed). Skal erstattes af dagskurser, hvis porteføljen bruges til rigtig rapportering.
export const FX_TO_DKK: Record<Currency, number> = { DKK: 1, SEK: 0.68, EUR: 7.46 };

export interface Property {
  id: string;
  name: string;
  address: string;
  city: string;
  country: Country;
  currency: Currency;
  propertyType: PropertyType;
  areaSqm: number;
  marketValue: number;
  acquisitionDate: string | null;
}

export interface Lease {
  id: string;
  propertyId: string;
  tenantName: string;
  leasedSqm: number;
  annualRent: number;
  leaseStart: string;
  // null = løbende lejemål (boliger)
  leaseEnd: string | null;
}

export interface QuarterFinancials {
  propertyId: string;
  quarter: string;
  rentalIncome: number;
  operatingExpenses: number;
}

export interface Debt {
  id: string;
  propertyId: string;
  lender: string;
  principal: number;
  // procent p.a.
  interestRate: number;
  maturityDate: string | null;
}

// Alle beløb i DKK; andele som tal mellem 0 og 1 (occupancy 0.92 = 92 %).
export interface Kpis {
  marketValue: number;
  areaSqm: number;
  leasedSqm: number;
  occupancy: number;
  annualRent: number;
  // Annualiseret NOI over de seneste (op til 4) kvartaler i noiQuarters.
  noi: number;
  noiQuarters: string[];
  quarterlyNoi: { quarter: string; noi: number }[];
  // Lejevægtet restløbetid i år på tidsbegrænsede lejemål; null hvis der ingen er.
  wault: number | null;
  debt: number;
  annualInterest: number;
  ltv: number | null;
  icr: number | null;
}

export interface PropertyKpis extends Kpis {
  property: Property;
}

export interface PortfolioKpis extends Kpis {
  propertyCount: number;
  asOf: string;
  properties: PropertyKpis[];
}

export interface PropertyDetails {
  property: Property;
  leases: Lease[];
  financials: QuarterFinancials[];
  debt: Debt[];
  kpis: Kpis;
}

const PROPERTY_COLUMNS = "id, name, address, city, country, currency, property_type, area_sqm, market_value, acquisition_date";
const LEASE_COLUMNS = "id, property_id, tenant_name, leased_sqm, annual_rent, lease_start, lease_end";
const FINANCIAL_COLUMNS = "property_id, quarter, rental_income, operating_expenses";
const DEBT_COLUMNS = "id, property_id, lender, principal, interest_rate, maturity_date";

// numeric kan komme som streng fra PostgREST, så alt tal-agtigt går gennem Number().
function toProperty(row: any): Property {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    city: row.city,
    country: row.country,
    currency: row.currency,
    propertyType: row.property_type,
    areaSqm: Number(row.area_sqm),
    marketValue: Number(row.market_value),
    acquisitionDate: row.acquisition_date,
  };
}

function toLease(row: any): Lease {
  return {
    id: row.id,
    propertyId: row.property_id,
    tenantName: row.tenant_name,
    leasedSqm: Number(row.leased_sqm),
    annualRent: Number(row.annual_rent),
    leaseStart: row.lease_start,
    leaseEnd: row.lease_end,
  };
}

function toFinancials(row: any): QuarterFinancials {
  return {
    propertyId: row.property_id,
    quarter: row.quarter,
    rentalIncome: Number(row.rental_income),
    operatingExpenses: Number(row.operating_expenses),
  };
}

function toDebt(row: any): Debt {
  return {
    id: row.id,
    propertyId: row.property_id,
    lender: row.lender,
    principal: Number(row.principal),
    interestRate: Number(row.interest_rate),
    maturityDate: row.maturity_date,
  };
}

// --- Opslag ---

export async function getProperties(orgId: string): Promise<Property[]> {
  const { data, error } = await supabase().from("properties").select(PROPERTY_COLUMNS).eq("org_id", orgId).order("name");
  if (error) throw new Error(`Kunne ikke hente ejendomme: ${error.message}`);
  return (data ?? []).map(toProperty);
}

// Om orgen har porteføljedata; porteføljetools vises kun for orgs, der har. Caches kort, da den spørges ved hver chat- og MCP-request.
const HAS_PORTFOLIO_TTL_MS = 60_000;
const hasPortfolioCache = new Map<string, { value: boolean; expires: number }>();

export async function orgHasPortfolio(orgId: string | null | undefined): Promise<boolean> {
  if (!orgId) return false;
  const cached = hasPortfolioCache.get(orgId);
  if (cached && cached.expires > Date.now()) return cached.value;
  const { count, error } = await supabase().from("properties").select("id", { count: "exact", head: true }).eq("org_id", orgId);
  if (error) throw new Error(`Kunne ikke tjekke porteføljedata: ${error.message}`);
  const value = (count ?? 0) > 0;
  hasPortfolioCache.set(orgId, { value, expires: Date.now() + HAS_PORTFOLIO_TTL_MS });
  return value;
}

async function getRelated(propertyIds: string[]): Promise<{ leases: Lease[]; financials: QuarterFinancials[]; debt: Debt[] }> {
  if (!propertyIds.length) return { leases: [], financials: [], debt: [] };
  const [leases, financials, debt] = await Promise.all([
    supabase().from("leases").select(LEASE_COLUMNS).in("property_id", propertyIds).order("annual_rent", { ascending: false }),
    supabase().from("property_financials").select(FINANCIAL_COLUMNS).in("property_id", propertyIds).order("quarter"),
    supabase().from("debt").select(DEBT_COLUMNS).in("property_id", propertyIds),
  ]);
  const error = leases.error ?? financials.error ?? debt.error;
  if (error) throw new Error(`Kunne ikke hente porteføljedata: ${error.message}`);
  return {
    leases: (leases.data ?? []).map(toLease),
    financials: (financials.data ?? []).map(toFinancials),
    debt: (debt.data ?? []).map(toDebt),
  };
}

export interface Portfolio {
  properties: Property[];
  leases: Lease[];
  financials: QuarterFinancials[];
  debt: Debt[];
}

// Alle orgens porteføljedata i fire forespørgsler.
export async function getPortfolio(orgId: string): Promise<Portfolio> {
  const properties = await getProperties(orgId);
  return { properties, ...(await getRelated(properties.map((p) => p.id))) };
}

export async function getPortfolioKPIs(orgId: string, asOf: Date = new Date()): Promise<PortfolioKpis> {
  const { properties, leases, financials, debt } = await getPortfolio(orgId);
  return computePortfolioKpis(properties, leases, financials, debt, asOf);
}

// Null, hvis ejendommen ikke findes eller tilhører en anden organisation.
export async function getPropertyDetails(propertyId: string, orgId: string, asOf: Date = new Date()): Promise<PropertyDetails | null> {
  const { data, error } = await supabase().from("properties").select(PROPERTY_COLUMNS).eq("id", propertyId).eq("org_id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente ejendommen: ${error.message}`);
  if (!data) return null;
  const property = toProperty(data);
  const { leases, financials, debt } = await getRelated([property.id]);
  const quarters = latestQuarters(financials);
  return { property, leases, financials, debt, kpis: computeKpis([property], leases, financials, debt, quarters, asOf) };
}

// --- Beregning (ren funktion, så den kan genbruges og testes uden database) ---

const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;
const NOI_WINDOW = 4;

// De seneste op til 4 kvartaler med tal; "2026-Q3" sorterer korrekt som tekst.
function latestQuarters(financials: QuarterFinancials[]): string[] {
  return [...new Set(financials.map((f) => f.quarter))].sort().slice(-NOI_WINDOW);
}

function isActive(lease: Lease, asOf: Date): boolean {
  return new Date(lease.leaseStart) <= asOf && (lease.leaseEnd === null || new Date(lease.leaseEnd) >= asOf);
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

function computeKpis(properties: Property[], leases: Lease[], financials: QuarterFinancials[], debt: Debt[], quarters: string[], asOf: Date): Kpis {
  const fx = new Map(properties.map((p) => [p.id, FX_TO_DKK[p.currency]]));
  const dkk = (propertyId: string, amount: number) => amount * (fx.get(propertyId) ?? 1);

  const active = leases.filter((l) => fx.has(l.propertyId) && isActive(l, asOf));
  const areaSqm = properties.reduce((sum, p) => sum + p.areaSqm, 0);
  const leasedSqm = active.reduce((sum, l) => sum + l.leasedSqm, 0);
  const annualRent = active.reduce((sum, l) => sum + dkk(l.propertyId, l.annualRent), 0);

  const quarterlyNoi = quarters.map((quarter) => ({
    quarter,
    noi: financials
      .filter((f) => f.quarter === quarter && fx.has(f.propertyId))
      .reduce((sum, f) => sum + dkk(f.propertyId, f.rentalIncome - f.operatingExpenses), 0),
  }));
  const noi = quarters.length ? (quarterlyNoi.reduce((sum, q) => sum + q.noi, 0) * 4) / quarters.length : 0;

  let weightedYears = 0;
  let termRent = 0;
  for (const lease of active) {
    if (lease.leaseEnd === null) continue;
    const rent = dkk(lease.propertyId, lease.annualRent);
    weightedYears += rent * ((new Date(lease.leaseEnd).getTime() - asOf.getTime()) / MS_PER_YEAR);
    termRent += rent;
  }

  const loans = debt.filter((d) => fx.has(d.propertyId));
  const debtTotal = loans.reduce((sum, d) => sum + dkk(d.propertyId, d.principal), 0);
  const annualInterest = loans.reduce((sum, d) => sum + dkk(d.propertyId, (d.principal * d.interestRate) / 100), 0);
  const marketValue = properties.reduce((sum, p) => sum + dkk(p.id, p.marketValue), 0);

  return {
    marketValue,
    areaSqm,
    leasedSqm,
    occupancy: ratio(leasedSqm, areaSqm) ?? 0,
    annualRent,
    noi,
    noiQuarters: quarters,
    quarterlyNoi,
    wault: ratio(weightedYears, termRent),
    debt: debtTotal,
    annualInterest,
    ltv: ratio(debtTotal, marketValue),
    icr: ratio(noi, annualInterest),
  };
}

export function computePortfolioKpis(properties: Property[], leases: Lease[], financials: QuarterFinancials[], debt: Debt[], asOf: Date = new Date()): PortfolioKpis {
  // Samme kvartaler for alle ejendomme, så summen af ejendommenes NOI er porteføljens NOI.
  const quarters = latestQuarters(financials);
  const byProperty = (id: string) => ({
    leases: leases.filter((l) => l.propertyId === id),
    financials: financials.filter((f) => f.propertyId === id),
    debt: debt.filter((d) => d.propertyId === id),
  });
  return {
    ...computeKpis(properties, leases, financials, debt, quarters, asOf),
    propertyCount: properties.length,
    asOf: asOf.toISOString().slice(0, 10),
    properties: properties.map((property) => {
      const r = byProperty(property.id);
      return { property, ...computeKpis([property], r.leases, r.financials, r.debt, quarters, asOf) };
    }),
  };
}
