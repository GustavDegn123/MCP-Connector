import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Agent-siden: salgsagenten (status, seneste kørsel, pipeline-tal) og estimeringsagenten, og en samlet aktivitetslog med links
// til projekter, kun for egen organisation.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, mailboxes: [] as { orgId: string; userId: string }[], outlook: false }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => fake.mailboxes,
}));
vi.mock("../db/users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/users.js")>()),
  getConnectorStatus: async (emails: string[]) => new Map(emails.map((e) => [e, { outlook: fake.outlook }])),
}));

const { getAgentsPage, manualScanSummary } = await import("../connectors/inbox/agents.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const user = {
  id: "u1",
  email: "gustav@degnbyg.dk",
  displayName: "Gustav",
  role: "org_admin",
  orgId: ORG_A,
  organization: { id: ORG_A, name: "Degn Byg", slug: "degn", plan: "pro", active: true, enabledPersonalConnectors: ["outlook"] },
} as any;
const recent = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.mailboxes = [];
  fake.outlook = false;
});

describe("getAgentsPage", () => {
  it("samler kørsler, agent-handlinger og audit-handlinger, nyeste først, med links til projektet", async () => {
    fake.mailboxes = [{ orgId: ORG_A, userId: user.email }];
    fake.outlook = true;
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Tagrenovering", status: "tilbud_sendt" }]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: project!.id, version: 1, status: "sendt" }]);
    fake.db.seed("sync.sync_jobs", [
      { org_id: ORG_A, connector: "outlook", entity: "inbox-scan", status: "completed", records_synced: 10, started_at: recent(62), completed_at: recent(60), created_at: recent(62) },
    ]);
    fake.db.seed("inbox_items", [
      { org_id: ORG_A, classification: "lead", created_at: recent(61) },
      { org_id: ORG_A, classification: "lead", created_at: recent(61) },
      { org_id: ORG_A, classification: "other", created_at: recent(61) },
    ]);
    fake.db.seed("audit_log", [
      { org_id: ORG_A, user_id: user.email, action: "lead.create_quote", tool_name: "create_quote_from_lead", input: {}, output: { projectId: project!.id, message: "Projekt og tilbud oprettet." }, created_at: recent(30) },
      { org_id: ORG_A, user_id: user.email, action: "quote.send_email", tool_name: "send_quote_email", input: { quote_id: quote!.id }, output: {}, created_at: recent(10) },
      // Ikke en agent-handling, og en anden organisations handling: ingen af dem må komme med.
      { org_id: ORG_A, user_id: user.email, action: "project.list", tool_name: "list_projects", input: {}, output: {}, created_at: recent(5) },
      { org_id: ORG_B, user_id: "x@y.dk", action: "quote.followup", tool_name: "send_quote_followup", input: {}, output: {}, created_at: recent(1) },
    ]);
    fake.db.seed("agent_actions", [
      // Forberedt i kørslens tidsvindue, så den tæller med i opsummeringen.
      { org_id: ORG_A, action_type: "followup", status: "pending_approval", related_ids: { quote_id: quote!.id }, draft_content: { to: "kunde@x.dk", subject: "Opfølgning", body: "Hej", followupNumber: 1 }, created_at: recent(61) },
      { org_id: ORG_B, action_type: "status_update", status: "approved", related_ids: {}, draft_content: { to: "", subject: "Fremmed", body: "" }, created_at: recent(2) },
    ]);

    const { agents, activity } = await getAgentsPage(user, ORG_A);

    expect(activity.map((a) => [a.kind, a.title])).toEqual([
      ["quote", "Sendte tilbud til kunden"],
      ["quote", "Oprettede projekt og tilbud fra en henvendelse"],
      ["scan", "Kørte salgs-pipelinen"],
      ["followup", "Skrev opfølgning 1 til kunde@x.dk"],
    ]);
    expect(activity.every((a) => a.agent === "sales")).toBe(true);
    expect(activity[0]!.project).toEqual({ id: project!.id, title: "Tagrenovering" });
    expect(activity[1]!.project?.id).toBe(project!.id);
    expect(activity[2]!.detail).toBe("Scannede 10 mails, fandt 2 leads, forberedte 1 opfølgning");
    expect(activity[3]).toMatchObject({ detail: "Venter på godkendelse", project: { id: project!.id } });

    expect(agents.map((a) => a.key)).toEqual(["sales", "estimate"]);
    expect(agents[0]).toMatchObject({
      active: true,
      lastRun: { summary: "Scannede 10 mails, fandt 2 leads, forberedte 1 opfølgning" },
      stats: { quotesAwaitingReply: 1, followupsSentToday: 0 },
    });
    expect(agents[1]!.lastRun).toBeNull();
  });

  it("forklarer, hvorfor agenter er inaktive", async () => {
    const { agents } = await getAgentsPage(user, ORG_A);
    const byKey = Object.fromEntries(agents.map((a) => [a.key, a]));
    expect(byKey.sales).toMatchObject({ active: false, reason: expect.stringContaining("Outlook") });
    expect(byKey.estimate).toMatchObject({ active: false, reason: expect.stringContaining("prisregler") });
  });
});

describe("manualScanSummary", () => {
  it("beskriver resultatet af en manuel kørsel", () => {
    expect(manualScanSummary({ scanned: 0, leads: 0, failed: 0 })).toBe("Ingen nye mails og intet at følge op på");
    expect(manualScanSummary({ scanned: 3, leads: 1, failed: 0, quotes_drafted: 1, followups_drafted: 2 })).toBe("Scannede 3 mails, fandt 1 lead, forberedte 1 tilbud, skrev 2 opfølgninger");
    expect(manualScanSummary({ scanned: 0, leads: 0, failed: 0, quotes_lost: 1 })).toBe("1 tilbud markeret som tabt");
    expect(manualScanSummary({ scanned: 10, leads: 1, failed: 0 })).toBe("Scannede 10 mails, fandt 1 lead");
    expect(manualScanSummary({ scanned: 3, leads: 0, failed: 1 })).toBe("Scannede 3 mails, fandt 0 leads, 1 mail fejlede");
  });
});
