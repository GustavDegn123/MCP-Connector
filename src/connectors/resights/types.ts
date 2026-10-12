// --- Resights-typer (kun de felter vi bruger; API'et sender null for manglende værdier) ---

type Maybe<T> = T | null | undefined;

// Søgninger på Elasticsearch-indeks returnerer total og et cursor-token til næste side.
export interface ESPage<T> {
  total: number;
  results: T[];
  next_page?: Maybe<string>;
  aggregations?: Record<string, { results: AggregationBucket[] }>;
  data_preset?: Maybe<string>;
}

export interface AggregationBucket {
  key: string;
  count: number;
  [agg: string]: unknown;
}

// Filter-DSL'en der bruges i POST-body: terms (liste), match (streng) og range ({gte, lte, ...}).
export type QueryClause =
  | { field: string; value: (string | number | boolean)[] }
  | { field: string; value: string }
  | { field: string; value: { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string } }
  | BooleanQuery;

export interface BooleanQuery {
  and?: QueryClause[];
  or?: QueryClause[];
  not?: QueryClause[];
}

export interface AutocompleteResult {
  id: string;
  type: "PROPERTY" | "COMPANY" | "PERSON";
  text: string;
  title: Maybe<string>;
}

export interface CadastreAutocompleteResult {
  text: string;
  cadastre_number: string;
  land_lot_code: number;
  land_lot_name: string;
  bfe_number: Maybe<number>;
}

export interface Range {
  value: Maybe<number>;
  lower?: Maybe<number>;
  upper?: Maybe<number>;
}

// --- Ejendomme ---

export interface PropertyOverview {
  bfe_number: number;
  type: Maybe<string>;
  sub_type: Maybe<string>;
  description: Maybe<string>;
  primary_usage: Maybe<number>;
  construction_year: Maybe<number>;
  rebuilding_year: Maybe<number>;
  zone: Maybe<string>;
  esr_numbers: Maybe<{ esr_number: number; municipality_code: number; property_number: number }[]>;
  address: Maybe<{ name: Maybe<string>; zip_code: Maybe<number>; zip_name: Maybe<string>; municipality_code: Maybe<number> }>;
  energy_label: Maybe<{ energy_label: Maybe<string>; status: Maybe<string>; valid_to: Maybe<string> }>;
  building: Maybe<{
    count: Maybe<number>;
    byg038_area_building_total: Maybe<number>;
    byg039_area_building_residential: Maybe<number>;
    byg040_area_building_commercial: Maybe<number>;
  }>;
  unit: Maybe<{
    count: Maybe<number>;
    residential_units: Maybe<number>;
    commercial_units: Maybe<number>;
    unit_area: Maybe<number>;
    enh031_number_rooms: Maybe<number>;
  }>;
  land: Maybe<{ land_area: Maybe<number> }>;
  cadastres: Maybe<{ land_lot_name: Maybe<string>; cadastre_number: Maybe<string>; registered_area: Maybe<number> }[]>;
  primary_owner: Maybe<{ id: Maybe<string>; type: Maybe<string>; name: Maybe<string> }>;
  valuation: Maybe<{
    property_value_old: Maybe<number>;
    land_value_old: Maybe<number>;
    year_old: Maybe<number>;
    property_value_new: Maybe<number>;
    land_value_new: Maybe<number>;
    year_new: Maybe<number>;
    property_value_preliminary: Maybe<number>;
    land_value_preliminary: Maybe<number>;
    year_preliminary: Maybe<number>;
  }>;
  tax: Maybe<{ tax_total_old: Maybe<number>; tax_total_preliminary: Maybe<number>; tax_total_new: Maybe<number> }>;
  latest_trade: Maybe<{ trade_date: Maybe<string>; acquisition_method: Maybe<string>; purchase_price_total: Maybe<number> }>;
}

export interface BuildingSummary {
  status: Maybe<number>;
  byg021_building_usage: Maybe<number>;
  byg026_construction_year: Maybe<number>;
  byg038_area_building_total: Maybe<number>;
  byg054_number_floors: Maybe<number>;
}

// Udsnit af ejendomsdokumentet, hentet med "source" i POST /properties.
export interface PropertyDocument {
  bfe_number: number;
  overview?: Partial<PropertyOverview>;
  bbr?: { buildings?: BuildingSummary[] };
  owners?: PropertyOwner[];
}

export interface EJFCompanyOwner {
  cvr_number: Maybe<string>;
  name: Maybe<string>;
  address_name: Maybe<string>;
}

export interface EJFPersonOwner {
  id: Maybe<string>;
  name: Maybe<string>;
  full_name?: Maybe<string>;
  zip_code?: Maybe<number>;
  zip_name?: Maybe<string>;
  name_and_address_protection?: Maybe<boolean>;
}

export interface EJFOtherOwner {
  id: Maybe<string>;
  name: Maybe<string>;
  address_name?: Maybe<string>;
}

export interface PropertyOwner {
  status: Maybe<string>;
  effect_from: Maybe<string>;
  actual_share: Maybe<number>;
  ownership_code: Maybe<number>;
  person: Maybe<EJFPersonOwner>;
  company: Maybe<EJFCompanyOwner>;
  other: Maybe<EJFOtherOwner>;
}

export interface EnergyLabel {
  energy_label_id: number;
  energy_label: Maybe<string>;
  status: Maybe<string>;
  energy_label_based_on: Maybe<string>;
  energy_label_type_usage: Maybe<string>;
  heat_supply: Maybe<string>;
  valid_from: Maybe<string>;
  valid_to: Maybe<string>;
  building_number: Maybe<number[]>;
  construction_year: Maybe<number[]>;
  submitter_company_name: Maybe<string>;
  link: Maybe<string>;
  overview: Maybe<{
    possible_energy_label_all_profitable_proposals: Maybe<string>;
    possible_energy_label_all_proposals: Maybe<string>;
    total_profitable_investment: Maybe<number>;
    proposals: Maybe<{ proposal_headline: Maybe<string>; investment: Maybe<number>; savings: Maybe<number>; profitable: Maybe<boolean> }[]>;
  }>;
}

// --- Tinglysning (feltnavne som i Tinglysningsrettens API) ---

export interface TinglysningSearchResult {
  Id: string;
  Adresse: Maybe<string>;
  Vedroerende: Maybe<string>;
}

export interface TinglysningParty {
  Navn: Maybe<string>;
  Type: Maybe<string>;
}

export interface Tingbogsattest {
  AdkomstSamling: Maybe<
    {
      Type: Maybe<string>;
      TinglysningDato: Maybe<string>;
      SkoedeOvertagelseDato: Maybe<string>;
      SkoedeKoebesum: Maybe<{ KontantKoebesum?: Maybe<number>; IAltKoebesum?: Maybe<number> }>;
      AdkomsthaverSamling: Maybe<(TinglysningParty & { Andel: Maybe<number> })[]>;
    }[]
  >;
  HaeftelseSamling: Maybe<
    {
      Type: Maybe<string>;
      TinglysningDato: Maybe<string>;
      PantrettighedPrioritetNummer: Maybe<number>;
      Beloeb: Maybe<number>;
      BeloebValuta: Maybe<string>;
      RenteOverfoert: Maybe<string>;
      Rente: Maybe<{ Type?: Maybe<string>; PaalydendeSats?: Maybe<number> }>;
      LaantypeKode: Maybe<string>;
      KreditorSamling: Maybe<TinglysningParty[]>;
      DebitorSamling: Maybe<TinglysningParty[]>;
    }[]
  >;
  ServitutSamling: Maybe<
    {
      Type: Maybe<string>;
      TinglysningDato: Maybe<string>;
      PrioritetNummer: Maybe<number>;
      TekstSummarisk: Maybe<string>;
      TillaegstekstSamling: Maybe<{ Overskrift: Maybe<string>; Afsnit: Maybe<string> }[]>;
    }[]
  >;
}

// --- Virksomheder (CVR) ---

export interface CVRCompany {
  cvr_number: number;
  name: string;
  status: Maybe<string>;
  company_type_text: Maybe<string>;
  company_type_description: Maybe<string>;
  industry_code: Maybe<number>;
  industry_text: Maybe<string>;
  foundation_date: Maybe<string>;
  address: Maybe<{ name: Maybe<string> }>;
  email: Maybe<string>;
  website: Maybe<string>;
  phone_number: Maybe<string>;
  employees_month_erst: Maybe<{ year: number; month: number; employees: Maybe<number>; man_years: Maybe<number> }>;
  financials: Maybe<{
    accounting_period_start: Maybe<string>;
    accounting_period_end: Maybe<string>;
    figures: Maybe<Record<string, unknown>>;
    ratios: Maybe<Record<string, unknown>>;
    auditors: Maybe<{ name: Maybe<string>; enterprise: Maybe<string> }[]>;
  }>;
  portfolio_aggs: Maybe<{
    number_properties: Maybe<{ total: Maybe<number> }>;
    property_value_amount: Maybe<{ total: Maybe<number> }>;
    land_value_amount: Maybe<{ total: Maybe<number> }>;
    enh027_area_residential: Maybe<{ total: Maybe<number> }>;
    enh028_area_commercial: Maybe<{ total: Maybe<number> }>;
  }>;
  key_members: Maybe<CVRKeyMember[]>;
  members: Maybe<CVRMemberRelation[]>;
}

export interface CVRPeriodValue<T = string> {
  valid_from: Maybe<string>;
  valid_to: Maybe<string>;
  value: T;
}

export interface CVRKeyMember {
  unit_number: Maybe<number>;
  cvr_number: Maybe<number>;
  unit_type: Maybe<string>;
  name: Maybe<string>;
  function: Maybe<CVRPeriodValue>;
}

export interface CVRAttribute {
  type: string;
  values: Maybe<CVRPeriodValue<unknown>[]>;
}

export interface CVRMemberRelation {
  member: { unit_number: Maybe<number>; unit_type: Maybe<string>; cvr_number: Maybe<number>; name: Maybe<string> };
  organisations: Maybe<
    {
      main_type: Maybe<string>;
      names: Maybe<{ valid_from: Maybe<string>; valid_to: Maybe<string>; name: string }[]>;
      member_data: Maybe<CVRAttribute[][]>;
    }[]
  >;
}

// --- Handler (Resights' handelsdatabase) ---

export interface Transaction {
  id: string;
  title: Maybe<string>;
  trade_type: Maybe<string>;
  trade_method: Maybe<string>;
  trade_date: Maybe<string>;
  asset_type: Maybe<string>;
  asset_subtypes: Maybe<string[]>;
  price: Maybe<Range & { quality?: Maybe<string> }>;
  sqm_price: Maybe<Range>;
  cap_rate: Maybe<Range | number>;
  area: Maybe<Range>;
  price_change: Maybe<{ days_on_market: Maybe<number>; price: Maybe<number>; price_change_percentage: Maybe<number> }>;
  zip_code: Maybe<number>;
  municipality_code: Maybe<number>;
  buyers: Maybe<{ id: Maybe<string>; name: Maybe<string>; country: Maybe<string> }[]>;
  sellers: Maybe<{ id: Maybe<string>; name: Maybe<string>; country: Maybe<string> }[]>;
  properties: Maybe<{ bfe_number: number; overview: Maybe<{ description: Maybe<string>; construction_year: Maybe<number> }> }[]>;
  economy: Maybe<Record<string, unknown>>;
}

// --- Ejere i Ejerfortegnelsen (personer og "andre", fx dødsboer og udenlandske ejere) ---

export interface EJFPerson {
  id: string;
  name: Maybe<string>;
  full_name: Maybe<string>;
  status: Maybe<string>;
  municipality_name: Maybe<string>;
  zip_code: Maybe<number>;
  zip_name: Maybe<string>;
  address_name: Maybe<string>;
  name_and_address_protection: Maybe<boolean>;
  unit_number: Maybe<number>;
}

export interface EJFOther {
  id: string;
  name: Maybe<string>;
  address_name: Maybe<string>;
  country_code: Maybe<number>;
}

export interface Portfolio {
  properties: Maybe<number[]>;
  number_properties: Maybe<{ total: Maybe<number> }>;
  property_value_amount: Maybe<{ total: Maybe<number> }>;
}

// --- Leje ---

export interface RentalObservation {
  id: string;
  source_name: Maybe<string>;
  source_type: Maybe<string>;
  rental_type: Maybe<string>;
  unit_category: Maybe<string>;
  rent_category: Maybe<string>;
  listing_status: Maybe<string>;
  area: Maybe<Range>;
  number_rooms: Maybe<number>;
  rent: Maybe<number>;
  rent_net_monthly: Maybe<Range>;
  rent_gross_monthly: Maybe<Range>;
  deposit_amount: Maybe<Range>;
  full_address: Maybe<string>;
  address: Maybe<{ zip_code: Maybe<number>; zip_name: Maybe<string>; municipality_code: Maybe<number> }>;
  unit: Maybe<{ bfe_number: Maybe<number>; construction_year: Maybe<Range> }>;
  owner: Maybe<{ name: Maybe<string> }>;
  listed_from: Maybe<string>;
  listed_to: Maybe<string>;
  lease_start_date: Maybe<string>;
}
