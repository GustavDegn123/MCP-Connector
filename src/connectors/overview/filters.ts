import { getProjectExternalRefs } from "../../db/projects.js";
import { logWarning } from "../../lib/log.js";
import type { ErpCase, ErpData } from "./sources.js";

// Afdelings- og lederfiltrene på Overblik (?department=…&leader=…). Afdelinger og ledere findes kun i sagssystemerne
// (Ordrestyring.dk: sagens afdeling og tilknyttede medarbejdere; Minuba: ordrens afdeling og ansvarlige), så kun data, der
// kan føres tilbage til en sag, kan filtreres: sagssystemets fakturaer og leverandørfakturaer (via sagen), sagerne selv og
// Absalo-sager, der er oprettet i sagssystemet (projects.external_ref). Regnskabets fakturaer (e-conomic, Dinero) og
// henvendelser uden sag har ingen afdeling eller leder og falder ud, når et filter er valgt.
// Valgmulighederne udledes af sagerne; intet er hardcodet. Navne sammenlignes uden forskel på store og små bogstaver, så
// samme afdeling i to systemer er ét valg.

export interface OverviewFilter {
  department: string | null;
  leader: string | null;
}

export const NO_FILTER: OverviewFilter = { department: null, leader: null };

export const isFiltered = (filter: OverviewFilter): boolean => Boolean(filter.department || filter.leader);

const same = (a: string, b: string) => a.trim().toLocaleLowerCase("da") === b.trim().toLocaleLowerCase("da");

export function caseMatches(c: Pick<ErpCase, "department" | "leaders">, filter: OverviewFilter): boolean {
  if (filter.department && !(c.department && same(c.department, filter.department))) return false;
  if (filter.leader && !c.leaders.some((l) => same(l, filter.leader!))) return false;
  return true;
}

const caseKey = (source: string, id: string) => `${source}:${id}`;

// Sagerne, der matcher filteret (nøgle "system:id"); null uden filter.
export function matchingCaseKeys(data: ErpData, filter: OverviewFilter): Set<string> | null {
  if (!isFiltered(filter)) return null;
  return new Set(data.cases.filter((c) => caseMatches(c, filter)).map((c) => caseKey(c.source, c.id)));
}

// De hentede data, begrænset til det, der hører til en sag, der matcher; uændret uden filter.
export function filterErpData(data: ErpData, filter: OverviewFilter): ErpData {
  const keys = matchingCaseKeys(data, filter);
  if (!keys) return data;
  const onCase = (item: { source: string; caseId: string | null }) => Boolean(item.caseId && keys.has(caseKey(item.source, item.caseId)));
  return {
    ...data,
    invoices: data.invoices.filter(onCase),
    costs: data.costs.filter(onCase),
    cases: data.cases.filter((c) => keys.has(caseKey(c.source, c.id))),
  };
}

// Absalo-sagerne, der er koblet til en sag, der matcher; null uden filter. Fejler opslaget (fx før migration 024), matcher ingen.
export async function matchingProjectIds(orgId: string, data: ErpData, filter: OverviewFilter): Promise<Set<string> | null> {
  const keys = matchingCaseKeys(data, filter);
  if (!keys) return null;
  const refs = await getProjectExternalRefs(orgId).catch((err) => {
    logWarning("Sagernes koblinger til sagssystemet kunne ikke hentes til filteret", err);
    return new Map();
  });
  return new Set([...refs].filter(([, ref]) => keys.has(caseKey(ref.system, ref.caseId))).map(([projectId]) => projectId));
}

// Valgmulighederne: afdelinger og ledere, der står på mindst én sag, med antal sager, sorteret efter navn.
export function availableFilters(data: ErpData) {
  const count = (names: string[]) => {
    const byKey = new Map<string, { value: string; cases: number }>();
    for (const name of names) {
      const key = name.trim().toLocaleLowerCase("da");
      if (!key) continue;
      const entry = byKey.get(key) ?? { value: name.trim(), cases: 0 };
      entry.cases += 1;
      byKey.set(key, entry);
    }
    return [...byKey.values()].sort((a, b) => a.value.localeCompare(b.value, "da"));
  };
  return {
    departments: count(data.cases.map((c) => c.department).filter((d): d is string => Boolean(d))),
    leaders: count(data.cases.flatMap((c) => [...new Set(c.leaders)])),
  };
}
