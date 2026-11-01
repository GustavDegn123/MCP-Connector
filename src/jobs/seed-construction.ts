// Testdata til construction-schemaet i G&A Consultings organisation: én kunde (på alle sager), syv sager med ét accepteret tilbud hver og
// linjeposter med faktiske tal, så compare_quote_to_actuals, get_project_type_stats, get_unbilled_work og auto_link_invoices har data.
//
// Kør med:  npx tsx src/jobs/seed-construction.ts           (indsætter; afbryder, hvis organisationen allerede har sager eller kunder)
//           npx tsx src/jobs/seed-construction.ts --clean   (sletter ALLE sager, tilbud, linjeposter og kunder i organisationen)
//
// Forventet efter seed:
// - get_unbilled_work: Nørrebrogade, Nansensgade og Jagtvej. De fire andre afsluttede sager er markeret som importeret historik
//   (IMPORTED_QUOTE_NOTE) og tæller ikke som ufakturerede.
// - auto_link_invoices: Fjord Rådgivnings to Dinero-fakturaer (47.500 kr. inkl. moms, 19. okt.) kobles til Nørrebrogade, hvis tilbud er
//   38.000 kr. ekskl. moms. Jagtvej og Nansensgade har samme kunde, men beløbet matcher ikke, så de forbliver ufakturerede.
import { randomUUID } from "node:crypto";
import "../lib/env.js";
import { constructionTools } from "../connectors/construction/tools.js";
import { IMPORTED_QUOTE_NOTE } from "../db/project-import.js";
import { constructionDb, supabase } from "../db/supabase.js";
import { getUsersByOrg, hasAccess } from "../db/users.js";

const ORG_NAME = "G&A Consulting";

interface SeedItem {
  description: string;
  trade: string;
  hours: number;
  rate: number;
  materials: number;
  // Faktiske tal; udelades for sager i gang.
  actualHours?: number;
  actualMaterials?: number;
}

interface SeedProject {
  title: string;
  address: string;
  type: string;
  squareMeters: number;
  status: "i_gang" | "afsluttet";
  // YYYY-MM-DD
  created: string;
  completed?: string;
  quoteSent: string;
  quoteAccepted: string;
  historical: boolean;
  items: SeedItem[];
}

const PROJECTS: SeedProject[] = [
  {
    title: "Fraflytning, Nørrebrogade 12, 3.tv",
    address: "Nørrebrogade 12, 3.tv, 2200 København N",
    type: "fraflytning",
    squareMeters: 65,
    status: "afsluttet",
    created: "2026-09-23",
    completed: "2026-10-15",
    quoteSent: "2026-09-24",
    quoteAccepted: "2026-09-26",
    historical: false,
    items: [
      { description: "Maling af vægge, lofter og træværk", trade: "maler", hours: 40, rate: 450, materials: 3_500, actualHours: 46, actualMaterials: 3_150 },
      { description: "Gulvafslibning og lakering", trade: "tømrer", hours: 18, rate: 550, materials: 2_100, actualHours: 20, actualMaterials: 2_450 },
      { description: "Slutrengøring", trade: "rengøring", hours: 10, rate: 380, materials: 700, actualHours: 9, actualMaterials: 800 },
    ],
  },
  {
    title: "Fraflytning, Vesterbrogade 44, 2.th",
    address: "Vesterbrogade 44, 2.th, 1620 København V",
    type: "fraflytning",
    squareMeters: 72,
    status: "afsluttet",
    created: "2026-09-09",
    completed: "2026-10-01",
    quoteSent: "2026-09-10",
    quoteAccepted: "2026-09-12",
    historical: true,
    items: [
      { description: "Maling af vægge, lofter og træværk", trade: "maler", hours: 44, rate: 475, materials: 4_100, actualHours: 50, actualMaterials: 4_700 },
      { description: "Gulvafslibning og lakering", trade: "tømrer", hours: 20, rate: 575, materials: 2_300, actualHours: 18, actualMaterials: 2_000 },
      { description: "Småreparationer: dørkarme, lister og stikkontakter", trade: "tømrer", hours: 5, rate: 575, materials: 325, actualHours: 6, actualMaterials: 380 },
    ],
  },
  {
    title: "Fraflytning, Østerbrogade 8, 1.sal",
    address: "Østerbrogade 8, 1.sal, 2100 København Ø",
    type: "fraflytning",
    squareMeters: 55,
    status: "afsluttet",
    created: "2026-08-31",
    completed: "2026-09-20",
    quoteSent: "2026-09-01",
    quoteAccepted: "2026-09-03",
    historical: true,
    items: [
      { description: "Maling af vægge, lofter og træværk", trade: "maler", hours: 34, rate: 425, materials: 2_950, actualHours: 38, actualMaterials: 3_400 },
      { description: "Gulvafslibning og lakering", trade: "tømrer", hours: 15, rate: 520, materials: 1_700, actualHours: 13, actualMaterials: 1_900 },
      { description: "Slutrengøring", trade: "rengøring", hours: 9, rate: 350, materials: 450, actualHours: 10, actualMaterials: 400 },
    ],
  },
  {
    title: "Renovering badeværelse, Amagerbrogade 22, st.",
    address: "Amagerbrogade 22, st., 2300 København S",
    type: "badeværelse",
    squareMeters: 8,
    status: "afsluttet",
    created: "2026-09-11",
    completed: "2026-10-10",
    quoteSent: "2026-09-12",
    quoteAccepted: "2026-09-15",
    historical: true,
    items: [
      { description: "Nyt afløb, vandinstallation og armaturer", trade: "VVS", hours: 24, rate: 595, materials: 12_720, actualHours: 27, actualMaterials: 14_900 },
      { description: "Membran og fliser på gulv og vægge", trade: "murer", hours: 36, rate: 545, materials: 14_380, actualHours: 41, actualMaterials: 12_600 },
      { description: "Maling af loft med vådrumsmaling", trade: "maler", hours: 6, rate: 450, materials: 300, actualHours: 5, actualMaterials: 350 },
    ],
  },
  {
    title: "Malerarbejde, Istedgade 15, 4.tv",
    address: "Istedgade 15, 4.tv, 1650 København V",
    type: "malerarbejde",
    squareMeters: 85,
    status: "afsluttet",
    created: "2026-09-16",
    completed: "2026-10-05",
    quoteSent: "2026-09-17",
    quoteAccepted: "2026-09-19",
    historical: true,
    items: [
      { description: "Spartling og slibning af vægge og lofter", trade: "maler", hours: 16, rate: 450, materials: 1_300, actualHours: 19, actualMaterials: 1_450 },
      { description: "Maling af vægge og lofter, 2 gange", trade: "maler", hours: 36, rate: 450, materials: 3_300, actualHours: 32, actualMaterials: 3_700 },
      { description: "Afdækning og oprydning", trade: "maler", hours: 4, rate: 450, materials: 200, actualHours: 4.5, actualMaterials: 230 },
    ],
  },
  {
    title: "Fraflytning, Jagtvej 33, 2.th",
    address: "Jagtvej 33, 2.th, 2200 København N",
    type: "fraflytning",
    squareMeters: 58,
    status: "i_gang",
    created: "2026-10-13",
    quoteSent: "2026-10-15",
    quoteAccepted: "2026-10-17",
    historical: false,
    items: [
      { description: "Maling af vægge, lofter og træværk", trade: "maler", hours: 36, rate: 450, materials: 3_300 },
      { description: "Gulvafslibning og lakering", trade: "tømrer", hours: 16, rate: 550, materials: 1_900 },
      { description: "Slutrengøring", trade: "rengøring", hours: 9, rate: 380, materials: 380 },
    ],
  },
  {
    title: "Renovering køkken, Nansensgade 7, 3.tv",
    address: "Nansensgade 7, 3.tv, 1366 København K",
    type: "køkken",
    squareMeters: 12,
    status: "afsluttet",
    created: "2026-09-30",
    completed: "2026-10-25",
    quoteSent: "2026-10-01",
    quoteAccepted: "2026-10-03",
    historical: false,
    items: [
      { description: "Nedtagning af gammelt køkken og montering af nye elementer", trade: "tømrer", hours: 28, rate: 550, materials: 1_600, actualHours: 31, actualMaterials: 1_850 },
      { description: "VVS-tilslutning af vask og opvaskemaskine", trade: "VVS", hours: 8, rate: 595, materials: 2_240, actualHours: 9, actualMaterials: 2_000 },
      { description: "El-tilslutning af hvidevarer og ny belysning", trade: "el", hours: 10, rate: 575, materials: 2_250, actualHours: 11, actualMaterials: 2_600 },
      { description: "Fliser over bordplade", trade: "murer", hours: 10, rate: 545, materials: 2_550, actualHours: 9, actualMaterials: 2_900 },
    ],
  },
];

// Kl. 12 dansk tid, så datoen er den samme i alle tidszoner, platformen viser den i.
const timestamp = (date: string) => new Date(`${date}T12:00:00+02:00`).toISOString();
const lineTotal = (i: SeedItem) => i.hours * i.rate + i.materials;

async function getOrgId(): Promise<string> {
  const { data, error } = await supabase().from("organizations").select("id").eq("name", ORG_NAME);
  if (error) throw new Error(`Kunne ikke hente organisationen: ${error.message}`);
  if (data?.length !== 1) throw new Error(`Forventede én organisation med navnet "${ORG_NAME}", fandt ${data?.length ?? 0}.`);
  return data[0]!.id as string;
}

async function count(table: "customers" | "projects", orgId: string): Promise<number> {
  const { count: n, error } = await constructionDb().from(table).select("id", { count: "exact", head: true }).eq("org_id", orgId);
  if (error) throw new Error(`Kunne ikke tælle ${table}: ${error.message}`);
  return n ?? 0;
}

// Sager slettes først: tilbud, linjeposter og koblinger til fakturaer følger med (ON DELETE CASCADE); derefter kunderne.
async function clean(orgId: string): Promise<void> {
  const [projects, customers] = await Promise.all([count("projects", orgId), count("customers", orgId)]);
  const deletedProjects = await constructionDb().from("projects").delete().eq("org_id", orgId);
  if (deletedProjects.error) throw new Error(`Kunne ikke slette sager: ${deletedProjects.error.message}`);
  const deletedCustomers = await constructionDb().from("customers").delete().eq("org_id", orgId);
  if (deletedCustomers.error) throw new Error(`Kunne ikke slette kunder: ${deletedCustomers.error.message}`);
  console.log(`Slettet: ${projects} sager (med tilbud og linjeposter) og ${customers} kunder i ${ORG_NAME}.`);
}

async function insert(table: "customers" | "projects" | "quotes" | "quote_items", rows: Record<string, unknown>[]): Promise<void> {
  const { error } = await constructionDb().from(table).insert(rows);
  if (error) throw new Error(`Kunne ikke indsætte i ${table}: ${error.message}`);
}

async function seed(orgId: string): Promise<void> {
  const existing = { projects: await count("projects", orgId), customers: await count("customers", orgId) };
  if (existing.projects || existing.customers) {
    throw new Error(`${ORG_NAME} har allerede ${existing.projects} sager og ${existing.customers} kunder. Kør med --clean først.`);
  }

  const customerId = randomUUID();
  const projectRows: Record<string, unknown>[] = [];
  const quoteRows: Record<string, unknown>[] = [];
  const itemRows: Record<string, unknown>[] = [];
  for (const p of PROJECTS) {
    const projectId = randomUUID();
    const quoteId = randomUUID();
    projectRows.push({
      id: projectId,
      org_id: orgId,
      customer_id: customerId,
      title: p.title,
      address: p.address,
      type: p.type,
      square_meters: p.squareMeters,
      status: p.status,
      created_at: timestamp(p.created),
      completed_at: p.completed ? timestamp(p.completed) : null,
    });
    quoteRows.push({
      id: quoteId,
      org_id: orgId,
      project_id: projectId,
      version: 1,
      total_amount: p.items.reduce((sum, i) => sum + lineTotal(i), 0),
      status: "accepteret",
      sent_at: timestamp(p.quoteSent),
      accepted_at: timestamp(p.quoteAccepted),
      notes: p.historical ? IMPORTED_QUOTE_NOTE : null,
      created_at: timestamp(p.quoteSent),
    });
    // created_at med 1 ms mellemrum bevarer linjernes rækkefølge (som createQuoteItems).
    const base = new Date(timestamp(p.quoteSent)).getTime();
    p.items.forEach((i, n) =>
      itemRows.push({
        id: randomUUID(),
        quote_id: quoteId,
        description: i.description,
        trade: i.trade,
        estimated_hours: i.hours,
        hourly_rate: i.rate,
        estimated_materials: i.materials,
        actual_hours: i.actualHours ?? null,
        actual_materials: i.actualMaterials ?? null,
        created_at: new Date(base + n).toISOString(),
      }),
    );
  }

  try {
    await insert("customers", [{ id: customerId, org_id: orgId, name: "Fjord Rådgivning A/S", contact_person: "Anne Holm", address: "Strandvejen 100, 2900 Hellerup" }]);
    await insert("projects", projectRows);
    await insert("quotes", quoteRows);
    await insert("quote_items", itemRows);
  } catch (err) {
    // Halvt indsatte data ryddes op, så scriptet kan køres igen.
    await constructionDb().from("projects").delete().eq("org_id", orgId).in("id", projectRows.map((r) => r.id as string));
    await constructionDb().from("customers").delete().eq("org_id", orgId).eq("id", customerId);
    throw err;
  }

  console.log(`Oprettet i ${ORG_NAME}: 1 kunde, ${projectRows.length} sager, ${quoteRows.length} tilbud, ${itemRows.length} linjeposter.`);
  for (const p of PROJECTS) {
    const total = p.items.reduce((sum, i) => sum + lineTotal(i), 0);
    console.log(`  ${p.status.padEnd(9)} ${p.title}: ${total.toLocaleString("da-DK")} kr. ekskl. moms${p.historical ? " (historik)" : ""}`);
  }

  // Statistikken hentes med selve tool'et (uden audit-log) som en aktiv bruger i organisationen.
  const user = (await getUsersByOrg(orgId)).find(hasAccess);
  const statsTool = constructionTools.find((t) => t.name === "get_project_type_stats");
  if (!user || !statsTool) throw new Error("Kunne ikke finde en aktiv bruger i organisationen eller get_project_type_stats.");
  const stats = await statsTool.run({ userId: user.email, accessToken: () => Promise.reject(new Error("Ikke brugt")) }, { type: "fraflytning" });
  console.log(`\nget_project_type_stats("fraflytning"):\n${stats}`);
}

try {
  const orgId = await getOrgId();
  if (process.argv.includes("--clean")) await clean(orgId);
  else await seed(orgId);
  process.exit(0);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
