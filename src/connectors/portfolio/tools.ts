import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { getUserByEmail } from "../../db/users.js";
import {
  type Country,
  type Currency,
  type Kpis,
  type PropertyType,
  FX_TO_DKK,
  computePortfolioKpis,
  getPortfolio,
  getPortfolioKPIs,
  getProperties,
  getPropertyDetails,
} from "../../db/portfolio.js";

// Porteføljetools: nøgletal for orgens egne ejendomme (properties, leases, property_financials, debt).
// Alle tal kommer fra db/portfolio.ts, så chatten, rapporterne og præsentationerne viser de samme tal.
// Registry viser kun gruppen for orgs med porteføljedata; her tjekkes det igen, hvis et kald alligevel kommer igennem.

const COUNTRIES = ["DK", "SE", "DE"] as const;
const PROPERTY_TYPES = ["kontor", "bolig", "retail", "logistik"] as const;

const COUNTRY_NAMES: Record<Country, string> = { DK: "Danmark", SE: "Sverige", DE: "Tyskland" };
const TYPE_NAMES: Record<PropertyType, string> = { kontor: "Kontor", bolig: "Bolig", retail: "Retail", logistik: "Logistik" };
const CURRENCY_NAMES: Record<Currency, string> = { DKK: "kr.", SEK: "SEK", EUR: "EUR" };

const NO_PORTFOLIO = "Der er ingen porteføljedata for din organisation.";
// Vises som handlingspunkt, når en ejendom ligger under denne udlejningsgrad.
const LOW_OCCUPANCY = 0.9;
const HIGH_LTV = 0.65;
const LOW_ICR = 2.0;

// --- Formattering (dansk talformat; beløb i DKK medmindre andet står) ---

const oneDecimal = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const longDate = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

const mio = (amount: number, currency: Currency = "DKK") => `${oneDecimal.format(amount / 1e6)} mio. ${CURRENCY_NAMES[currency]}`;
const pct = (ratio: number | null) => (ratio === null ? "–" : `${oneDecimal.format(ratio * 100)} %`);
const years = (value: number | null) => (value === null ? "–" : `${oneDecimal.format(value)} år`);
const times = (value: number | null) => (value === null ? "–" : `${oneDecimal.format(value)}x`);
const sqm = (value: number) => `${whole.format(value)} m²`;
const date = (iso: string | null) => (iso ? longDate.format(new Date(`${iso}T00:00:00Z`)) : "løbende");
const quarterName = (quarter: string) => quarter.replace(/^(\d{4})-(Q\d)$/, "$2 $1");

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

const KPI_NOTE =
  "NOI er annualiseret ud fra de seneste kvartaler; udlejningsgrad er udlejet areal / samlet areal; WAULT er lejevægtet restløbetid på tidsbegrænsede lejemål (løbende boliglejemål tæller ikke med); " +
  `LTV er gæld / markedsværdi; ICR er NOI / årlige renteudgifter. Svenske og tyske beløb er omregnet til DKK (SEK ${oneDecimal.format(FX_TO_DKK.SEK)}, EUR ${oneDecimal.format(FX_TO_DKK.EUR)}).`;

async function orgIdFor(userId: string): Promise<string | null> {
  return (await getUserByEmail(userId))?.orgId ?? null;
}

function kpiLines(k: Kpis): string[] {
  return [
    `- NOI: ${mio(k.noi)} (annualiseret, ${k.noiQuarters.map(quarterName).join(", ")})`,
    `- Udlejningsgrad: ${pct(k.occupancy)} (${sqm(k.leasedSqm)} af ${sqm(k.areaSqm)})`,
    `- WAULT: ${years(k.wault)}`,
    `- LTV: ${pct(k.ltv)} (gæld ${mio(k.debt)})`,
    `- ICR: ${times(k.icr)} (renteudgifter ${mio(k.annualInterest)} pr. år)`,
    `- Markedsværdi: ${mio(k.marketValue)}`,
    `- Årlig leje (aktive lejemål): ${mio(k.annualRent)}`,
  ];
}

// --- get_portfolio_overview ---

export const getPortfolioOverviewSchema = z.object({});

async function getPortfolioOverview(userId: string): Promise<string> {
  const orgId = await orgIdFor(userId);
  if (!orgId) return NO_PORTFOLIO;
  const k = await getPortfolioKPIs(orgId);
  if (!k.propertyCount) return NO_PORTFOLIO;

  const byCountry = COUNTRIES.map((country) => {
    const props = k.properties.filter((p) => p.property.country === country);
    return [COUNTRY_NAMES[country], String(props.length), mio(props.reduce((s, p) => s + p.marketValue, 0)), mio(props.reduce((s, p) => s + p.noi, 0))];
  }).filter((row) => row[1] !== "0");

  return [
    `Porteføljen pr. ${date(k.asOf)}: ${k.propertyCount} ejendomme.`,
    "",
    ...kpiLines(k),
    "",
    "NOI pr. kvartal:",
    table(["Kvartal", "NOI"], k.quarterlyNoi.map((q) => [quarterName(q.quarter), mio(q.noi)])),
    "",
    "Fordeling pr. land:",
    table(["Land", "Ejendomme", "Markedsværdi", "NOI"], byCountry),
    "",
    KPI_NOTE,
  ].join("\n");
}

// --- list_properties ---

export const listPropertiesSchema = z.object({
  country: z.enum(COUNTRIES).optional().describe("Kun ejendomme i ét land: DK, SE eller DE"),
  property_type: z.enum(PROPERTY_TYPES).optional().describe("Kun én ejendomstype: kontor, bolig, retail eller logistik"),
  min_occupancy: z.number().min(0).max(100).optional().describe("Kun ejendomme med udlejningsgrad på mindst denne værdi, i procent (fx 95)"),
  max_occupancy: z.number().min(0).max(100).optional()
    .describe("Kun ejendomme med udlejningsgrad under denne værdi, i procent. 'Under 90 %' = 90"),
});

async function listProperties(userId: string, input: z.output<typeof listPropertiesSchema>): Promise<string> {
  const orgId = await orgIdFor(userId);
  if (!orgId) return NO_PORTFOLIO;
  const k = await getPortfolioKPIs(orgId);
  if (!k.propertyCount) return NO_PORTFOLIO;

  const matches = k.properties
    .filter(({ property, occupancy }) =>
      (!input.country || property.country === input.country) &&
      (!input.property_type || property.propertyType === input.property_type) &&
      (input.min_occupancy === undefined || occupancy * 100 >= input.min_occupancy) &&
      (input.max_occupancy === undefined || occupancy * 100 < input.max_occupancy))
    .sort((a, b) => b.noi - a.noi);

  const filters = [
    input.country && `land ${COUNTRY_NAMES[input.country]}`,
    input.property_type && `type ${input.property_type}`,
    input.min_occupancy !== undefined && `udlejningsgrad mindst ${oneDecimal.format(input.min_occupancy)} %`,
    input.max_occupancy !== undefined && `udlejningsgrad under ${oneDecimal.format(input.max_occupancy)} %`,
  ].filter(Boolean);
  const scope = filters.length ? ` med ${filters.join(", ")}` : "";
  if (!matches.length) return `Ingen af porteføljens ${k.propertyCount} ejendomme matcher${scope}.`;

  const rows = matches.map(({ property: p, ...m }) => [
    p.name,
    p.city,
    COUNTRY_NAMES[p.country],
    TYPE_NAMES[p.propertyType],
    sqm(p.areaSqm),
    mio(m.marketValue),
    mio(m.noi),
    pct(m.occupancy),
    years(m.wault),
    pct(m.ltv),
    times(m.icr),
  ]);
  return [
    `${matches.length} af ${k.propertyCount} ejendomme${scope} (pr. ${date(k.asOf)}, sorteret efter NOI):`,
    "",
    table(["Ejendom", "By", "Land", "Type", "Areal", "Markedsværdi", "NOI", "Udlejning", "WAULT", "LTV", "ICR"], rows),
    "",
    `Beløb i DKK. ${KPI_NOTE}`,
  ].join("\n");
}

// --- get_property_details ---

export const getPropertyDetailsSchema = z.object({
  property: z.string().trim().min(1).max(200).describe("Ejendommens navn eller adresse (fx 'Amaliegade 33'), eller id fra list_properties"),
});

const normalize = (value: string) => value.toLocaleLowerCase("da-DK").replace(/\s+/g, " ").trim();

async function propertyDetails(userId: string, { property }: z.output<typeof getPropertyDetailsSchema>): Promise<string> {
  const orgId = await orgIdFor(userId);
  if (!orgId) return NO_PORTFOLIO;
  const properties = await getProperties(orgId);
  if (!properties.length) return NO_PORTFOLIO;

  const query = normalize(property);
  const exact = properties.filter((p) => p.id === property || normalize(p.name) === query || normalize(p.address) === query);
  const candidates = exact.length ? exact : properties.filter((p) => normalize(p.name).includes(query) || normalize(p.address).includes(query) || query.includes(normalize(p.name)));
  const names = properties.map((p) => p.name).join(", ");
  if (!candidates.length) return `Fandt ingen ejendom, der matcher "${property}". Porteføljens ejendomme: ${names}.`;
  if (candidates.length > 1) return `"${property}" matcher flere ejendomme: ${candidates.map((p) => p.name).join(", ")}. Angiv hvilken.`;

  const details = await getPropertyDetails(candidates[0].id, orgId);
  if (!details) return `Fandt ingen ejendom, der matcher "${property}".`;
  const { property: p, leases, financials, debt, kpis } = details;
  const cur = p.currency;
  const local = cur === "DKK" ? "" : ` Lejemål, regnskab og gæld er i ${cur}; nøgletallene ovenfor er omregnet til DKK.`;

  return [
    `${p.name} — ${p.address}`,
    `${TYPE_NAMES[p.propertyType]} i ${COUNTRY_NAMES[p.country]}, ${sqm(p.areaSqm)}, markedsværdi ${mio(p.marketValue, cur)}${p.acquisitionDate ? `, købt ${date(p.acquisitionDate)}` : ""}.`,
    "",
    "Nøgletal (DKK):",
    ...kpiLines(kpis).slice(0, 5),
    "",
    "Lejemål:",
    table(
      ["Lejer", "Areal", "Årlig leje", "Start", "Udløb"],
      leases.map((l) => [l.tenantName, sqm(l.leasedSqm), mio(l.annualRent, cur), date(l.leaseStart), date(l.leaseEnd)]),
    ),
    p.areaSqm > kpis.leasedSqm ? `Ledigt areal: ${sqm(p.areaSqm - kpis.leasedSqm)}.` : "Fuldt udlejet.",
    "",
    "Regnskab pr. kvartal:",
    table(
      ["Kvartal", "Lejeindtægt", "Driftsomkostninger", "NOI"],
      financials.map((f) => [quarterName(f.quarter), mio(f.rentalIncome, cur), mio(f.operatingExpenses, cur), mio(f.rentalIncome - f.operatingExpenses, cur)]),
    ),
    "",
    "Gæld:",
    table(
      ["Långiver", "Hovedstol", "Rente", "Udløb"],
      debt.map((d) => [d.lender, mio(d.principal, cur), `${oneDecimal.format(d.interestRate)} %`, date(d.maturityDate)]),
    ),
    local.trim(),
  ].filter((line, i, all) => !(line === "" && all[i - 1] === "")).join("\n").trim();
}

// --- list_overdue_actions ---

export const listOverdueActionsSchema = z.object({
  months: z.number().int().min(1).max(120).default(24).describe("Hvor mange måneder frem der kigges efter udløbende lejemål og lån (default 24)"),
});

const monthsBetween = (from: Date, iso: string) => (new Date(`${iso}T00:00:00Z`).getTime() - from.getTime()) / (30.44 * 24 * 60 * 60 * 1000);

async function listOverdueActions(userId: string, { months }: z.output<typeof listOverdueActionsSchema>): Promise<string> {
  const orgId = await orgIdFor(userId);
  if (!orgId) return NO_PORTFOLIO;
  const portfolio = await getPortfolio(orgId);
  if (!portfolio.properties.length) return NO_PORTFOLIO;
  const k = computePortfolioKpis(portfolio.properties, portfolio.leases, portfolio.financials, portfolio.debt);

  const now = new Date(`${k.asOf}T00:00:00Z`);
  const byId = new Map(portfolio.properties.map((p) => [p.id, p]));
  const leases = portfolio.leases.map((l) => ({ ...l, property: byId.get(l.propertyId)! }))
    .filter((l) => l.leaseEnd && monthsBetween(now, l.leaseEnd) >= 0)
    .sort((a, b) => a.leaseEnd!.localeCompare(b.leaseEnd!));
  const loans = portfolio.debt.map((l) => ({ ...l, property: byId.get(l.propertyId)! }))
    .filter((l) => l.maturityDate && monthsBetween(now, l.maturityDate) >= 0)
    .sort((a, b) => a.maturityDate!.localeCompare(b.maturityDate!));

  const expiring = leases.filter((l) => monthsBetween(now, l.leaseEnd!) <= months);
  const maturing = loans.filter((l) => monthsBetween(now, l.maturityDate!) <= months);
  const rentShare = (l: (typeof leases)[number]) => pct((l.annualRent * FX_TO_DKK[l.property.currency]) / k.annualRent);

  const sections: string[] = [`Handlingspunkter pr. ${date(k.asOf)} (horisont ${months} måneder):`];

  sections.push("", `Lejemål der udløber inden for ${months} måneder:`);
  if (expiring.length) {
    sections.push(table(
      ["Ejendom", "Lejer", "Areal", "Årlig leje", "Andel af porteføljens leje", "Udløb", "Måneder til udløb"],
      expiring.map((l) => [l.property.name, l.tenantName, sqm(l.leasedSqm), mio(l.annualRent, l.property.currency), rentShare(l), date(l.leaseEnd), whole.format(monthsBetween(now, l.leaseEnd!))]),
    ), "Handling: start genforhandling eller genudlejning.");
  } else {
    sections.push("Ingen.");
    const next = leases[0];
    if (next) sections.push(`Næste udløb: ${next.tenantName} i ${next.property.name} den ${date(next.leaseEnd)} (om ${whole.format(monthsBetween(now, next.leaseEnd!))} måneder, ${rentShare(next)} af lejen).`);
  }

  const vacant = k.properties.filter((p) => p.occupancy < LOW_OCCUPANCY).sort((a, b) => a.occupancy - b.occupancy);
  sections.push("", `Ejendomme med udlejningsgrad under ${pct(LOW_OCCUPANCY)}:`);
  sections.push(vacant.length
    ? vacant.map((p) => `- ${p.property.name}: ${pct(p.occupancy)}, ${sqm(p.areaSqm - p.leasedSqm)} ledigt. Handling: genudlejning af tomgangsarealet.`).join("\n")
    : "Ingen.");

  sections.push("", `Lån der udløber inden for ${months} måneder:`);
  if (maturing.length) {
    sections.push(maturing.map((l) => `- ${l.property.name}: ${l.lender}, ${mio(l.principal, l.property.currency)} til ${oneDecimal.format(l.interestRate)} %, udløber ${date(l.maturityDate)}. Handling: forbered refinansiering.`).join("\n"));
  } else {
    sections.push("Ingen.");
    const next = loans[0];
    if (next) sections.push(`Næste låneudløb: ${next.lender} på ${next.property.name} den ${date(next.maturityDate)}.`);
  }

  const watch = k.properties.filter((p) => (p.ltv !== null && p.ltv > HIGH_LTV) || (p.icr !== null && p.icr < LOW_ICR));
  sections.push("", `Finansiering at holde øje med (LTV over ${pct(HIGH_LTV)} eller ICR under ${times(LOW_ICR)}):`);
  sections.push(watch.length ? watch.map((p) => `- ${p.property.name}: LTV ${pct(p.ltv)}, ICR ${times(p.icr)}.`).join("\n") : "Ingen.");

  return sections.join("\n");
}

export const portfolioTools: ConnectorTool[] = [
  defineOpenTool({
    name: "get_portfolio_overview",
    description:
      "Henter organisationens samlede porteføljenøgletal fra egne data: NOI, udlejningsgrad, WAULT, LTV, ICR, antal ejendomme, markedsværdi, NOI pr. kvartal og fordeling pr. land. " +
      "Brug altid dette tool, når brugeren spørger til porteføljens samlede tal (fx 'Hvad er vores samlede NOI?'); opfind aldrig nøgletal.",
    schema: getPortfolioOverviewSchema,
    annotations: { title: "Porteføljeoverblik", readOnlyHint: true, openWorldHint: false },
    run: (userId) => getPortfolioOverview(userId),
  }),
  defineOpenTool({
    name: "list_properties",
    description:
      "Lister organisationens egne ejendomme med nøgletal pr. ejendom (markedsværdi, NOI, udlejningsgrad, WAULT, LTV, ICR). " +
      "Kan filtreres på land, ejendomstype og udlejningsgrad, fx 'Hvilke ejendomme har udlejningsgrad under 90 %?' (max_occupancy: 90). " +
      "Til offentlige data om ejendomme, der ikke er i porteføljen (BBR, ejere, handler), brug Resights.",
    schema: listPropertiesSchema,
    annotations: { title: "Ejendomme i porteføljen", readOnlyHint: true, openWorldHint: false },
    run: listProperties,
  }),
  defineOpenTool({
    name: "get_property_details",
    description:
      "Henter én ejendom i porteføljen med alle lejemål (lejer, areal, leje, udløb), kvartalsregnskab (lejeindtægt, drift, NOI) og gæld (långiver, hovedstol, rente, udløb).",
    schema: getPropertyDetailsSchema,
    annotations: { title: "Ejendomsdetaljer", readOnlyHint: true, openWorldHint: false },
    run: propertyDetails,
  }),
  defineOpenTool({
    name: "list_overdue_actions",
    description:
      "Finder handlingspunkter i porteføljen: lejemål og lån der udløber inden for et antal måneder, ejendomme med tomgang (udlejningsgrad under 90 %) og ejendomme med høj LTV eller lav ICR. " +
      "Brug når brugeren spørger fx 'Har vi lejemål der udløber snart?' eller 'Hvad skal vi tage os af i porteføljen?'.",
    schema: listOverdueActionsSchema,
    annotations: { title: "Handlingspunkter i porteføljen", readOnlyHint: true, openWorldHint: false },
    run: listOverdueActions,
  }),
];
