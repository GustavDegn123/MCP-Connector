import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { orNotFound, type ResightsClient } from "./client.js";
import { withResightsClient } from "./auth.js";
import { municipalityCode, municipalityName } from "./municipalities.js";
import type {
  AutocompleteResult,
  BooleanQuery,
  CVRCompany,
  CadastreAutocompleteResult,
  EJFOther,
  EJFPerson,
  ESPage,
  EnergyLabel,
  Portfolio,
  PropertyDocument,
  PropertyOverview,
  PropertyOwner,
  QueryClause,
  Range,
  RentalObservation,
  Tingbogsattest,
  TinglysningSearchResult,
  Transaction,
} from "./types.js";

// --- Schemas ---

const bfeNumber = z.number().int().positive().describe("BFE-nummer (Bestemt Fast Ejendom), fx fra search_properties");
const cvrNumber = z.string().trim().regex(/^\d{8}$/, "CVR-nummer skal være 8 cifre").describe("CVR-nummer (8 cifre)");
const limit = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).default(fallback).describe(`Antal resultater (max ${max})`);
const offset = z.number().int().min(0).max(10_000).default(0).describe("Antal resultater der springes over (0 = første side)");
const cursor = z.string().max(2000).optional().describe("nextPage fra forrige svar, for at hente næste side");
const municipality = z.string().trim().min(1).max(50).describe("Kommunenavn (fx 'København', 'Aarhus') eller 3-cifret kommunekode (fx 101)");
const isoDate = z.iso.date();

const ASSET_TYPES = [
  "RESIDENTIAL", "OFFICE", "RETAIL", "INDUSTRY_LOGISTICS", "LOGISTICS", "MANUFACTURING", "HOTEL", "AGRICULTURE",
  "EMPTY_LAND", "PARKING", "PUBLIC", "EDUCATION", "LEISURE", "LEISURE_CULTURE", "COMMERCIAL", "WINDMILL", "UNKNOWN",
] as const;

export const searchPropertiesSchema = z.object({
  query: z.string().trim().min(2).max(200).describe("Adresse (fx 'Nørrebrogade 1, 2200') eller matrikel (fx '6059 Udenbys Klædebo Kvarter')"),
  limit: limit(25, 10),
});

export const bfeSchema = z.object({ bfeNumber });

export const propertyTransactionsSchema = z.object({ bfeNumber, limit: limit(50, 20) });

export const propertyMortgagesSchema = z.object({
  bfeNumber,
  maxServitutter: z.number().int().min(0).max(200).default(30).describe("Max antal servitutter der vises (de ældste kommer først)"),
});

export const searchCompaniesSchema = z.object({
  query: z.string().trim().min(2).max(200).describe("Virksomhedsnavn (delvist navn virker) eller CVR-nummer"),
  limit: limit(25, 10),
  offset,
});

export const cvrSchema = z.object({ cvr: cvrNumber });

export const companyPropertiesSchema = z.object({ cvr: cvrNumber, limit: limit(100, 25), page: cursor });

export const companyRolesSchema = z.object({
  cvr: cvrNumber,
  includeHistoric: z.boolean().default(false).describe("Medtag fratrådte roller"),
});

export const searchTransactionsSchema = z.object({
  minPrice: z.number().min(0).optional().describe("Minimumspris i kr."),
  maxPrice: z.number().min(0).optional().describe("Maksimumspris i kr."),
  segment: z.array(z.enum(ASSET_TYPES)).max(10).optional().describe("Segment/aktivtype, fx ['OFFICE'] eller ['RESIDENTIAL','RETAIL']"),
  municipality: municipality.optional(),
  from: isoDate.optional().describe("Handelsdato fra (YYYY-MM-DD)"),
  to: isoDate.optional().describe("Handelsdato til (YYYY-MM-DD)"),
  tradeType: z.enum(["COMMERCIAL", "NON_COMMERCIAL"]).optional().describe("COMMERCIAL = erhvervshandler, NON_COMMERCIAL = private boligsalg; udelad for begge"),
  limit: limit(50, 20),
  page: cursor,
});

export const getTransactionSchema = z.object({
  id: z.string().trim().uuid().describe("Handlens id fra search_transactions eller get_property_transactions"),
});

export const searchOwnersSchema = z.object({
  name: z.string().trim().min(2).max(200).describe("Ejerens navn (person, dødsbo, udenlandsk ejer m.fl.)"),
  limit: limit(25, 10),
});

export const getOwnerSchema = z.object({
  id: z.string().trim().uuid().describe("Ejer-id fra search_owners eller get_property_owners"),
  limit: limit(100, 25),
});

export const searchRentalSchema = z.object({
  municipality: municipality.optional(),
  segment: z.string().trim().toUpperCase().max(40).optional().describe("Lejemålskategori, fx 'RESIDENTIAL' (bolig) eller 'COMMERCIAL' (erhverv)"),
  rentalType: z.string().trim().toUpperCase().max(40).optional().describe("Lejemålstype, fx 'APARTMENT', 'HOUSE', 'OFFICE', 'RETAIL'"),
  minArea: z.number().min(0).optional().describe("Mindste areal i m²"),
  maxArea: z.number().min(0).optional().describe("Største areal i m²"),
  limit: limit(50, 20),
  page: cursor,
});

export const searchConstructionSchema = z.object({
  municipality,
  status: z.enum(["projected", "under_construction", "all"]).default("all")
    .describe("projected = projekteret i BBR, under_construction = under opførelse, all = begge"),
  limit: limit(50, 25),
  page: cursor,
});

export const areaStatisticsSchema = z.object({
  municipalityCode: municipality,
  from: isoDate.optional().describe("Periode fra (YYYY-MM-DD); standard er 12 måneder tilbage"),
  to: isoDate.optional().describe("Periode til (YYYY-MM-DD); standard er i dag"),
  tradeType: z.enum(["COMMERCIAL", "NON_COMMERCIAL"]).optional().describe("Kun erhvervshandler eller kun private boligsalg; udelad for begge"),
});

// --- Formatering: priser i kr., arealer i m², datoer som "d. MMM YYYY" ---

const integer = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", timeZone: DEFAULT_TIME_ZONE });

const kr = (value: number | null | undefined) => (value == null ? undefined : `${integer.format(value)} kr.`);
// 0 m² betyder "ikke relevant" (fx grundareal på en ejerlejlighed) og udelades.
const m2 = (value: number | null | undefined) => (value ? `${integer.format(value)} m²` : undefined);
const pct = (value: number | null | undefined) => (value == null ? undefined : `${decimal.format(value * 100)} %`);
const date = (iso: string | null | undefined) => (iso ? dateFormat.format(new Date(iso)) : undefined);
const rangeValue = (range: Range | number | null | undefined) => (typeof range === "number" ? range : range?.value ?? undefined);

// null-felter udelades, så svaret kun indeholder det, der faktisk er data for.
function json(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (v === null ? undefined : v), 2);
}

// Resights sender altid et cursor-token; det vises kun, når der faktisk er flere resultater.
function esPaged<T>(page: ESPage<unknown>, items: T[], extra: Record<string, unknown> = {}) {
  const nextPage = page.total > page.results.length ? page.next_page ?? undefined : undefined;
  return { total: page.total, shown: items.length, nextPage, ...extra, items };
}

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());

function yearsAgo(years: number): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  return new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(d);
}

// BBR-anvendelseskoder (byg021) for de almindeligste bygningstyper.
const BBR_USAGE: Record<number, string> = {
  110: "Stuehus til landbrugsejendom", 120: "Fritliggende enfamiliehus", 121: "Sammenbygget enfamiliehus",
  122: "Fritliggende enfamiliehus i tæt-lav bebyggelse", 130: "Række-, kæde- eller dobbelthus", 131: "Række-, kæde- og klyngehus",
  132: "Dobbelthus", 140: "Etagebolig", 150: "Kollegium", 160: "Boligbygning til døgninstitution", 185: "Anneks",
  190: "Anden bygning til helårsbeboelse", 211: "Stald til svin", 212: "Stald til kvæg, får mv.", 213: "Stald til fjerkræ",
  215: "Væksthus", 216: "Lade til foder og afgrøder", 217: "Maskinhus", 219: "Anden bygning til landbrug",
  221: "Industri med integreret produktionsapparat", 222: "Industri uden integreret produktionsapparat", 223: "Værksted",
  229: "Anden bygning til produktion", 231: "Bygning til energiproduktion", 232: "Bygning til energidistribution",
  233: "Bygning til vandforsyning", 234: "Bygning til affald og spildevand", 321: "Kontor", 322: "Detailhandel", 323: "Lager", 324: "Butikscenter",
  325: "Tankstation", 329: "Anden bygning til kontor, handel og lager", 331: "Hotel, kro eller konferencecenter",
  332: "Bygning til serviceerhverv", 411: "Biograf, teater eller koncertsted", 412: "Museum", 413: "Bibliotek",
  414: "Kirke eller anden religiøs bygning", 415: "Forsamlingshus", 419: "Anden bygning til kulturelle formål",
  421: "Grundskole", 422: "Universitet", 429: "Anden bygning til undervisning", 431: "Hospital", 432: "Hospice eller behandlingshjem",
  433: "Sundhedscenter eller lægehus", 441: "Daginstitution", 443: "Kaserne", 444: "Fængsel", 510: "Sommerhus",
  521: "Feriecenter", 523: "Campingplads", 531: "Klubhus til fritid og idræt", 532: "Svømmehal", 533: "Idrætshal",
  539: "Anden bygning til idræt", 540: "Kolonihavehus", 590: "Anden bygning til fritidsformål", 910: "Garage", 920: "Carport", 930: "Udhus", 999: "Ukendt",
};

const usageText = (code: number | null | undefined) => (code ? BBR_USAGE[code] ?? `BBR-anvendelseskode ${code}` : undefined);

// BBR-bygningsstatus: 2 = projekteret, 3 = under opførelse.
const BUILDING_STATUS: Record<number, string> = { 2: "Projekteret", 3: "Under opførelse", 6: "Opført", 7: "Gældende" };

// --- Fælles mapping ---

function transactionSummary(t: Transaction) {
  return {
    id: t.id,
    date: date(t.trade_date),
    title: t.title,
    price: kr(rangeValue(t.price)),
    priceQuality: t.price?.quality === "ESTIMATED" ? "Estimeret" : undefined,
    sqmPrice: t.sqm_price?.value ? `${integer.format(t.sqm_price.value)} kr./m²` : undefined,
    area: m2(rangeValue(t.area)),
    segment: t.asset_type,
    tradeType: t.trade_type,
    tradeMethod: t.trade_method,
    municipality: municipalityName(t.municipality_code),
    buyers: t.buyers?.map((b) => b.name).filter(Boolean),
    sellers: t.sellers?.map((s) => s.name).filter(Boolean),
    // Porteføljehandler kan omfatte hundredvis af ejendomme; get_transaction viser dem alle.
    properties: t.properties?.length ?? undefined,
    bfeNumbers: t.properties?.slice(0, 5).map((p) => p.bfe_number),
  };
}

function propertySummary(p: PropertyDocument) {
  const o = p.overview ?? {};
  const v = o.valuation;
  return {
    bfeNumber: p.bfe_number,
    address: o.description,
    type: o.sub_type ?? o.type,
    usage: usageText(o.primary_usage),
    constructionYear: o.construction_year,
    unitArea: m2(o.unit?.unit_area),
    buildingArea: m2(o.building?.byg038_area_building_total),
    landArea: m2(o.land?.land_area),
    propertyValue: kr(v?.property_value_new ?? v?.property_value_old),
  };
}

const PROPERTY_SOURCE = [
  "bfe_number",
  "overview.description",
  "overview.type",
  "overview.sub_type",
  "overview.primary_usage",
  "overview.construction_year",
  "overview.unit.unit_area",
  "overview.building.byg038_area_building_total",
  "overview.land.land_area",
  "overview.valuation.property_value_old",
  "overview.valuation.property_value_new",
];

function ownerSummary(o: PropertyOwner) {
  const share = o.actual_share != null ? pct(o.actual_share) : undefined;
  const since = date(o.effect_from);
  if (o.company) return { type: "Virksomhed", name: o.company.name, cvr: o.company.cvr_number, share, since };
  if (o.person) {
    const isProtected = o.person.name_and_address_protection === true;
    return { type: "Person", id: o.person.id, name: isProtected ? "Navne- og adressebeskyttet" : o.person.full_name ?? o.person.name, share, since };
  }
  return { type: "Anden ejer", id: o.other?.id, name: o.other?.name, share, since };
}

// --- Ejendomme ---

export async function searchProperties(client: ResightsClient, { query, limit }: z.output<typeof searchPropertiesSchema>): Promise<string> {
  // Matrikelnumre starter med cifre efterfulgt af ejerlavsnavn, fx "6059 Udenbys Klædebo Kvarter" eller "12a Valby".
  const looksLikeCadastre = /^\d+[a-zæøå]{0,3}\s+\D/i.test(query);
  // Autocomplete returnerer altid op til 20 hits og ignorerer size; vi skærer selv ned.
  const [addresses, cadastres] = await Promise.all([
    client.get<{ results: AutocompleteResult[] }>("/autocomplete", { query, types: "PROPERTY" }),
    looksLikeCadastre ? client.get<CadastreAutocompleteResult[]>("/autocomplete/cadastres", { query }) : undefined,
  ]);

  // Ejendomme uden adresse vises som "1 (Ejerlav, Sogn)" og er støj, når der søges på en adresse.
  const addressHits = addresses.results.filter((r) => looksLikeCadastre || !/^\d+\w*\s\(/.test(r.text));
  const items = [
    ...(cadastres ?? []).map((c) => ({ bfeNumber: c.bfe_number, match: "Matrikel", text: c.text })),
    ...addressHits.map((r) => ({ bfeNumber: Number(r.id), match: "Adresse", text: r.text })),
  ].slice(0, limit);
  if (items.length === 0) return `Ingen ejendomme fundet for "${query}". Prøv med postnummer, fx "Nørrebrogade 1, 2200".`;
  return json({
    shown: items.length,
    hint: /\d{4}/.test(query) ? undefined : "Samme adresse findes ofte i flere byer; tilføj postnummer eller by for at indsnævre.",
    items,
  });
}

export async function getProperty(client: ResightsClient, { bfeNumber }: z.output<typeof bfeSchema>): Promise<string> {
  const o = await orNotFound(client.get<PropertyOverview>(`/properties/${bfeNumber}/overview`));
  if (!o) return `Ingen ejendom fundet med BFE-nummer ${bfeNumber}.`;

  const v = o.valuation;
  return json({
    bfeNumber: o.bfe_number,
    address: o.description,
    type: o.type,
    subType: o.sub_type,
    usage: usageText(o.primary_usage),
    municipality: municipalityName(o.address?.municipality_code),
    esrNumbers: o.esr_numbers?.map((e) => e.esr_number),
    constructionYear: o.construction_year,
    rebuildingYear: o.rebuilding_year,
    zone: o.zone,
    cadastres: o.cadastres?.map((c) => ({ matrikel: `${c.cadastre_number}, ${c.land_lot_name}`, area: m2(c.registered_area) })),
    landArea: m2(o.land?.land_area),
    buildings: o.building && {
      count: o.building.count,
      totalArea: m2(o.building.byg038_area_building_total),
      residentialArea: m2(o.building.byg039_area_building_residential),
      commercialArea: m2(o.building.byg040_area_building_commercial),
    },
    units: o.unit && {
      count: o.unit.count,
      residential: o.unit.residential_units,
      commercial: o.unit.commercial_units,
      totalArea: m2(o.unit.unit_area),
      rooms: o.unit.enh031_number_rooms,
    },
    energyLabel: o.energy_label?.energy_label
      ? { label: o.energy_label.energy_label, status: o.energy_label.status, validTo: date(o.energy_label.valid_to) }
      : undefined,
    valuation: v && {
      current: v.year_old ? { year: v.year_old, propertyValue: kr(v.property_value_old), landValue: kr(v.land_value_old) } : undefined,
      new: v.year_new ? { year: v.year_new, propertyValue: kr(v.property_value_new), landValue: kr(v.land_value_new) } : undefined,
      preliminary: v.year_preliminary
        ? { year: v.year_preliminary, propertyValue: kr(v.property_value_preliminary), landValue: kr(v.land_value_preliminary) }
        : undefined,
    },
    propertyTax: o.tax && { current: kr(o.tax.tax_total_old), preliminary: kr(o.tax.tax_total_preliminary) },
    primaryOwner: o.primary_owner?.name,
    latestTrade: o.latest_trade && {
      date: date(o.latest_trade.trade_date),
      method: o.latest_trade.acquisition_method,
      price: kr(o.latest_trade.purchase_price_total),
    },
  });
}

async function transactionsForProperty(client: ResightsClient, bfeNumber: number, size: number) {
  return client.post<ESPage<Transaction>>(
    "/transactions/api",
    { query: { and: [{ field: "properties.bfe_number", value: [bfeNumber] }] }, sort: { field: "trade_date", order: "desc" } },
    { size },
  );
}

interface EJFTrade {
  sales_date: string | null;
  purchase_price_total: number | null;
  purchase_price_cash: number | null;
  owner_changes: { acquisition_method: string | null }[] | null;
}

export async function getPropertyTransactions(client: ResightsClient, { bfeNumber, limit }: z.output<typeof propertyTransactionsSchema>): Promise<string> {
  const page = await transactionsForProperty(client, bfeNumber, limit);
  if (page.total > 0) return json(esPaged(page, page.results.map(transactionSummary)));

  // Ikke alle ejerskifter er i handelsdatabasen (fx arv og ældre overdragelser); Ejerfortegnelsen har dem.
  const trades = await orNotFound(client.get<EJFTrade[]>(`/properties/${bfeNumber}/trades`));
  if (!trades?.length) return `Ingen handler fundet for BFE-nummer ${bfeNumber}.`;
  const items = trades
    .sort((a, b) => (b.sales_date ?? "").localeCompare(a.sales_date ?? ""))
    .slice(0, limit)
    .map((t) => ({
      date: date(t.sales_date),
      price: kr(t.purchase_price_total),
      cashPrice: t.purchase_price_cash !== t.purchase_price_total ? kr(t.purchase_price_cash) : undefined,
      method: t.owner_changes?.[0]?.acquisition_method,
    }));
  return json({ source: "Ejerfortegnelsen", total: trades.length, shown: items.length, items });
}

export async function getPropertyOwners(client: ResightsClient, { bfeNumber }: z.output<typeof bfeSchema>): Promise<string> {
  const [owners, history] = await Promise.all([
    orNotFound(client.get<PropertyOwner[]>(`/properties/${bfeNumber}/owners`)),
    transactionsForProperty(client, bfeNumber, 25),
  ]);
  if (!owners) return `Ingen ejendom fundet med BFE-nummer ${bfeNumber}.`;

  return json({
    bfeNumber,
    currentOwners: owners.filter((o) => o.status !== "HISTORISK").map(ownerSummary),
    // Historiske ejere udledes af handlerne: køberne er ejere fra handelsdatoen.
    ownershipHistory: history.results.map((t) => ({
      date: date(t.trade_date),
      buyers: t.buyers?.map((b) => b.name),
      sellers: t.sellers?.map((s) => s.name),
      price: kr(rangeValue(t.price)),
    })),
  });
}

export async function getPropertyEnergy(client: ResightsClient, { bfeNumber }: z.output<typeof bfeSchema>): Promise<string> {
  const data = await orNotFound(client.get<EnergyLabel[] | ESPage<EnergyLabel>>("/emo/energy", { bfe_number: bfeNumber, size: 20 }));
  const labels = Array.isArray(data) ? data : data?.results ?? [];
  if (labels.length === 0) return `Ingen energimærker fundet for BFE-nummer ${bfeNumber}.`;

  const items = labels
    .sort((a, b) => (b.valid_from ?? "").localeCompare(a.valid_from ?? ""))
    .map((l) => ({
      label: l.energy_label,
      status: l.status,
      validFrom: date(l.valid_from),
      validTo: date(l.valid_to),
      usage: l.energy_label_type_usage,
      basedOn: l.energy_label_based_on,
      heatSupply: l.heat_supply,
      buildingNumbers: l.building_number,
      constructionYear: l.construction_year?.[0],
      possibleLabelProfitable: l.overview?.possible_energy_label_all_profitable_proposals,
      possibleLabelAll: l.overview?.possible_energy_label_all_proposals,
      profitableInvestment: kr(l.overview?.total_profitable_investment),
      proposals: l.overview?.proposals?.map((p) => ({
        text: p.proposal_headline,
        investment: kr(p.investment),
        yearlySavings: kr(p.savings),
        profitable: p.profitable,
      })),
      energyConsultant: l.submitter_company_name,
      link: l.link,
    }));
  return json({ bfeNumber, count: items.length, items });
}

export async function getPropertyMortgages(client: ResightsClient, { bfeNumber, maxServitutter }: z.output<typeof propertyMortgagesSchema>): Promise<string> {
  const hits = await orNotFound(client.get<TinglysningSearchResult[]>(`/tinglysning/property/search/bfe-number/${bfeNumber}`));
  if (!hits?.length) return `Ingen tinglysningsdata fundet for BFE-nummer ${bfeNumber}.`;

  const attest = await client.get<Tingbogsattest>(`/tinglysning/tingbogsattest/${hits[0].Id}`);
  const mortgages = attest.HaeftelseSamling ?? [];
  const easements = [...(attest.ServitutSamling ?? [])].sort((a, b) => (a.PrioritetNummer ?? 0) - (b.PrioritetNummer ?? 0));

  return json({
    bfeNumber,
    address: hits[0].Adresse,
    concerns: hits[0].Vedroerende,
    deeds: (attest.AdkomstSamling ?? []).map((a) => ({
      type: a.Type,
      registered: date(a.TinglysningDato),
      takeover: date(a.SkoedeOvertagelseDato),
      purchasePrice: kr(a.SkoedeKoebesum?.IAltKoebesum ?? a.SkoedeKoebesum?.KontantKoebesum),
      owners: a.AdkomsthaverSamling?.map((h) => ({ name: h.Navn, share: pct(h.Andel) })),
    })),
    mortgages: {
      count: mortgages.length,
      total: kr(mortgages.filter((h) => (h.BeloebValuta ?? "DKK") === "DKK").reduce((sum, h) => sum + (h.Beloeb ?? 0), 0)),
      items: mortgages
        .sort((a, b) => (a.PantrettighedPrioritetNummer ?? 0) - (b.PantrettighedPrioritetNummer ?? 0))
        .map((h) => ({
          priority: h.PantrettighedPrioritetNummer,
          type: h.Type,
          loanType: h.LaantypeKode,
          amount: h.BeloebValuta && h.BeloebValuta !== "DKK" ? `${integer.format(h.Beloeb ?? 0)} ${h.BeloebValuta}` : kr(h.Beloeb),
          interest: h.Rente?.PaalydendeSats != null ? `${decimal.format(h.Rente.PaalydendeSats)} % (${h.Rente.Type ?? "ukendt type"})` : h.RenteOverfoert ? `${h.RenteOverfoert} %` : undefined,
          registered: date(h.TinglysningDato),
          creditors: h.KreditorSamling?.map((k) => k.Navn),
          debtors: h.DebitorSamling?.map((d) => d.Navn),
        })),
    },
    easements: {
      count: easements.length,
      shown: Math.min(easements.length, maxServitutter),
      items: easements.slice(0, maxServitutter).map((s) => ({
        priority: s.PrioritetNummer,
        type: s.Type,
        registered: date(s.TinglysningDato),
        text: s.TekstSummarisk ?? s.TillaegstekstSamling?.map((t) => t.Afsnit).filter(Boolean).join(" · "),
      })),
    },
  });
}

// --- Virksomheder ---

const COMPANY_LIST_FIELDS = "cvr_number,name,status,company_type_text,industry_text,address.name,foundation_date";

export async function searchCompanies(client: ResightsClient, { query, limit, offset }: z.output<typeof searchCompaniesSchema>): Promise<string> {
  const byCvr = /^\d{8}$/.test(query);
  const page = await client.get<ESPage<CVRCompany>>("/cvr/companies", {
    ...(byCvr ? { cvr_number: query } : { name: query }),
    size: limit,
    offset,
    includes: COMPANY_LIST_FIELDS,
  });
  if (page.total === 0) return `Ingen virksomheder fundet for "${query}".`;
  return json({
    total: page.total,
    shown: page.results.length,
    nextOffset: offset + page.results.length < page.total ? offset + page.results.length : undefined,
    items: page.results.map((c) => ({
      cvr: String(c.cvr_number),
      name: c.name,
      status: c.status,
      type: c.company_type_text,
      industry: c.industry_text,
      address: c.address?.name,
      founded: date(c.foundation_date),
    })),
  });
}

const COMPANY_DETAIL_FIELDS = [
  COMPANY_LIST_FIELDS,
  "company_type_description,industry_code,email,website,phone_number,employees_month_erst,key_members",
  "financials.accounting_period_start,financials.accounting_period_end,financials.figures,financials.ratios,financials.auditors",
  "portfolio_aggs.number_properties,portfolio_aggs.property_value_amount,portfolio_aggs.land_value_amount",
  "portfolio_aggs.enh027_area_residential,portfolio_aggs.enh028_area_commercial",
].join(",");

const FIGURES: [key: string, label: string][] = [
  ["revenue", "revenue"],
  ["gross_profit", "grossProfit"],
  ["ebit", "ebit"],
  ["profit_loss_before_tax", "profitBeforeTax"],
  ["profit_loss", "netProfit"],
  ["investment_property", "investmentProperty"],
  ["assets", "totalAssets"],
  ["equity", "equity"],
  ["cash_and_cash_equivalents", "cash"],
];

const isCurrent = (period: { valid_to?: string | null } | null | undefined) => !period?.valid_to;

export async function getCompany(client: ResightsClient, { cvr }: z.output<typeof cvrSchema>): Promise<string> {
  const c = await orNotFound(client.get<CVRCompany>(`/cvr/companies/${cvr}`, { includes: COMPANY_DETAIL_FIELDS }));
  if (!c) return `Ingen virksomhed fundet med CVR-nummer ${cvr}.`;

  const f = c.financials;
  const figures = f?.figures ?? {};
  const ratios = f?.ratios ?? {};
  const portfolio = c.portfolio_aggs;
  return json({
    cvr,
    name: c.name,
    status: c.status,
    type: c.company_type_description ?? c.company_type_text,
    industry: c.industry_text && `${c.industry_text} (${c.industry_code})`,
    founded: date(c.foundation_date),
    address: c.address?.name,
    contact: { email: c.email, phone: c.phone_number, website: c.website },
    employees: c.employees_month_erst && {
      count: c.employees_month_erst.employees,
      fullTimeEquivalents: c.employees_month_erst.man_years,
      asOf: `${c.employees_month_erst.month}/${c.employees_month_erst.year}`,
    },
    management: c.key_members
      ?.filter((m) => isCurrent(m.function) && m.function?.value !== "STIFTERE" && m.function?.value !== "EJER")
      .map((m) => ({ name: m.name, role: m.function?.value })),
    latestAnnualReport: f && {
      period: `${date(f.accounting_period_start)} – ${date(f.accounting_period_end)}`,
      ...Object.fromEntries(FIGURES.map(([key, label]) => [label, kr(figures[key] as number | null | undefined)])),
      equityRatio: pct(ratios.equity_ratio as number | null | undefined),
      returnOnEquity: pct(ratios.roe_ratio as number | null | undefined),
      auditor: f.auditors?.[0]?.enterprise,
    },
    // Inkluderer ejendomme ejet via datterselskaber; get_company_properties viser de direkte ejede.
    propertyPortfolio: portfolio && {
      properties: portfolio.number_properties?.total,
      totalPropertyValue: kr(portfolio.property_value_amount?.total),
      totalLandValue: kr(portfolio.land_value_amount?.total),
      residentialArea: m2(portfolio.enh027_area_residential?.total),
      commercialArea: m2(portfolio.enh028_area_commercial?.total),
    },
  });
}

async function propertiesByQuery(client: ResightsClient, query: BooleanQuery, size: number, page: string | undefined) {
  return client.post<ESPage<PropertyDocument>>("/properties", { query, source: PROPERTY_SOURCE, page }, { size });
}

export async function getCompanyProperties(client: ResightsClient, { cvr, limit, page }: z.output<typeof companyPropertiesSchema>): Promise<string> {
  const [properties, company] = await Promise.all([
    propertiesByQuery(client, { and: [{ field: "owners.company.cvr_number", value: [cvr] }] }, limit, page),
    orNotFound(client.get<CVRCompany>(`/cvr/companies/${cvr}`, { includes: "name,portfolio_aggs.number_properties" })),
  ]);
  if (!company) return `Ingen virksomhed fundet med CVR-nummer ${cvr}.`;
  if (properties.total === 0) return `${company.name} (CVR ${cvr}) ejer ingen ejendomme direkte.`;

  return json(
    esPaged(properties, properties.results.map(propertySummary), {
      company: company.name,
      note: "total er ejendomme ejet direkte af selskabet.",
      portfolioIncludingSubsidiaries: company.portfolio_aggs?.number_properties?.total,
    }),
  );
}

export async function getCompanyRoles(client: ResightsClient, { cvr, includeHistoric }: z.output<typeof companyRolesSchema>): Promise<string> {
  const c = await orNotFound(client.get<CVRCompany>(`/cvr/companies/${cvr}`, { includes: "name,key_members,members" }));
  if (!c) return `Ingen virksomhed fundet med CVR-nummer ${cvr}.`;

  const roles = (c.key_members ?? [])
    .filter((m) => includeHistoric || isCurrent(m.function))
    .map((m) => ({
      name: m.name,
      type: m.unit_type === "PERSON" ? "Person" : "Virksomhed",
      cvr: m.cvr_number ? String(m.cvr_number) : undefined,
      role: m.function?.value,
      from: date(m.function?.valid_from),
      to: date(m.function?.valid_to),
    }))
    .sort((a, b) => Number(!!a.to) - Number(!!b.to));

  // Ejerandele står i ejerregistret (REGISTER), ikke i key_members.
  const owners = (c.members ?? []).flatMap((rel) =>
    (rel.organisations ?? [])
      .filter((o) => o.main_type === "REGISTER")
      .flatMap((o) => o.member_data ?? [])
      .map((attrs) => {
        const latest = (type: string) => attrs.find((a) => a.type === type)?.values?.find((v) => isCurrent(v));
        const share = latest("EJERANDEL_PROCENT");
        return share ? { name: rel.member.name, share: pct(Number(share.value)), votingShare: pct(Number(latest("EJERANDEL_STEMMERET_PROCENT")?.value)), since: date(share.valid_from) } : undefined;
      })
      .filter((o) => o !== undefined),
  );

  return json({ cvr, name: c.name, roles, registeredOwners: owners.length > 0 ? owners : undefined });
}

// --- Handler ---

function transactionQuery(args: {
  minPrice?: number;
  maxPrice?: number;
  segment?: string[];
  municipality?: string;
  from?: string;
  to?: string;
  tradeType?: string;
}): BooleanQuery {
  const and: QueryClause[] = [];
  if (args.minPrice !== undefined || args.maxPrice !== undefined) {
    and.push({ field: "price.value", value: { gte: args.minPrice, lte: args.maxPrice } });
  }
  if (args.from || args.to) and.push({ field: "trade_date", value: { gte: args.from, lte: args.to } });
  if (args.segment?.length) and.push({ field: "asset_type", value: args.segment });
  if (args.municipality) and.push({ field: "municipality_code", value: [municipalityCode(args.municipality)] });
  if (args.tradeType) and.push({ field: "trade_type", value: [args.tradeType] });
  return { and };
}

export async function searchTransactions(client: ResightsClient, { limit, page, ...filters }: z.output<typeof searchTransactionsSchema>): Promise<string> {
  const result = await client.post<ESPage<Transaction>>(
    "/transactions/api",
    { query: transactionQuery(filters), sort: { field: "trade_date", order: "desc" }, page },
    { size: limit },
  );
  if (result.total === 0) return "Ingen handler matcher filtrene.";
  return json(esPaged(result, result.results.map(transactionSummary)));
}

export async function getTransaction(client: ResightsClient, { id }: z.output<typeof getTransactionSchema>): Promise<string> {
  // GET /transactions/api/{id} kræver et dyrere abonnement (403); søgning på id giver samme dokument.
  const result = await client.post<ESPage<Transaction>>("/transactions/api", { query: { and: [{ field: "id", value: [id] }] } }, { size: 1 });
  const t = result.results[0];
  if (!t) return `Ingen handel fundet med id ${id}.`;

  return json({
    ...transactionSummary(t),
    subtypes: t.asset_subtypes,
    zipCode: t.zip_code,
    capRate: pct(rangeValue(t.cap_rate)),
    daysOnMarket: t.price_change?.days_on_market,
    askingPrice: kr(t.price_change?.price),
    priceChange: pct(t.price_change?.price_change_percentage),
    buyers: t.buyers?.map((b) => ({ name: b.name, cvr: /^\d{8}$/.test(b.id ?? "") ? b.id : undefined, country: b.country })),
    sellers: t.sellers?.map((s) => ({ name: s.name, cvr: /^\d{8}$/.test(s.id ?? "") ? s.id : undefined, country: s.country })),
    bfeNumbers: undefined,
    properties: t.properties?.map((p) => ({
      bfeNumber: p.bfe_number,
      address: p.overview?.description,
      constructionYear: p.overview?.construction_year,
    })),
    economy: t.economy ?? undefined,
  });
}

// --- Ejere / personer ---

const personSummary = (p: EJFPerson) => {
  const isProtected = p.name_and_address_protection === true;
  return {
    id: p.id,
    type: "Person",
    name: p.full_name ?? p.name,
    city: isProtected ? "Navne- og adressebeskyttet" : [p.zip_code, p.zip_name].filter(Boolean).join(" ") || p.municipality_name,
  };
};

export async function searchOwners(client: ResightsClient, { name, limit }: z.output<typeof searchOwnersSchema>): Promise<string> {
  const [persons, others] = await Promise.all([
    client.get<ESPage<EJFPerson>>("/ejf/persons", { name, size: limit }),
    client.get<ESPage<EJFOther>>("/ejf/others", { name, size: limit }),
  ]);
  if (persons.total === 0 && others.total === 0) {
    return `Ingen ejere fundet for "${name}". Virksomheder findes med search_companies.`;
  }
  return json({
    note: "Virksomheder som ejere findes med search_companies.",
    persons: { total: persons.total, items: persons.results.map(personSummary) },
    otherOwners: {
      total: others.total,
      items: others.results.map((o) => ({ id: o.id, type: "Anden ejer", name: o.name, address: o.address_name })),
    },
  });
}

export async function getOwner(client: ResightsClient, { id, limit }: z.output<typeof getOwnerSchema>): Promise<string> {
  const person = await orNotFound(client.get<EJFPerson>(`/ejf/persons/${id}`));
  const other = person ? undefined : await orNotFound(client.get<EJFOther>(`/ejf/others/${id}`));
  if (!person && !other) return `Ingen ejer fundet med id ${id}.`;

  const [properties, portfolio] = await Promise.all([
    propertiesByQuery(client, { or: [{ field: "owners.person.id", value: [id] }, { field: "owners.other.id", value: [id] }] }, limit, undefined),
    person ? orNotFound(client.get<Portfolio>(`/ejf/persons/${id}/portfolio`)) : undefined,
  ]);

  return json({
    owner: person ? personSummary(person) : { id, type: "Anden ejer", name: other?.name, address: other?.address_name },
    portfolio: {
      properties: portfolio?.number_properties?.total ?? properties.total,
      totalPropertyValue: kr(portfolio?.property_value_amount?.total),
    },
    properties: esPaged(properties, properties.results.map(propertySummary)),
  });
}

// --- Leje ---

export async function searchRentalCases(client: ResightsClient, args: z.output<typeof searchRentalSchema>): Promise<string> {
  const code = args.municipality ? municipalityCode(args.municipality) : undefined;
  const and: QueryClause[] = [];
  if (code) and.push({ field: "address.municipality_code", value: [code] });
  if (args.segment) and.push({ field: "unit_category", value: [args.segment] });
  if (args.rentalType) and.push({ field: "rental_type", value: [args.rentalType] });
  if (args.minArea !== undefined || args.maxArea !== undefined) {
    and.push({ field: "area.value", value: { gte: args.minArea, lte: args.maxArea } });
  }

  const result = await client.post<ESPage<RentalObservation>>(
    "/v3/rental/observations/search",
    { query: { and }, page: args.page },
    { size: args.limit },
  );

  // På "limited"-abonnementet ignorerer Resights filtrene og returnerer et fast udsnit; filtrér selv, så svaret passer.
  const limited = result.data_preset === "limited";
  const matches = (r: RentalObservation) => {
    const area = r.area?.value ?? undefined;
    return (
      (!code || r.address?.municipality_code === code) &&
      (!args.segment || r.unit_category === args.segment) &&
      (!args.rentalType || r.rental_type === args.rentalType) &&
      (args.minArea === undefined || (area !== undefined && area >= args.minArea)) &&
      (args.maxArea === undefined || (area !== undefined && area <= args.maxArea))
    );
  };
  const rows = limited ? result.results.filter(matches) : result.results;

  const items = rows.map((r) => {
    const area = r.area?.value ?? undefined;
    const monthly = r.rent_net_monthly?.value ?? undefined;
    return {
      id: r.id,
      address: r.full_address,
      municipality: municipalityName(r.address?.municipality_code),
      segment: r.unit_category,
      type: r.rental_type,
      rentCategory: r.rent_category,
      area: m2(area),
      rooms: r.number_rooms,
      monthlyRentNet: kr(monthly),
      monthlyRentGross: kr(r.rent_gross_monthly?.value),
      yearlyRentPerSqm: r.rent ? `${integer.format(r.rent)} kr./m²/år` : undefined,
      deposit: kr(r.deposit_amount?.value),
      status: r.listing_status,
      listed: date(r.listed_from ?? r.lease_start_date),
      delisted: date(r.listed_to),
      landlord: r.owner?.name,
      source: r.source_name,
      bfeNumber: r.unit?.bfe_number,
    };
  });

  return json({
    ...(limited && {
      warning:
        "Resights-abonnementet har kun adgang til et begrænset udsnit af lejedata (data_preset=limited); filtrene anvendes ikke af Resights, " +
        "så resultatet er filtreret på denne side alene og kan være ufuldstændigt.",
    }),
    total: limited ? undefined : result.total,
    shown: items.length,
    nextPage: result.next_page ?? undefined,
    items,
  });
}

// --- Byggeri ---

export async function searchConstructionProjects(client: ResightsClient, { municipality, status, limit, page }: z.output<typeof searchConstructionSchema>): Promise<string> {
  const code = municipalityCode(municipality);
  const statuses = status === "projected" ? [2] : status === "under_construction" ? [3] : [2, 3];
  const result = await client.post<ESPage<PropertyDocument>>(
    "/properties",
    {
      query: {
        and: [
          { field: "bbr.buildings.status", value: statuses },
          { field: "overview.address.municipality_code", value: [code] },
        ],
        // Hver ejerlejlighed i et nyt byggeri er sin egen ejendom; vis kun hovedejendommen.
        not: [{ field: "overview.sub_type", value: ["CONDOMINIUM"] }],
      },
      source: [
        "bfe_number",
        "overview.description",
        "overview.sub_type",
        "bbr.buildings.status",
        "bbr.buildings.byg021_building_usage",
        "bbr.buildings.byg026_construction_year",
        "bbr.buildings.byg038_area_building_total",
        "bbr.buildings.byg054_number_floors",
      ],
      page,
    },
    { size: limit },
  );
  if (result.total === 0) return `Ingen projekterede eller igangværende byggerier fundet i ${municipalityName(code)} Kommune.`;

  const items = result.results.map((p) => ({
    bfeNumber: p.bfe_number,
    address: p.overview?.description,
    // Ejendommen kan også have eksisterende bygninger; vis kun dem med den søgte status.
    buildings: (p.bbr?.buildings ?? [])
      // Garager, carporte, udhuse o.l. (BBR 9xx) er ikke byggeprojekter.
      .filter((b) => b.status != null && statuses.includes(b.status) && (b.byg021_building_usage ?? 0) < 900)
      .map((b) => ({
        status: BUILDING_STATUS[b.status!] ?? b.status,
        usage: usageText(b.byg021_building_usage),
        expectedYear: b.byg026_construction_year,
        area: m2(b.byg038_area_building_total),
        floors: b.byg054_number_floors,
      })),
  })).filter((p) => p.buildings.length > 0);
  return json(esPaged(result, items, { municipality: municipalityName(code), source: "BBR-bygningsstatus (projekteret/under opførelse); status opdateres af kommunen og kan halte efter virkeligheden" }));
}

// --- Analyse ---

export async function getAreaStatistics(client: ResightsClient, { municipalityCode: input, from, to, tradeType }: z.output<typeof areaStatisticsSchema>): Promise<string> {
  const code = municipalityCode(input);
  const period = { from: from ?? yearsAgo(1), to: to ?? today() };
  const metrics = {
    avg_price: { field: "price.value", agg_type: "avg" },
    sum_price: { field: "price.value", agg_type: "sum" },
    median_price: { field: "price.value", agg_type: "percentiles", percents: [50] },
    avg_sqm_price: { field: "sqm_price.value", agg_type: "avg" },
  };
  const result = await client.post<ESPage<Transaction>>(
    "/transactions/api",
    {
      query: transactionQuery({ municipality: String(code), tradeType, ...period }),
      aggregations: [{ template_name: "terms", field: "asset_type", size: 25, aggs: metrics }],
    },
    { size: 0 },
  );

  const buckets = result.aggregations?.terms?.results ?? [];
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  const median = (v: unknown) => (v && typeof v === "object" ? num(Object.values(v)[0]) : undefined);
  const totalVolume = buckets.reduce((sum, b) => sum + (num(b.sum_price) ?? 0), 0);

  return json({
    municipality: `${municipalityName(code)} (${code})`,
    period: `${date(period.from)} – ${date(period.to)}`,
    tradeType: tradeType ?? "Alle",
    transactions: result.total,
    totalVolume: kr(totalVolume),
    bySegment: buckets.map((b) => ({
      segment: b.key.toUpperCase(),
      transactions: b.count,
      volume: kr(num(b.sum_price)),
      averagePrice: kr(num(b.avg_price)),
      medianPrice: kr(median(b.median_price)),
      averageSqmPrice: num(b.avg_sqm_price) ? `${integer.format(num(b.avg_sqm_price)!)} kr./m²` : undefined,
    })),
  });
}

// --- Tool-katalog ---

// Personlig connector: organisationen skal have slået Resights til, og brugeren skal have forbundet sin konto.
function defineResightsTool<S extends z.ZodObject>(tool: ToolSpec<S, ResightsClient>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "resights");
      return blocked ?? withResightsClient(ctx.userId, (client) => tool.run(client, args));
    },
  };
}

const readOnly = { readOnlyHint: true, openWorldHint: true };

export const resightsTools: ConnectorTool[] = [
  defineResightsTool({
    name: "search_properties",
    description:
      "Søger danske ejendomme i Resights via adresse eller matrikelnummer. Returnerer BFE-numre og adresser, som bruges i de øvrige Resights-ejendomstools.",
    schema: searchPropertiesSchema,
    annotations: readOnly,
    run: searchProperties,
  }),
  defineResightsTool({
    name: "get_property",
    description:
      "Henter stamdata for én ejendom fra Resights: type, anvendelse, BBR-arealer (bygninger, enheder, grund), matrikler, opførelsesår, zone, energimærke, offentlig vurdering, ejendomsskat, primær ejer og seneste handel.",
    schema: bfeSchema,
    annotations: readOnly,
    run: getProperty,
  }),
  defineResightsTool({
    name: "get_property_transactions",
    description: "Henter handelshistorikken for en ejendom: dato, pris, m²-pris, købere og sælgere, nyeste først.",
    schema: propertyTransactionsSchema,
    annotations: readOnly,
    run: getPropertyTransactions,
  }),
  defineResightsTool({
    name: "get_property_owners",
    description: "Henter nuværende ejere af en ejendom (navn, CVR, ejerandel, ejet siden) og ejerhistorik udledt af handlerne.",
    schema: bfeSchema,
    annotations: readOnly,
    run: getPropertyOwners,
  }),
  defineResightsTool({
    name: "get_property_energy",
    description: "Henter energimærker for en ejendom: mærke, gyldighed, opvarmning og forbedringsforslag med investering og besparelse.",
    schema: bfeSchema,
    annotations: readOnly,
    run: getPropertyEnergy,
  }),
  defineResightsTool({
    name: "get_property_mortgages",
    description:
      "Henter tingbogen for en ejendom: adkomster (skøder), hæftelser (pantebreve med beløb, kreditor, rente) og servitutter.",
    schema: propertyMortgagesSchema,
    annotations: readOnly,
    run: getPropertyMortgages,
  }),
  defineResightsTool({
    name: "search_companies",
    description: "Søger virksomheder i CVR via navn eller CVR-nummer. Returnerer CVR, navn, status, selskabsform, branche og adresse.",
    schema: searchCompaniesSchema,
    annotations: readOnly,
    run: searchCompanies,
  }),
  defineResightsTool({
    name: "get_company",
    description:
      "Henter virksomhedsdetaljer: CVR-stamdata, kontaktinfo, ansatte, ledelse, nøgletal fra seneste årsregnskab og ejendomsportefølje (antal, samlet vurdering, arealer).",
    schema: cvrSchema,
    annotations: readOnly,
    run: getCompany,
  }),
  defineResightsTool({
    name: "get_company_properties",
    description: "Henter ejendomme ejet direkte af en virksomhed (adresse, type, arealer, vurdering) med paginering.",
    schema: companyPropertiesSchema,
    annotations: readOnly,
    run: getCompanyProperties,
  }),
  defineResightsTool({
    name: "get_company_roles",
    description: "Henter en virksomheds roller: direktion, bestyrelse, revisor, stiftere og registrerede ejere med ejerandele.",
    schema: companyRolesSchema,
    annotations: readOnly,
    run: getCompanyRoles,
  }),
  defineResightsTool({
    name: "search_transactions",
    description:
      "Søger ejendomshandler i Resights med filtre for pris, segment (fx OFFICE, RESIDENTIAL), kommune, periode og handelstype. Nyeste først, med paginering.",
    schema: searchTransactionsSchema,
    annotations: readOnly,
    run: searchTransactions,
  }),
  defineResightsTool({
    name: "get_transaction",
    description: "Henter detaljer for én handel: pris, m²-pris, afkastgrad, købere og sælgere (med CVR), ejendomme og liggetid.",
    schema: getTransactionSchema,
    annotations: readOnly,
    run: getTransaction,
  }),
  defineResightsTool({
    name: "search_owners",
    description:
      "Søger ejendomsejere i Ejerfortegnelsen via navn: personer og andre ejere (fx dødsboer, udenlandske ejere). Virksomheder findes med search_companies.",
    schema: searchOwnersSchema,
    annotations: readOnly,
    run: searchOwners,
  }),
  defineResightsTool({
    name: "get_owner",
    description: "Henter en ejer fra Ejerfortegnelsen og vedkommendes ejendomsportefølje (adresser, typer, arealer, vurdering).",
    schema: getOwnerSchema,
    annotations: readOnly,
    run: getOwner,
  }),
  defineResightsTool({
    name: "search_rental_cases",
    description: "Søger lejeobservationer (udbudte og indgåede lejemål) med filtre for kommune, segment, type og areal. Returnerer husleje, m²-leje, areal og udlejer.",
    schema: searchRentalSchema,
    annotations: readOnly,
    run: searchRentalCases,
  }),
  defineResightsTool({
    name: "search_construction_projects",
    description:
      "Finder byggeprojekter i en kommune ud fra BBR: bygninger der er projekteret eller under opførelse, med anvendelse, areal og etager.",
    schema: searchConstructionSchema,
    annotations: readOnly,
    run: searchConstructionProjects,
  }),
  defineResightsTool({
    name: "get_area_statistics",
    description:
      "Henter handelsstatistik for en kommune i en periode (standard: seneste 12 måneder): antal handler, samlet volumen samt gennemsnits-, median- og m²-priser pr. segment.",
    schema: areaStatisticsSchema,
    annotations: readOnly,
    run: getAreaStatistics,
  }),
];
