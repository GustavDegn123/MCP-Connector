import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Magic link-login og device-registrering ende til ende: rigtige HTTP-requests mod authRouter og login-siden,
// med en in-memory database og en email-mock, der fanger linkene i stedet for at sende dem.

process.env.SESSION_SECRET ??= "test-session-secret";
// Web-appens domæne er et andet end serverens (MCP/OAuth); login- og invite-links skal pege på web-appen.
process.env.APP_URL = "https://app.absalo.test";

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, links: [] as string[] }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
}));
vi.mock("../lib/email.js", () => ({
  sendMagicLinkEmail: vi.fn(async (_to: string, link: string) => {
    fake.links.push(link);
    return { sent: true };
  }),
}));

const express = (await import("express")).default;
const cookieParser = (await import("cookie-parser")).default;
const { authRouter } = await import("../auth/routes.js");
const { pagesRouter } = await import("../api/pages.js");
const { createMagicLink, hashToken } = await import("../auth/magic-link.js");
const { deleteUser } = await import("../db/users.js");

const ORG = "00000000-0000-0000-0000-00000000000a";
const USER = "00000000-0000-0000-0000-0000000000u1";

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(pagesRouter);
  app.use("/auth", authRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.links = [];
  fake.db.seed("organizations", [{ id: ORG, name: "Testfirma", slug: "test", plan: "pro", active: true, enabled_personal_connectors: [] }]);
  fake.db.seed("users", [{ id: USER, email: "anna@firma.dk", role: "user", org_id: ORG, active: true }]);
});

const sendLink = (email: string) =>
  fetch(`${base}/auth/send-magic-link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });

const verify = (token: string, cookie = "") =>
  fetch(`${base}/auth/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({ token }),
  });

// "navn=værdi" for cookies, der sættes (ikke ryddes) i svaret.
function cookies(res: Response): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of res.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const [name, value] = pair!.split("=") as [string, string];
    if (value && !/Expires=Thu, 01 Jan 1970/.test(header)) result[name] = value;
  }
  return result;
}

async function loginToken(): Promise<string> {
  await sendLink("anna@firma.dk");
  return new URL(fake.links.at(-1)!).searchParams.get("token")!;
}

describe("POST /auth/send-magic-link", () => {
  it("svarer det samme for emails med og uden adgang, men sender kun link til brugeren med adgang", async () => {
    const known = await sendLink("Anna@Firma.dk");
    const unknown = await sendLink("ukendt@firma.dk");
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(fake.links).toHaveLength(1);
    expect(fake.links[0]).toMatch(/\/auth\/verify\?token=[0-9a-f-]{36}$/);
  });

  it("login- og invite-links peger på web-appens domæne (APP_URL), så cookies sættes dér", async () => {
    await sendLink("anna@firma.dk");
    expect(new URL(fake.links[0]!).origin).toBe("https://app.absalo.test");
    expect(new URL(await createMagicLink("anna@firma.dk", "invite")).origin).toBe("https://app.absalo.test");
  });

  it("gemmer kun en hash af tokenet med 15 minutters udløb", async () => {
    const token = await loginToken();
    const [row] = fake.db.rows("magic_link_tokens");
    expect(row).toMatchObject({ token_hash: hashToken(token), email: "anna@firma.dk", used: false });
    expect(JSON.stringify(row)).not.toContain(token);
    const ttl = Date.parse(row!.expires_at as string) - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it("logger ikke ind ved afsendelse", async () => {
    const res = await sendLink("anna@firma.dk");
    expect(cookies(res)).toEqual({});
  });
});

describe("/auth/verify", () => {
  it("GET viser kun siden og bruger ikke tokenet (link-scannere)", async () => {
    const token = await loginToken();
    const res = await fetch(`${base}/auth/verify?token=${token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Logger ind");
    expect(fake.db.rows("magic_link_tokens")[0]!.used).toBe(false);
  });

  it("POST med gyldigt token: session, registreret enhed og redirect til chatten; tokenet virker kun én gang", async () => {
    const token = await loginToken();
    const res = await verify(token);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/chat");
    const set = cookies(res);
    expect(set.session).toBeTruthy();
    expect(set.device_token).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.getSetCookie().find((c) => c.startsWith("device_token="))).toMatch(/HttpOnly/i);

    const [device] = fake.db.rows("device_tokens");
    expect(device).toMatchObject({ token_hash: hashToken(set.device_token!), user_id: USER });
    expect(fake.db.rows("magic_link_tokens")[0]!.used).toBe(true);

    const again = await verify(token);
    expect(again.headers.get("location")).toBe("/login?error=invalid");
    expect(cookies(again).session).toBeUndefined();
  });

  it("afviser udløbne og ukendte tokens", async () => {
    const token = await loginToken();
    fake.db.rows("magic_link_tokens")[0]!.expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await verify(token)).headers.get("location")).toBe("/login?error=invalid");
    expect((await verify("00000000-0000-4000-8000-000000000000")).headers.get("location")).toBe("/login?error=invalid");
    expect(fake.db.rows("device_tokens")).toHaveLength(0);
  });

  it("logger ikke en bruger ind, der er deaktiveret efter linket blev sendt", async () => {
    const token = await loginToken();
    fake.db.rows("users")[0]!.active = false;
    const res = await verify(token);
    expect(res.headers.get("location")).toBe("/login?error=noaccess");
    expect(cookies(res).session).toBeUndefined();
  });
});

describe("Invitationer (/auth/magic)", () => {
  const magic = (token: string) =>
    fetch(`${base}/auth/magic`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });

  it("et invite-link logger den inviterede bruger ind", async () => {
    const link = await createMagicLink("anna@firma.dk", "invite");
    const res = await magic(new URL(link).searchParams.get("token")!);
    expect(res.headers.get("location")).toBe("/chat");
    expect(cookies(res).session).toBeTruthy();
  });

  it("et invite-link til en fjernet bruger giver noaccess og genopretter ikke brugeren", async () => {
    const link = await createMagicLink("anna@firma.dk", "invite");
    fake.db.rows("users").length = 0;
    const res = await magic(new URL(link).searchParams.get("token")!);
    expect(res.headers.get("location")).toBe("/login?error=noaccess");
    expect(cookies(res).session).toBeUndefined();
    expect(fake.db.rows("users")).toHaveLength(0);
  });

  it("deleteUser sletter brugerens ubrugte magic links, men ikke de brugte eller andres", async () => {
    fake.db.seed("magic_links", [
      { token: "ubrugt", email: "anna@firma.dk", type: "invite", used: false },
      { token: "ubrugt-null", email: "anna@firma.dk", type: "invite", used: null },
      { token: "brugt", email: "anna@firma.dk", type: "invite", used: true },
      { token: "anden", email: "bo@firma.dk", type: "invite", used: false },
    ]);
    expect(await deleteUser(USER)).toBe(true);
    expect(fake.db.rows("magic_links").map((row) => row.token).sort()).toEqual(["anden", "brugt"]);
  });
});

describe("Enhedsgenkendelse på /login", () => {
  async function registeredDevice(): Promise<string> {
    return cookies(await verify(await loginToken())).device_token!;
  }

  it("en registreret enhed får en session og sendes til chatten; last_used_at opdateres", async () => {
    const device = await registeredDevice();
    fake.db.rows("device_tokens")[0]!.last_used_at = "2026-01-01T00:00:00.000Z";
    const res = await fetch(`${base}/login`, { redirect: "manual", headers: { cookie: `device_token=${device}` } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/chat");
    expect(cookies(res).session).toBeTruthy();
    expect(Date.parse(fake.db.rows("device_tokens")[0]!.last_used_at as string)).toBeGreaterThan(Date.parse("2026-11-01"));
  });

  it("en ukendt enhed ser login-siden og får cookien ryddet", async () => {
    const res = await fetch(`${base}/login`, { redirect: "manual", headers: { cookie: "device_token=00000000-0000-4000-8000-000000000000" } });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((c) => c.startsWith("device_token=;"))).toBe(true);
  });

  it("en deaktiveret bruger logges ikke ind via enheden", async () => {
    const device = await registeredDevice();
    fake.db.rows("users")[0]!.active = false;
    const res = await fetch(`${base}/login`, { redirect: "manual", headers: { cookie: `device_token=${device}` } });
    expect(res.status).toBe(200);
    expect(cookies(res).session).toBeUndefined();
  });

  it("logout sletter enheden, så den ikke logger ind igen", async () => {
    const device = await registeredDevice();
    const logout = await fetch(`${base}/auth/logout`, { redirect: "manual", headers: { cookie: `device_token=${device}` } });
    expect(logout.headers.get("location")).toBe("/login");
    expect(fake.db.rows("device_tokens")).toHaveLength(0);
    const res = await fetch(`${base}/login`, { redirect: "manual", headers: { cookie: `device_token=${device}` } });
    expect(res.status).toBe(200);
  });
});
