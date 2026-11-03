// BBR-opslag for en adresse: datavask (adresse → husnummer-id og koordinater) og bygningsdata fra BBR.
//
// DAWA (api.dataforsyningen.dk/adresser og /bbr/...) er lukket og svarer 410/404. Erstatningerne kræver gratis adgang:
// - Datavask: Dataforsyningens gsearch (husnummer-søgning) med token fra dataforsyningen.dk → DATAFORSYNINGEN_TOKEN.
// - BBR: Datafordelerens BBRPublic med en tjenestebruger fra datafordeler.dk (Basic Auth) → DATAFORDELER_USERNAME og DATAFORDELER_PASSWORD.
// Husnummer-id'et er det samme UUID som DAWA's adgangsadresse-id, og BBR-bygninger peger på det i feltet "husnummer".
// Mangler en nøgle, eller fejler et kald, svares found: false med en besked: BBR er berigelse og må aldrig blokere.
// Kaldene går med Node's fetch direkte til de faste offentlige værter (ingen brugerstyret URL, så SSRF-beskyttelsen
// i connectors/web/fetch.ts er ikke nødvendig).

const GSEARCH_URL = "https://api.dataforsyningen.dk/rest/gsearch/v2.0/husnummer";
const BBR_URL = "https://services.datafordeler.dk/BBR/BBRPublic/1/rest/bygning";
const TIMEOUT_MS = 10_000;

export interface BbrBuilding {
  year_built: number | null;
  roof_material: string | null;
  wall_material: string | null;
  building_area_m2: number | null;
  total_area_m2: number | null;
  floors: number | null;
  usage: string | null;
  heating: string | null;
  energy_label: string | null;
}

export interface BbrResult {
  found: boolean;
  formatted_address: string;
  coordinates: { lat: number; lng: number } | null;
  building: BbrBuilding | null;
  message?: string;
}

// --- BBR-kodelister (teknik.bbr.dk/kodelister, hentet 2026-11-03). Ukendte koder vises som "kode N". ---

export const ROOF_MATERIALS: Record<number, string> = {
  1: "Tagpap med lille hældning",
  2: "Tagpap med stor hældning",
  3: "Fibercement, herunder asbest (eternit)",
  4: "Betontagsten",
  5: "Tegl",
  6: "Metal",
  7: "Stråtag",
  10: "Fibercement uden asbest",
  11: "Plastmaterialer",
  12: "Glas",
  20: "Levende tag (grønt tag)",
  80: "Ingen",
  90: "Andet materiale",
};

export const WALL_MATERIALS: Record<number, string> = {
  1: "Mursten",
  2: "Letbetonsten",
  3: "Fibercement, herunder asbest",
  4: "Bindingsværk",
  5: "Træ",
  6: "Betonelementer",
  8: "Metal",
  10: "Fibercement uden asbest",
  11: "Plastmaterialer",
  12: "Glas",
  80: "Ingen",
  90: "Andet materiale",
};

// Varmeinstallation (byg056) – det, en håndværker typisk mener med "opvarmning".
export const HEATING_INSTALLATIONS: Record<number, string> = {
  1: "Fjernvarme/blokvarme",
  2: "Centralvarme med én fyringsenhed",
  3: "Ovn til fast og flydende brændsel",
  5: "Varmepumpe",
  6: "Centralvarme med to fyringsenheder",
  7: "Elvarme",
  8: "Gasradiator",
  9: "Ingen varmeinstallation",
  99: "Registreret på enhederne",
};

// Opvarmningsmiddel (byg057) – brændslet, vises i parentes efter installationen.
export const HEATING_FUELS: Record<number, string> = {
  1: "el",
  2: "gasværksgas",
  3: "flydende brændsel",
  4: "fast brændsel",
  6: "halm",
  7: "naturgas",
  9: "andet",
};

export const BUILDING_USAGES: Record<number, string> = {
  110: "Stuehus til landbrugsejendom",
  120: "Fritliggende enfamiliehus",
  121: "Sammenbygget enfamiliehus",
  122: "Fritliggende enfamiliehus i tæt-lav bebyggelse",
  130: "Række-, kæde- eller dobbelthus",
  131: "Række-, kæde- og klyngehus",
  132: "Dobbelthus",
  140: "Etageboligbygning",
  150: "Kollegium",
  160: "Boligbygning til døgninstitution",
  185: "Anneks til helårsbolig",
  190: "Anden bygning til helårsbeboelse",
  217: "Maskinhus, garage mv.",
  219: "Anden bygning til landbrug",
  221: "Industri med integreret produktionsapparat",
  222: "Industri uden integreret produktionsapparat",
  223: "Værksted",
  229: "Anden bygning til produktion",
  313: "Parkerings- og transportanlæg",
  314: "Parkering til flere end to køretøjer ved boliger",
  321: "Kontor",
  322: "Detailhandel",
  323: "Lager",
  324: "Butikscenter",
  325: "Tankstation",
  329: "Anden bygning til kontor, handel og lager",
  331: "Hotel, kro eller konferencecenter",
  333: "Restaurant eller café",
  334: "Privat servicevirksomhed",
  411: "Biograf, teater, koncertsted",
  414: "Kirke",
  415: "Forsamlingshus",
  421: "Grundskole",
  431: "Hospital",
  433: "Sundhedscenter, lægehus",
  441: "Daginstitution",
  510: "Sommerhus",
  531: "Klubhus",
  533: "Idrætshal",
  540: "Kolonihavehus",
  585: "Anneks til fritids- og sommerhus",
  590: "Anden bygning til fritidsformål",
  910: "Garage",
  920: "Carport",
  930: "Udhus",
  940: "Drivhus",
  950: "Fritliggende overdækning",
  960: "Fritliggende udestue",
  970: "Tiloversbleven landbrugsbygning",
  990: "Faldefærdig bygning",
  999: "Ukendt bygning",
};

const toInt = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export function codeText(codes: Record<number, string>, value: unknown): string | null {
  const code = toInt(value);
  if (code === null) return null;
  return codes[code] ?? `kode ${code}`;
}

// --- Koordinater: gsearch giver UTM zone 32N (EPSG:25832, ETRS89/GRS80); omregnes til WGS84 lat/lng. ---

export function utm32ToLatLng(easting: number, northing: number): { lat: number; lng: number } {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const x = easting - 500_000;
  const mu = northing / k0 / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const sin = Math.sin(phi1);
  const cos = Math.cos(phi1);
  const tan = Math.tan(phi1);
  const n1 = a / Math.sqrt(1 - e2 * sin ** 2);
  const t1 = tan ** 2;
  const c1 = ep2 * cos ** 2;
  const r1 = (a * (1 - e2)) / (1 - e2 * sin ** 2) ** 1.5;
  const d = x / (n1 * k0);
  const lat =
    phi1 -
    ((n1 * tan) / r1) *
      (d ** 2 / 2 - ((5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4) / 24 + ((61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6) / 720);
  const lng = (d - ((1 + 2 * t1 + c1) * d ** 3) / 6 + ((5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5) / 120) / cos;
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  return { lat: round((lat * 180) / Math.PI), lng: round(9 + (lng * 180) / Math.PI) };
}

// Første punkt i en GeoJSON-geometri (Point eller MultiPoint); UTM-værdier omregnes, lat/lng bruges som de er.
function coordinatesOf(geometry: any): { lat: number; lng: number } | null {
  let point: unknown = geometry?.coordinates;
  while (Array.isArray(point) && Array.isArray(point[0])) point = point[0];
  if (!Array.isArray(point) || point.length < 2) return null;
  const [x, y] = point.map(Number) as [number, number];
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return Math.abs(x) <= 180 && Math.abs(y) <= 90 ? { lat: y, lng: x } : utm32ToLatLng(x, y);
}

// --- Kald ---

class BbrUnavailable extends Error {}

async function getJson(url: URL, headers: Record<string, string> = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new BbrUnavailable(`${url.host} svarede ikke (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!response.ok) throw new BbrUnavailable(`${url.host} svarede ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new BbrUnavailable(`${url.host} svarede ikke med JSON`);
  }
}

interface WashedAddress {
  husnummerId: string;
  text: string;
  coordinates: { lat: number; lng: number } | null;
}

// Datavask: bedste husnummer-match for adressen, eller null.
async function washAddress(address: string, token: string): Promise<WashedAddress | null> {
  const url = new URL(GSEARCH_URL);
  url.searchParams.set("q", address);
  url.searchParams.set("limit", "1");
  url.searchParams.set("token", token);
  const data = await getJson(url);
  const hit = (Array.isArray(data) ? data[0] : null) as Record<string, any> | null;
  const id = hit?.id ?? hit?.adgangsadresseid ?? hit?.husnummerid;
  if (!hit || typeof id !== "string") return null;
  const text =
    typeof hit.visningstekst === "string" && hit.visningstekst
      ? hit.visningstekst
      : [hit.vejnavn && `${hit.vejnavn} ${hit.husnummer ?? ""}`.trim(), hit.postnummer && `${hit.postnummer} ${hit.postnummernavn ?? ""}`.trim()].filter(Boolean).join(", ");
  return { husnummerId: id, text: text || address, coordinates: coordinatesOf(hit.geometri ?? hit.geometry) };
}

// Bygninger, der ikke længere står (historisk, fejlregistreret, henlagt, afsluttet), tæller ikke.
const GONE_STATUSES = new Set([9, 10, 11, 14]);
const isOutbuilding = (b: any) => (toInt(b.byg021BygningensAnvendelse) ?? 0) >= 900;
const area = (b: any) => toInt(b.byg038SamletBygningsareal) ?? toInt(b.byg041BebyggetAreal) ?? 0;

// Hovedbygningen: ikke garage/carport/udhus (9xx), største samlede areal.
export function mainBuilding(buildings: any[]): any | null {
  const standing = buildings.filter((b) => !GONE_STATUSES.has(toInt(b.status) ?? 0));
  const candidates = standing.length ? standing : buildings;
  const main = candidates.filter((b) => !isOutbuilding(b));
  return [...(main.length ? main : candidates)].sort((a, b) => area(b) - area(a))[0] ?? null;
}

export function toBuilding(b: any): BbrBuilding {
  const installation = codeText(HEATING_INSTALLATIONS, b.byg056Varmeinstallation);
  const fuel = codeText(HEATING_FUELS, b.byg057Opvarmningsmiddel);
  return {
    year_built: toInt(b.byg026Opførelsesår ?? b.byg026Opfoerelsesaar),
    roof_material: codeText(ROOF_MATERIALS, b.byg033Tagdækningsmateriale ?? b.byg033Tagdaekningsmateriale),
    wall_material: codeText(WALL_MATERIALS, b.byg032YdervæggensMateriale ?? b.byg032YdervaeggensMateriale),
    building_area_m2: toInt(b.byg041BebyggetAreal),
    total_area_m2: toInt(b.byg039BygningensSamledeBoligAreal) ?? toInt(b.byg038SamletBygningsareal),
    floors: toInt(b.byg054AntalEtager),
    usage: codeText(BUILDING_USAGES, b.byg021BygningensAnvendelse),
    heating: installation && fuel ? `${installation} (${fuel})` : (installation ?? fuel),
    // Energimærker ligger i Energistyrelsens EMO, ikke i BBR.
    energy_label: null,
  };
}

const notFound = (address: string, message: string, extra: Partial<BbrResult> = {}): BbrResult => ({
  found: false,
  formatted_address: address,
  coordinates: null,
  building: null,
  message,
  ...extra,
});

// Kaster aldrig: alle fejl bliver til found: false med en besked, så kalderen kan fortsætte uden BBR-data.
export async function lookupBbr(rawAddress: string): Promise<BbrResult> {
  const address = rawAddress.trim();
  if (!/\d/.test(address)) return notFound(address, "Adressen mangler husnummer, så den kan ikke slås op i BBR.");
  const token = process.env.DATAFORSYNINGEN_TOKEN;
  const username = process.env.DATAFORDELER_USERNAME;
  const password = process.env.DATAFORDELER_PASSWORD;
  if (!token || !username || !password) {
    return notFound(address, "BBR-opslag er ikke sat op på serveren (DATAFORSYNINGEN_TOKEN, DATAFORDELER_USERNAME og DATAFORDELER_PASSWORD skal være sat).");
  }
  const credentials = Buffer.from(`${username}:${password}`).toString("base64");

  try {
    const washed = await washAddress(address, token);
    if (!washed) return notFound(address, "Adressen blev ikke fundet i adresseregistret.");

    const url = new URL(process.env.BBR_API_URL || BBR_URL);
    url.searchParams.set("husnummer", washed.husnummerId);
    url.searchParams.set("format", "JSON");
    const data = await getJson(url, { Authorization: `Basic ${credentials}` });
    const building = mainBuilding(Array.isArray(data) ? data : []);
    if (!building) {
      return notFound(washed.text, "Adressen findes, men BBR har ingen bygningsdata for den.", { coordinates: washed.coordinates });
    }
    return { found: true, formatted_address: washed.text, coordinates: washed.coordinates, building: toBuilding(building) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof BbrUnavailable) console.warn(`BBR-opslag fejlede for "${address}": ${message}`);
    else console.error(`BBR-opslag fejlede uventet for "${address}":`, err);
    return notFound(address, `BBR-opslaget kunne ikke gennemføres lige nu (${message}).`);
  }
}
