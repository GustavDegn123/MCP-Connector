import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Sammenhængen i indbakke-flowet: afslag lukker sagen, svar på et tilbud genkendes, og mails kobles til den rigtige sag.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { markProjectLostIfNoOpenQuotes } = await import("../connectors/inbox/followups.js");
const { isReply } = await import("../jobs/inbox-scan.js");
const { listInboxItemsForProject, setInboxItemProcessed } = await import("../db/inbox.js");
const { inboxItemViews } = await import("../connectors/inbox/inbox-view.js");
const { getProject } = await import("../db/projects.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";

beforeEach(() => {
  fake.db = new FakeDatabase();
});

describe("afslag", () => {
  it("markerer sagen som tabt, når dens sidste åbne tilbud er afvist", async () => {
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Tag", status: "tilbud_sendt" }]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: project!.id, version: 1, status: "afvist" }]);
    expect(await markProjectLostIfNoOpenQuotes(ORG_A, quote!.id as string)).toBe(true);
    expect((await getProject(ORG_A, project!.id as string))?.status).toBe("annulleret");
  });

  it("lader sagen være, hvis den har et andet åbent tilbud eller er i gang", async () => {
    const [open, running] = fake.db.seed("construction.projects", [
      { org_id: ORG_A, title: "To tilbud", status: "tilbud_sendt" },
      { org_id: ORG_A, title: "I gang", status: "i_gang" },
    ]);
    const [rejected] = fake.db.seed("construction.quotes", [
      { org_id: ORG_A, project_id: open!.id, version: 1, status: "afvist" },
      { org_id: ORG_A, project_id: open!.id, version: 2, status: "sendt" },
    ]);
    const [rejectedRunning] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: running!.id, version: 1, status: "afvist" }]);
    expect(await markProjectLostIfNoOpenQuotes(ORG_A, rejected!.id as string)).toBe(false);
    expect(await markProjectLostIfNoOpenQuotes(ORG_A, rejectedRunning!.id as string)).toBe(false);
    expect((await getProject(ORG_A, open!.id as string))?.status).toBe("tilbud_sendt");
  });
});

describe("svar på tilbud", () => {
  it("genkender svar-emner på dansk, engelsk og tysk", () => {
    for (const subject of ["Re: Tilbud: Tag", "SV: Tilbud", "AW: Angebot", "VS: Tilbud", "  re:spørgsmål"]) expect(isReply(subject)).toBe(true);
    for (const subject of ["Tilbud på tag", "Reparation af tag", null]) expect(isReply(subject)).toBe(false);
  });
});

describe("sagens mails", () => {
  it("finder henvendelsen og kundesvar på sagens tilbud, nyeste først, kun i egen organisation", async () => {
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Badeværelse", status: "tilbud_sendt" }]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: project!.id, version: 1, status: "sendt" }]);
    fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "m1", classification: "lead", subject: "Nyt bad", project_id: project!.id, quote_id: quote!.id, processed: true, received_at: "2026-11-01T08:00:00Z", parsed_data: { customer_name: "Mette", project_type: "badeværelse" } },
      { org_id: ORG_A, outlook_message_id: "m2", classification: "quote_response", subject: "Re: Tilbud", quote_id: quote!.id, processed: false, received_at: "2026-11-05T08:00:00Z", parsed_data: { response_type: "question", confidence: 0.8, summary: "Spørger til fliser", lost_reason: null } },
      { org_id: ORG_A, outlook_message_id: "m3", classification: "other", subject: "Nyhedsbrev", processed: false, received_at: "2026-11-06T08:00:00Z" },
      { org_id: ORG_B, outlook_message_id: "m4", classification: "quote_response", subject: "Fremmed", quote_id: quote!.id, processed: false, received_at: "2026-11-07T08:00:00Z" },
    ]);

    const items = await listInboxItemsForProject(ORG_A, project!.id as string, [quote!.id as string]);
    expect(items.map((i) => i.subject)).toEqual(["Re: Tilbud", "Nyt bad"]);

    const views = await inboxItemViews(ORG_A, items);
    expect(views[0]).toMatchObject({ classification: "quote_response", response: { type: "question", summary: "Spørger til fliser" }, project: { id: project!.id, title: "Badeværelse" } });
    expect(views[1]).toMatchObject({ classification: "lead", lead: { customerName: "Mette", projectType: "badeværelse" }, project: { id: project!.id } });
  });

  it("kan markere en mail som håndteret, men ikke en anden organisations", async () => {
    const [mine, theirs] = fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "a", classification: "lead", processed: false },
      { org_id: ORG_B, outlook_message_id: "b", classification: "lead", processed: false },
    ]);
    expect((await setInboxItemProcessed(ORG_A, mine!.id as string, true))?.processed).toBe(true);
    expect(await setInboxItemProcessed(ORG_A, theirs!.id as string, true)).toBeNull();
  });
});
