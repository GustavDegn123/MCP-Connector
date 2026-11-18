import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Tilbudssiden (/quotes/:id): samling af henvendelse, tilbud og agent-handlinger, brugerens rettelser og "Send til godkendelse",
// der lægger tilbudsmailen (quote_send) på Godkendelser-siden. Databasen er in-memory; BBR-opslaget er mocket.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.mock("../connectors/bbr/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/bbr/api.js")>()),
  lookupBbr: async () => ({ found: false }),
}));

const { getQuotePage, linesFromQuoteItems, priceTotals, pricedQuoteItems, QuotePageError, submitQuoteForApproval, QUOTE_SECTIONS } = await import("../connectors/quotes/quote-page.js");
const { saveWorkspace, getWorkspace, addQuoteComment, listQuoteComments, workspacePatchSchema } = await import("../db/quote-page.js");
const { createQuoteFromLead } = await import("../connectors/inbox/quote-from-lead.js");
const { getQuoteWithItems } = await import("../db/quotes.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER = { id: "u1", email: "ejer@firma.dk", displayName: "Ejer Hansen" } as never;

const LEAD = {
  customer_name: "Lyngby Ejendomme A/S",
  contact_person: "Mette Lund",
  contact_email: "mette@lyngby-ejendomme.dk",
  contact_phone: "20 30 40 50",
  address: "Lyngby Hovedgade 1",
  project_type: "Tilbygning",
  description: "Tilbygning 32 m²",
  area_m2: 32,
  urgency: "normal",
  special_requirements: ["Adgang via gården"],
  confidence: 0.9,
};

function seedLead(orgId: string, overrides: Record<string, unknown> = {}) {
  const [item] = fake.db.seed("inbox_items", [
    {
      org_id: orgId,
      outlook_message_id: `m-${Math.random()}`,
      classification: "lead",
      from_email: "mette@lyngby-ejendomme.dk",
      from_name: "Mette Lund",
      subject: "Tilbygning",
      body_preview: "Vi vil gerne have et tilbud på en tilbygning.",
      parsed_data: LEAD,
      received_at: "2026-11-02T08:00:00Z",
      processed: false,
      created_at: "2026-11-02T08:00:00Z",
      ...overrides,
    },
  ]);
  return item!.id as string;
}

const LINES = [
  { id: "l1", category: "Konstruktion", description: "Fundament", quantity: 32, unit: "m²", unitPrice: 1000, basis: "Prisliste 2026" },
  { id: "l2", category: "Underentreprenører", description: "El-installation", quantity: 1, unit: "sum", unitPrice: 18_000, basis: null },
];

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Byggefirmaet A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
});

describe("priser", () => {
  it("lægger risikotillæg på den direkte omkostning og avance på begge", () => {
    expect(priceTotals(LINES, 5, 10)).toEqual({ direct: 50_000, riskPercent: 5, risk: 2500, marginPercent: 10, margin: 5250, total: 57_750 });
  });

  it("fordeler tillæg og avance på tilbudslinjerne, så de summer til den samlede pris", () => {
    const totals = priceTotals(LINES, 3.3, 7.7);
    const items = pricedQuoteItems(LINES, totals);
    expect(items.reduce((s, i) => s + (i.fixedPrice ?? 0), 0)).toBe(Math.round(totals.total));
    expect(items[0]).toMatchObject({ description: "Fundament (32 m²)", trade: "Konstruktion" });
    expect(items[1]!.description).toBe("El-installation");
  });

  it("viser tilbudslinjer på timer som timer × timepris og andre som én samlet post", () => {
    const base = { quoteId: "q", actualHours: null, actualMaterials: null, createdAt: "", priceSource: null };
    const lines = linesFromQuoteItems(
      [
        { ...base, id: "a", description: "Tømrer", trade: "tømrer", estimatedHours: 10, hourlyRate: 500, estimatedMaterials: null, fixedPrice: null },
        { ...base, id: "b", description: "Samlet", trade: null, estimatedHours: null, hourlyRate: null, estimatedMaterials: 200, fixedPrice: 1000 },
      ],
      "Prisregel: tilbygning",
    );
    expect(lines).toEqual([
      { id: "a", category: "Tømrer", description: "Tømrer", quantity: 10, unit: "timer", unitPrice: 500, basis: "Prisregel: tilbygning", source: null },
      { id: "b", category: "Øvrigt", description: "Samlet", quantity: 1, unit: "sum", unitPrice: 1200, basis: "Prisregel: tilbygning", source: null },
    ]);
  });
});

describe("GET /api/quotes/:id", () => {
  it("viser en henvendelse uden tilbud med kontaktdata og tomme sektioner", async () => {
    const leadId = seedLead(ORG_A);
    const page = await getQuotePage(ORG_A, leadId);
    expect(page).toMatchObject({
      id: leadId,
      quoteType: "enterprise",
      sections: QUOTE_SECTIONS.enterprise,
      header: { leadId, quoteId: null, customer: "Lyngby Ejendomme A/S", stage: { key: "draft", label: "Kladde" }, createdAt: "2026-11-02T08:00:00Z" },
      review: {
        contract: { contract: null, contact: { name: "Mette Lund", email: "mette@lyngby-ejendomme.dk", phone: "20 30 40 50" }, address: "Lyngby Hovedgade 1" },
        payment: { contractForm: null, milestones: null },
        findings: null,
        questions: null,
        requirements: ["Adgang via gården"],
      },
      pricing: { lines: null, source: null, confirmed: null, totals: { total: 0 } },
      subcontractors: { groups: null, lines: null },
      letter: { reservations: null, text: null, context: { companyName: "Byggefirmaet A", contactPerson: "Mette Lund" } },
      approval: { action: null, locked: false },
      erp: null,
    });
    expect(page!.review.correspondence).toEqual([expect.objectContaining({ id: leadId, direction: "in", subject: "Tilbygning" })]);
  });

  it("finder samme tilbud via henvendelsens og tilbuddets id, med tilbuddets linjer som poster", async () => {
    const leadId = seedLead(ORG_A);
    const created = await createQuoteFromLead(ORG_A, { inbox_item_id: leadId, price_override: 85_000 });
    const byLead = await getQuotePage(ORG_A, leadId);
    const byQuote = await getQuotePage(ORG_A, created.quoteId);
    expect(byQuote!.id).toBe(leadId);
    expect(byLead!.header).toEqual(byQuote!.header);
    expect(byLead!.pricing).toMatchObject({ source: "agent", lines: [expect.objectContaining({ quantity: 1, unit: "sum", unitPrice: 85_000 })], totals: { total: 85_000 } });
  });

  it("giver null for et andet firmas tilbud og for ukendte id'er", async () => {
    const leadId = seedLead(ORG_A);
    expect(await getQuotePage(ORG_B, leadId)).toBeNull();
    expect(await getQuotePage(ORG_A, "00000000-0000-0000-0000-000000000999")).toBeNull();
  });

  it("tilbudstypen styrer trinene", async () => {
    const leadId = seedLead(ORG_A);
    await saveWorkspace(ORG_A, leadId, { quoteType: "simple" }, "ejer");
    expect((await getQuotePage(ORG_A, leadId))!.sections).toEqual(["pricing", "letter", "approval"]);
  });
});

describe("arbejdsdata og kommentarer", () => {
  it("bekræftelsen stemples og nulstilles, når posterne rettes bagefter", async () => {
    const leadId = seedLead(ORG_A);
    const confirmed = await saveWorkspace(ORG_A, leadId, { lines: LINES, quantitiesConfirmed: true }, "Ejer Hansen");
    expect(confirmed.data).toMatchObject({ quantitiesConfirmed: true, quantitiesConfirmedBy: "Ejer Hansen" });
    await saveWorkspace(ORG_A, leadId, { riskPercent: 5 }, "Ejer Hansen");
    expect((await getWorkspace(ORG_A, leadId)).data.quantitiesConfirmed).toBe(true);
    await saveWorkspace(ORG_A, leadId, { lines: [{ ...LINES[0]!, quantity: 40 }] }, "Ejer Hansen");
    expect((await getWorkspace(ORG_A, leadId)).data).toMatchObject({ quantitiesConfirmed: false, quantitiesConfirmedBy: null });
  });

  it("afviser ugyldige poster", () => {
    expect(workspacePatchSchema.safeParse({ lines: [{ ...LINES[0], quantity: -1 }] }).success).toBe(false);
    expect(workspacePatchSchema.safeParse({ quoteType: "kæmpe" }).success).toBe(false);
  });

  it("gemmer kommentarer pr. tilbud og organisation", async () => {
    const leadId = seedLead(ORG_A);
    await addQuoteComment(ORG_A, leadId, { userName: "Ejer Hansen", contextLabel: "Linje 1 · Fundament", text: "Tjek jordbundsforhold" });
    expect(await listQuoteComments(ORG_A, leadId)).toEqual({
      available: true,
      comments: [expect.objectContaining({ userName: "Ejer Hansen", contextLabel: "Linje 1 · Fundament", text: "Tjek jordbundsforhold" })],
    });
    expect((await listQuoteComments(ORG_B, leadId)).comments).toEqual([]);
  });
});

describe("Send til godkendelse", () => {
  it("kræver bekræftede mængder", async () => {
    const leadId = seedLead(ORG_A);
    await saveWorkspace(ORG_A, leadId, { lines: LINES }, "ejer");
    await expect(submitQuoteForApproval(USER, ORG_A, leadId, "Kære Mette")).rejects.toBeInstanceOf(QuotePageError);
  });

  it("opretter tilbuddet fra henvendelsen og en ventende quote_send; et nyt forsøg retter samme handling", async () => {
    const leadId = seedLead(ORG_A);
    await saveWorkspace(ORG_A, leadId, { lines: LINES, riskPercent: 5, marginPercent: 10, quantitiesConfirmed: true }, "ejer");
    const letter = "Kære Mette,\n\nTilbudssum: 57.750 kr. ekskl. moms\n\nMed venlig hilsen\nByggefirmaet A";
    const first = await submitQuoteForApproval(USER, ORG_A, leadId, letter);
    expect(first).toMatchObject({ updated: false, totalExclVat: 57_750 });

    const quote = await getQuoteWithItems(ORG_A, first.quoteId);
    expect(quote!.items.reduce((sum, i) => sum + (i.fixedPrice ?? 0), 0)).toBe(57_750);
    const actions = fake.db.rows("agent_actions");
    expect(actions).toEqual([
      expect.objectContaining({
        org_id: ORG_A,
        action_type: "quote_send",
        status: "pending_approval",
        inbox_item_id: leadId,
        related_ids: expect.objectContaining({ lead_id: leadId, quote_id: first.quoteId }),
        draft_content: expect.objectContaining({ to: "mette@lyngby-ejendomme.dk", body: letter, totalExclVat: 57_750, priceSource: "user" }),
      }),
    ]);

    const page = await getQuotePage(ORG_A, leadId);
    expect(page!.header.stage.key).toBe("approval");
    expect(page!.approval.action).toMatchObject({ id: first.actionId, status: "pending_approval" });

    await saveWorkspace(ORG_A, leadId, { lines: [LINES[0]!], quantitiesConfirmed: true }, "ejer");
    const second = await submitQuoteForApproval(USER, ORG_A, leadId, letter);
    expect(second).toMatchObject({ updated: true, actionId: first.actionId, quoteId: first.quoteId });
    expect(fake.db.rows("agent_actions")).toHaveLength(1);
    expect((await getQuoteWithItems(ORG_A, first.quoteId))!.items.map((i) => i.description)).toEqual(["Fundament (32 m²)"]);
  });
});
