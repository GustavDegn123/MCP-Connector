import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Tilbuds-agentens sprint 2: sag og tilbud fra en kundehenvendelse (create_quote_from_lead) og afsendelse af tilbuddet
// (send_quote_email). Databasen er in-memory, og Outlook-afsendelsen er mocket, så testene ser mailen og vedhæftningen.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  sent: [] as { token: string; args: { to: string[]; subject: string; body: string }; attachments: { name: string; contentType: string; content: Buffer }[] }[],
}));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.mock("../connectors/microsoft/mail.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/microsoft/mail.js")>()),
  sendMessage: async (token: string, args: (typeof fake.sent)[number]["args"], attachments: (typeof fake.sent)[number]["attachments"] = []) => {
    fake.sent.push({ token, args, attachments });
    return `Sendt til ${args.to.join(", ")}`;
  },
}));

const { createQuoteFromLead, findExistingCustomer, planQuoteFromLead } = await import("../connectors/inbox/quote-from-lead.js");
const { buildQuoteEmail, NO_PRICE_ERROR, sendQuoteEmail } = await import("../connectors/inbox/quote-email.js");
const { getInboxItem } = await import("../db/inbox.js");
const { getQuoteWithItems } = await import("../db/quotes.js");
const { updateQuoteItemFields } = await import("../db/quote-items.js");
const { getProject } = await import("../db/projects.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";

const LEAD = {
  customer_name: "Dinghy",
  contact_person: "Gustav Degn",
  contact_email: "support.dinghy@gmail.com",
  contact_phone: "20 30 40 50",
  address: "Valby",
  project_type: "Malerarbejde",
  description: "Maling af 3 lejligheder",
  area_m2: 210,
  urgency: "normal",
  special_requirements: ["Arbejdet skal udføres i weekender"],
  confidence: 0.9,
};

function seedLead(orgId: string, overrides: Record<string, unknown> = {}) {
  const [item] = fake.db.seed("inbox_items", [
    {
      org_id: orgId,
      outlook_message_id: `m-${Math.random()}`,
      classification: "lead",
      from_email: "support.dinghy@gmail.com",
      from_name: "Gustav Degn",
      subject: "Tilbud på maling",
      body_preview: "Hej, vi vil gerne have malet 3 lejligheder i Valby.",
      parsed_data: LEAD,
      received_at: "2026-11-02T08:00:00Z",
      processed: false,
      ...overrides,
    },
  ]);
  return item!.id as string;
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Malerfirmaet A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  fake.sent = [];
});

describe("create_quote_from_lead", () => {
  it("opretter kunde, sag, tilbud og én linje ud fra parsed_data og markerer henvendelsen som behandlet", async () => {
    const leadId = seedLead(ORG_A);
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: leadId, notes: "Pris er inkl. spartling" });

    expect(fake.db.rows("construction.customers")).toEqual([
      expect.objectContaining({ org_id: ORG_A, name: "Dinghy", contact_person: "Gustav Degn", email: "support.dinghy@gmail.com", phone: "20 30 40 50", address: "Valby" }),
    ]);
    expect(fake.db.rows("construction.projects")).toEqual([
      expect.objectContaining({ org_id: ORG_A, title: "Malerarbejde, Valby", type: "malerarbejde", address: "Valby", square_meters: 210, source: "inbox" }),
    ]);
    const project = fake.db.rows("construction.projects")[0]!;
    expect(project.notes).toContain("Maling af 3 lejligheder");
    expect(project.notes).toContain("Særlige krav: Arbejdet skal udføres i weekender");

    const quote = await getQuoteWithItems(ORG_A, result.quoteId);
    expect(quote?.quote).toMatchObject({ status: "udkast", notes: "Pris er inkl. spartling", totalAmount: 0 });
    expect(quote?.items).toEqual([expect.objectContaining({ id: result.quoteItemId, description: "Maling af 3 lejligheder", fixedPrice: null })]);

    expect(result).toMatchObject({ amountExclVat: null, amountText: "Intet beløb sat endnu — angiv pris", customer: { name: "Dinghy", existing: false } });
    expect(await getInboxItem(ORG_A, leadId)).toMatchObject({ processed: true, projectId: project.id, quoteId: result.quoteId });
  });

  it("price_override bliver linjens faste pris og tilbuddets total", async () => {
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A), price_override: 85_000 });
    expect(result.amountExclVat).toBe(85_000);
    expect((await getQuoteWithItems(ORG_A, result.quoteId))?.quote.totalAmount).toBe(85_000);
  });

  it("genbruger en eksisterende kunde med samme email og udfylder kun tomme felter", async () => {
    const [existing] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Dinghy ApS", email: "Support.Dinghy@gmail.com", phone: null, address: "Gammel adresse" }]);
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A) });
    expect(fake.db.rows("construction.customers")).toHaveLength(1);
    expect(result.customer).toMatchObject({ id: existing!.id, existing: true, phone: "20 30 40 50" });
    expect(fake.db.rows("construction.customers")[0]).toMatchObject({ name: "Dinghy ApS", address: "Gammel adresse" });
  });

  it("genbruger en kunde med samme navn uden email, men ikke en navnebror med en anden email", async () => {
    const customers = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Dinghy A/S", email: null }]);
    expect(findExistingCustomer(customers as never, "dinghy", "ny@kunde.dk")).toMatchObject({ matchedOn: "navn" });
    fake.db.rows("construction.customers")[0]!.email = "en.anden@firma.dk";
    expect(findExistingCustomer(fake.db.rows("construction.customers") as never, "dinghy", "ny@kunde.dk")).toBeNull();
  });

  it("afviser en henvendelse, der er behandlet eller ikke er et lead", async () => {
    const processed = seedLead(ORG_A, { processed: true });
    const invoice = seedLead(ORG_A, { classification: "invoice" });
    await expect(createQuoteFromLead(ORG_A, { inbox_item_id: processed })).rejects.toThrow("allerede behandlet");
    await expect(createQuoteFromLead(ORG_A, { inbox_item_id: invoice })).rejects.toThrow("ikke en kundehenvendelse");
    expect(fake.db.rows("construction.projects")).toHaveLength(0);
  });

  it("uden parsed_data bruges afsender og emne", async () => {
    const plan = await planQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A, { parsed_data: null }) });
    expect(plan.customer).toEqual({ new: expect.objectContaining({ name: "Gustav Degn", email: "support.dinghy@gmail.com" }) });
    expect(plan.project.title).toBe("Tilbud på maling");
  });
});

describe("send_quote_email", () => {
  it("afviser et tilbud uden pris (null eller 0)", async () => {
    const { quoteId, quoteItemId } = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A) });
    await expect(sendQuoteEmail(ORG_A, "token", { quote_id: quoteId })).rejects.toThrow(NO_PRICE_ERROR);
    await updateQuoteItemFields(ORG_A, quoteItemId, { fixedPrice: 0 });
    await expect(sendQuoteEmail(ORG_A, "token", { quote_id: quoteId })).rejects.toThrow(NO_PRICE_ERROR);
    expect(fake.sent).toHaveLength(0);
  });

  it("sender standardmailen med PDF'en til kunden og sætter tilbuddet til sendt", async () => {
    const { quoteId, quoteItemId, projectId } = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A) });
    await updateQuoteItemFields(ORG_A, quoteItemId, { fixedPrice: 85_000 });

    const result = await sendQuoteEmail(ORG_A, "token-a", { quote_id: quoteId });
    expect(result).toMatchObject({ sent: true, message: "Tilbud sendt til support.dinghy@gmail.com", status: "sendt" });
    expect(result.sentAt).toEqual(expect.any(String));

    const [mail] = fake.sent;
    expect(mail!.token).toBe("token-a");
    expect(mail!.args.to).toEqual(["support.dinghy@gmail.com"]);
    expect(mail!.args.subject).toBe("Tilbud: Malerarbejde — Dinghy");
    expect(mail!.args.body).toContain("Kære Gustav Degn,");
    expect(mail!.args.body).toContain("vores tilbud på Maling af 3 lejligheder.");
    expect(mail!.args.body).toContain("Tilbudssum: 85.000 kr. ekskl. moms");
    expect(mail!.args.body).toContain("gældende i 30 dage");
    expect(mail!.args.body.trimEnd().endsWith("Malerfirmaet A")).toBe(true);
    expect(mail!.attachments).toHaveLength(1);
    expect(mail!.attachments[0]).toMatchObject({ contentType: "application/pdf", name: expect.stringMatching(/^tilbud-.+\.pdf$/) });
    expect(mail!.attachments[0]!.content.subarray(0, 4).toString()).toBe("%PDF");

    expect((await getQuoteWithItems(ORG_A, quoteId))?.quote.status).toBe("sendt");
    expect((await getProject(ORG_A, projectId))?.status).toBe("tilbud_sendt");
  });

  it("bruger kontaktmailen fra henvendelsen, når kunden ingen email har, og custom_message som tekst", async () => {
    const { quoteId, customer } = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A), price_override: 1_000 });
    fake.db.rows("construction.customers").find((c) => c.id === customer.id)!.email = null;
    const mail = await buildQuoteEmail(ORG_A, { quote_id: quoteId, custom_message: "Hej Gustav, her er tilbuddet." });
    expect(mail).toMatchObject({ to: "support.dinghy@gmail.com", body: "Hej Gustav, her er tilbuddet." });
  });
});

describe("org-isolation", () => {
  it("org A kan ikke oprette tilbud fra org B's henvendelse", async () => {
    const leadB = seedLead(ORG_B);
    await expect(createQuoteFromLead(ORG_A, { inbox_item_id: leadB })).rejects.toThrow("Henvendelsen findes ikke.");
    expect(fake.db.rows("construction.customers")).toHaveLength(0);
    expect(fake.db.rows("construction.projects")).toHaveLength(0);
    expect((await getInboxItem(ORG_B, leadB))?.processed).toBe(false);
  });

  it("org A kan ikke sende org B's tilbud", async () => {
    const { quoteId } = await createQuoteFromLead(ORG_B, { inbox_item_id: seedLead(ORG_B), price_override: 50_000 });
    await expect(sendQuoteEmail(ORG_A, "token-a", { quote_id: quoteId })).rejects.toThrow("Tilbuddet findes ikke.");
    expect(fake.sent).toHaveLength(0);
    expect((await getQuoteWithItems(ORG_B, quoteId))?.quote.status).toBe("udkast");
  });

  it("kunder matches kun inden for organisationen", async () => {
    fake.db.seed("construction.customers", [{ org_id: ORG_B, name: "Dinghy", email: "support.dinghy@gmail.com" }]);
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A) });
    expect(result.customer.existing).toBe(false);
    expect(fake.db.rows("construction.customers").filter((c) => c.org_id === ORG_A)).toHaveLength(1);
  });
});
