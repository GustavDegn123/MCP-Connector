import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Serveren bruger Supabase' service-nøgle, så org-isolationen ligger alene i db-lagets org_id-filtre.
// Her testes de rigtige db-funktioner mod en in-memory database med to organisationer.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { getProjects, getProject, updateProject } = await import("../db/projects.js");
const { getQuoteWithItems, getQuotes } = await import("../db/quotes.js");
const { getQuoteItems, updateQuoteItem, deleteQuoteItem } = await import("../db/quote-items.js");
const { getUnbilledProjects, linkInvoiceToProject } = await import("../db/project-invoices.js");
const { getSyncedInvoices, getSyncedContacts } = await import("../db/sync.js");
const { getCustomers, getCustomer } = await import("../db/customers.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";

// Én kunde, én afsluttet og én igangværende sag, ét tilbud med to linjer og én Dinero-faktura pr. organisation.
function seedOrg(db: FakeDatabase, orgId: string, label: string) {
  const [customer] = db.seed("construction.customers", [{ org_id: orgId, name: `Kunde ${label}` }]);
  const [done, running] = db.seed("construction.projects", [
    { org_id: orgId, customer_id: customer!.id, title: `Afsluttet ${label}`, status: "afsluttet", completed_at: "2026-10-01T10:00:00Z" },
    { org_id: orgId, customer_id: customer!.id, title: `I gang ${label}`, status: "i_gang" },
  ]);
  const [quote] = db.seed("construction.quotes", [{ org_id: orgId, project_id: done!.id, version: 1, status: "accepteret", total_amount: 10_000 }]);
  const items = db.seed("construction.quote_items", [
    { quote_id: quote!.id, description: `Maling ${label}`, estimated_hours: 10, hourly_rate: 500, estimated_materials: 2_000 },
    { quote_id: quote!.id, description: `Gulv ${label}`, estimated_hours: 6, hourly_rate: 500, estimated_materials: 0 },
  ]);
  const [invoice] = db.seed("sync.invoices", [
    { org_id: orgId, source: "dinero", external_id: `inv-${label}`, invoice_number: label, amount: 12_500, invoice_date: "2026-10-05" },
  ]);
  db.seed("sync.contacts", [{ org_id: orgId, source: "dinero", external_id: `c-${label}`, name: `Kontakt ${label}` }]);
  return { customer: customer!, done: done!, running: running!, quote: quote!, items, invoice: invoice! };
}

let a: ReturnType<typeof seedOrg>;
let b: ReturnType<typeof seedOrg>;

beforeEach(() => {
  fake.db = new FakeDatabase();
  a = seedOrg(fake.db, ORG_A, "A");
  b = seedOrg(fake.db, ORG_B, "B");
});

describe("org-isolation", () => {
  it("getProjects returnerer kun organisationens egne sager", async () => {
    const projects = await getProjects(ORG_A);
    expect(projects.map((p) => p.title).sort()).toEqual(["Afsluttet A", "I gang A"]);
    expect(projects.every((p) => p.orgId === ORG_A)).toBe(true);
  });

  it("en sag fra en anden organisation findes ikke og kan ikke ændres", async () => {
    expect(await getProject(ORG_A, b.done.id as string)).toBeNull();
    expect(await updateProject(ORG_A, b.done.id as string, { status: "annulleret" })).toBeNull();
    expect((await getProject(ORG_B, b.done.id as string))?.status).toBe("afsluttet");
  });

  it("getQuoteWithItems giver null for et tilbud fra en anden organisation", async () => {
    expect(await getQuoteWithItems(ORG_A, b.quote.id as string)).toBeNull();
    expect((await getQuoteWithItems(ORG_B, b.quote.id as string))?.items).toHaveLength(2);
    expect((await getQuotes(ORG_A)).map((q) => q.id)).toEqual([a.quote.id]);
  });

  it("linjeposter fra en anden organisations tilbud kan hverken læses, ændres eller slettes", async () => {
    const itemB = b.items[0]!.id as string;
    expect(await getQuoteItems(ORG_A, b.quote.id as string)).toEqual([]);
    expect(await updateQuoteItem(ORG_A, itemB, { estimatedHours: 999 })).toBeNull();
    expect(await deleteQuoteItem(ORG_A, itemB)).toBe(false);
    expect((await getQuoteItems(ORG_B, b.quote.id as string)).find((i) => i.id === itemB)?.estimatedHours).toBe(10);
  });

  it("getUnbilledProjects indeholder kun organisationens egne sager", async () => {
    const unbilled = await getUnbilledProjects(ORG_A);
    expect(unbilled.map((u) => u.project.title).sort()).toEqual(["Afsluttet A", "I gang A"]);
    expect(unbilled.find((u) => u.project.id === a.done.id)?.customerName).toBe("Kunde A");
  });

  it("en faktura fra en anden organisation kan ikke kobles til en sag", async () => {
    await expect(linkInvoiceToProject(ORG_A, a.done.id as string, b.invoice.id as string)).rejects.toThrow("Fakturaen findes ikke");
    await expect(linkInvoiceToProject(ORG_A, b.done.id as string, a.invoice.id as string)).rejects.toThrow("Sagen findes ikke");
  });

  it("getSyncedInvoices og getSyncedContacts returnerer kun organisationens egne data", async () => {
    expect((await getSyncedInvoices(ORG_A, "dinero")).map((i) => i.invoiceNumber)).toEqual(["A"]);
    expect((await getSyncedInvoices(ORG_A)).every((i) => i.orgId === ORG_A)).toBe(true);
    expect((await getSyncedContacts(ORG_A)).map((c) => c.name)).toEqual(["Kontakt A"]);
  });

  it("kunder fra en anden organisation findes ikke", async () => {
    expect((await getCustomers(ORG_A)).map((c) => c.name)).toEqual(["Kunde A"]);
    expect(await getCustomer(ORG_A, b.customer.id as string)).toBeNull();
  });
});
