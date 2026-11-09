import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Fakturering pr. sag i oversigten: koblede fakturaer i DKK inkl. moms, uden kladder og andre valutaer.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { getProjectDetail, listProjectOverviews } = await import("../db/project-overview.js");
const { invoicingTotals } = await import("../db/project-invoices.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const invoice = (fields: Record<string, unknown>) => ({ id: "i", orgId: ORG_A, source: "dinero", externalId: "x", syncedAt: "", ...fields });

describe("invoicingTotals", () => {
  it("deler fakturerede beløb i betalt, udestående og forfaldent", () => {
    const totals = invoicingTotals(
      [
        invoice({ amount: 10_000, status: "paid" }),
        invoice({ amount: 5_000, status: "sent", dueDate: "2026-12-01" }),
        invoice({ amount: 2_500, status: "sent", dueDate: "2026-10-01" }),
      ],
      "2026-11-09",
    );
    expect(totals).toEqual({ invoiceCount: 3, invoiced: 17_500, paid: 10_000, outstanding: 7_500, overdue: 2_500 });
  });

  it("springer kladder og fakturaer i andre valutaer over og giver null uden fakturaer", () => {
    expect(invoicingTotals([invoice({ amount: 1_000, status: "draft" }), invoice({ amount: 1_000, status: "paid", currency: "EUR" })])).toBeNull();
    expect(invoicingTotals([])).toBeNull();
  });
});

describe("listProjectOverviews", () => {
  beforeEach(() => {
    fake.db = new FakeDatabase();
  });

  it("lægger koblede fakturaer på den rigtige sag og kun fra egen organisation", async () => {
    const [billed, open] = fake.db.seed("construction.projects", [
      { org_id: ORG_A, title: "Faktureret", status: "afsluttet" },
      { org_id: ORG_A, title: "Ufaktureret", status: "i_gang" },
    ]);
    const [paid, foreign] = fake.db.seed("sync.invoices", [
      { org_id: ORG_A, source: "dinero", external_id: "a1", amount: 12_500, status: "paid" },
      { org_id: ORG_B, source: "dinero", external_id: "b1", amount: 99_000, status: "paid" },
    ]);
    fake.db.seed("construction.project_invoice_links", [
      { org_id: ORG_A, project_id: billed!.id, invoice_id: paid!.id, linked_by: "manual" },
      // En kobling til en faktura fra en anden organisation må ikke tælle med.
      { org_id: ORG_A, project_id: open!.id, invoice_id: foreign!.id, linked_by: "manual" },
    ]);

    const overviews = await listProjectOverviews(ORG_A);
    const byTitle = Object.fromEntries(overviews.map((p) => [p.title, p]));
    expect(byTitle.Faktureret?.invoicing).toMatchObject({ invoiced: 12_500, paid: 12_500, outstanding: 0 });
    expect(byTitle.Ufaktureret?.invoicing).toBeNull();
  });
});

describe("getProjectDetail: tidslinje", () => {
  beforeEach(() => {
    fake.db = new FakeDatabase();
  });

  it("samler oprettelse, tilbud, opfølgning, faktura og afslutning, nyeste først", async () => {
    const [project] = fake.db.seed("construction.projects", [
      { org_id: ORG_A, title: "Bad", status: "afsluttet", source: "inbox", created_at: "2026-09-01T08:00:00Z", completed_at: "2026-10-20T15:00:00Z" },
    ]);
    const [quote] = fake.db.seed("construction.quotes", [
      { org_id: ORG_A, project_id: project!.id, version: 1, status: "accepteret", total_amount: 50_000, created_at: "2026-09-02T09:00:00Z", sent_at: "2026-09-02T10:00:00Z", accepted_at: "2026-09-10T12:00:00Z" },
    ]);
    fake.db.seed("construction.quote_followups", [{ org_id: ORG_A, quote_id: quote!.id, followup_number: 1, sent_at: "2026-09-07T09:00:00Z" }]);
    const [invoice] = fake.db.seed("sync.invoices", [
      { org_id: ORG_A, source: "dinero", external_id: "a1", invoice_number: "1042", amount: 62_500, status: "paid", invoice_date: "2026-10-21", paid_date: "2026-10-30" },
    ]);
    fake.db.seed("construction.project_invoice_links", [{ org_id: ORG_A, project_id: project!.id, invoice_id: invoice!.id, linked_by: "manual" }]);

    const detail = await getProjectDetail(ORG_A, project!.id as string);
    expect(detail?.source).toBe("inbox");
    expect(detail?.timeline.map((e) => e.kind)).toEqual(["invoice_paid", "invoice", "completed", "quote_accepted", "followup", "quote_sent", "quote_created", "created"]);
    expect(detail?.timeline.find((e) => e.kind === "followup")).toMatchObject({ quoteVersion: 1, followupNumber: 1 });
    expect(detail?.invoicing).toMatchObject({ invoiced: 62_500, outstanding: 0 });
  });
});
