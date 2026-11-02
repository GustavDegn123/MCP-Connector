import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Sync af regnskabsdata: upserts på (org_id, source, external_id), trimning af kontaktnavne og hvilke Dinero-fakturaer,
// der skal have deres linjer hentet. Kører mod en in-memory database.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { getSyncedContacts, getSyncedInvoices, invoiceState, upsertContacts, upsertInvoices } = await import("../db/sync.js");
const { needsDetails } = await import("../jobs/sync-dinero.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";

beforeEach(() => {
  fake.db = new FakeDatabase();
});

describe("upsert", () => {
  it("opdaterer en eksisterende række med samme (org_id, source, external_id) i stedet for at lave en dublet", async () => {
    await upsertContacts(ORG_A, "dinero", [{ externalId: "c1", data: { name: "Fjord Rådgivning", email: "gammel@example.com" } }]);
    await upsertContacts(ORG_A, "dinero", [{ externalId: "c1", data: { name: "Fjord Rådgivning A/S", email: "ny@example.com" } }]);
    const contacts = await getSyncedContacts(ORG_A, "dinero");
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ name: "Fjord Rådgivning A/S", email: "ny@example.com" });
  });

  it("samme external_id i en anden kilde eller organisation er en anden række", async () => {
    await upsertInvoices(ORG_A, "dinero", [{ externalId: "1", data: { invoiceNumber: "1", amount: 100 } }]);
    await upsertInvoices(ORG_A, "economic", [{ externalId: "1", data: { invoiceNumber: "1", amount: 200 } }]);
    await upsertInvoices(ORG_B, "dinero", [{ externalId: "1", data: { invoiceNumber: "1", amount: 300 } }]);
    await upsertInvoices(ORG_A, "dinero", [{ externalId: "1", data: { invoiceNumber: "1", amount: 150 } }]);
    expect(fake.db.rows("sync.invoices")).toHaveLength(3);
    expect((await getSyncedInvoices(ORG_A, "dinero")).map((i) => i.amount)).toEqual([150]);
  });

  it("sætter synced_at ved hver upsert", async () => {
    await upsertContacts(ORG_A, "dinero", [{ externalId: "c1", data: { name: "Fjord" } }]);
    expect(fake.db.rows("sync.contacts")[0]!.synced_at).toEqual(expect.any(String));
  });
});

describe("kontaktnavne", () => {
  it("trimmes, så ' Fjord Rådgivning A/S ' gemmes uden mellemrum i enderne", async () => {
    await upsertContacts(ORG_A, "dinero", [{ externalId: "c1", data: { name: "  Fjord Rådgivning A/S " } }]);
    expect((await getSyncedContacts(ORG_A, "dinero"))[0]!.name).toBe("Fjord Rådgivning A/S");
  });
});

describe("needsDetails (Dinero-fakturalinjer)", () => {
  const item = { Guid: "g1", Number: 7, Status: "Booked", TotalInclVat: 1_250, Date: "2026-10-01", PaymentDate: "2026-10-09", ContactGuid: "c1", Currency: "DKK" };
  const stored = { invoiceNumber: "7", status: "Booked", amount: 1_250, invoiceDate: "2026-10-01", dueDate: "2026-10-09", lines: [{ Description: "Maling" }] };
  const list = item as unknown as Parameters<typeof needsDetails>[0];

  it("er true for en ny faktura", () => {
    expect(needsDetails(list, undefined)).toBe(true);
  });

  it("er true, når den gemte faktura ikke har linjer", () => {
    expect(needsDetails(list, { ...stored, lines: null })).toBe(true);
  });

  it("er false for en uændret faktura", () => {
    expect(needsDetails(list, stored)).toBe(false);
  });

  it.each([
    ["status", { status: "Paid" }],
    ["beløb", { amount: 1_000 }],
    ["fakturadato", { invoiceDate: "2026-09-30" }],
    ["forfaldsdato", { dueDate: "2026-10-20" }],
  ])("er true, når %s er ændret", (_label, change) => {
    expect(needsDetails(list, { ...stored, ...change })).toBe(true);
  });

  it("er altid true for kladder, som kan ændres frit", () => {
    expect(needsDetails({ ...item, Status: "Draft" } as unknown as Parameters<typeof needsDetails>[0], stored)).toBe(true);
  });
});

describe("fakturastatus på tværs af kilder", () => {
  it.each([
    [{ status: "Paid" }, "paid"],
    [{ status: "OverPaid" }, "paid"],
    [{ status: "paid" }, "paid"],
    [{ status: "Draft" }, "draft"],
    [{ status: "Overdue" }, "overdue"],
    [{ status: "Booked", dueDate: "2026-10-01" }, "overdue"],
    [{ status: "sent", dueDate: "2026-12-01" }, "sent"],
  ])("%o → %s", (invoice, expected) => {
    expect(invoiceState(invoice, "2026-11-01")).toBe(expected);
  });
});
