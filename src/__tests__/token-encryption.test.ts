import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Microsoft-, Google- og Slack-tokens krypteres i databasen, og tokens fra før krypteringen (klartekst) virker stadig og
// krypteres ved første læsning. Den rigtige db/supabase.ts bruges; kun Supabase-klienten er erstattet af den in-memory database.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));

// db/supabase.ts gemmer klienten; den slår op i den aktuelle testdatabase ved hvert kald.
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ from: (table: string) => fake.db.client().from(table), schema: (name: string) => fake.db.client(name) }),
}));

const { getTokens, upsertTokens, getLatestSlackToken, upsertSlackToken } = await import("../db/supabase.js");
const { getGoogleTokens, saveGoogleTokens, refreshGoogleTokenIfNeeded } = await import("../connectors/google/auth.js");
const { refreshTokenIfNeeded } = await import("../connectors/microsoft/auth.js");
const { getSlackToken } = await import("../connectors/slack/auth.js");
const { encryptSecret, isEncryptedSecret } = await import("../lib/encryption.js");

const USER = "anna@firma.dk";
const IN_ONE_HOUR = new Date(Date.now() + 3600 * 1000);

// Baggrundskrypteringen af klartekst-tokens kører efter læsningen; giv den et par ticks.
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => {
  fake.db = new FakeDatabase();
  vi.stubEnv("SUPABASE_URL", "http://localhost");
  vi.stubEnv("SUPABASE_SERVICE_KEY", "test");
  vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");
});

afterEach(() => vi.unstubAllEnvs());

describe("Microsoft-tokens (oauth_tokens)", () => {
  it("gemmes krypteret og læses i klartekst", async () => {
    await upsertTokens(USER, "outlook", "EwB-access", "M.R3-refresh", IN_ONE_HOUR);
    const [row] = fake.db.rows("oauth_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(isEncryptedSecret(row!.refresh_token as string)).toBe(true);
    expect(JSON.stringify(row)).not.toContain("EwB-access");

    expect(await getTokens(USER, "outlook")).toMatchObject({ accessToken: "EwB-access", refreshToken: "M.R3-refresh" });
    expect(await refreshTokenIfNeeded(USER)).toBe("EwB-access");
  });

  it("læser klartekst fra før krypteringen og krypterer den bagefter", async () => {
    fake.db.seed("oauth_tokens", [{ user_id: USER, provider: "outlook", access_token: "EwB-gammel", refresh_token: "M.R3-gammel", expires_at: IN_ONE_HOUR.toISOString() }]);
    expect(await refreshTokenIfNeeded(USER)).toBe("EwB-gammel");
    await settle();

    const [row] = fake.db.rows("oauth_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(isEncryptedSecret(row!.refresh_token as string)).toBe(true);
    expect(await getTokens(USER, "outlook")).toMatchObject({ accessToken: "EwB-gammel", refreshToken: "M.R3-gammel" });
  });

  it("overskriver ikke tokens, der er fornyet mellem læsning og baggrundskryptering", async () => {
    fake.db.seed("oauth_tokens", [{ user_id: USER, provider: "outlook", access_token: "EwB-gammel", refresh_token: "M.R3-gammel", expires_at: IN_ONE_HOUR.toISOString() }]);
    const read = getTokens(USER, "outlook");
    await read;
    // Fornyelsen skriver før baggrundsopdateringen når frem; den betingede opdatering rammer så ingen rækker.
    await upsertTokens(USER, "outlook", "EwB-ny", "M.R3-ny", IN_ONE_HOUR);
    await settle();
    expect(await getTokens(USER, "outlook")).toMatchObject({ accessToken: "EwB-ny", refreshToken: "M.R3-ny" });
  });

  it("afviser en krypteret værdi, der ikke kan dekrypteres, i stedet for at sende den som token", async () => {
    fake.db.seed("oauth_tokens", [{ user_id: USER, provider: "outlook", access_token: encryptSecret("x", "anden-nøgle"), refresh_token: encryptSecret("y", "anden-nøgle"), expires_at: IN_ONE_HOUR.toISOString() }]);
    await expect(getTokens(USER, "outlook")).rejects.toThrow();
  });
});

describe("Google-tokens (google_tokens)", () => {
  it("gemmes krypteret og læses i klartekst", async () => {
    await saveGoogleTokens(USER, "ya29.access", "1//refresh", IN_ONE_HOUR);
    const [row] = fake.db.rows("google_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(isEncryptedSecret(row!.refresh_token as string)).toBe(true);
    expect(await getGoogleTokens(USER)).toMatchObject({ accessToken: "ya29.access", refreshToken: "1//refresh" });
    expect(await refreshGoogleTokenIfNeeded(USER)).toBe("ya29.access");
  });

  it("læser klartekst fra før krypteringen og krypterer den bagefter", async () => {
    fake.db.seed("google_tokens", [{ user_id: USER, access_token: "ya29.gammel", refresh_token: "1//gammel", expires_at: IN_ONE_HOUR.toISOString() }]);
    expect(await refreshGoogleTokenIfNeeded(USER)).toBe("ya29.gammel");
    await settle();
    const [row] = fake.db.rows("google_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(await getGoogleTokens(USER)).toMatchObject({ accessToken: "ya29.gammel", refreshToken: "1//gammel" });
  });
});

describe("Slack-tokens (slack_tokens)", () => {
  it("gemmes krypteret og læses i klartekst", async () => {
    await upsertSlackToken({ userId: USER, teamId: "T1", teamName: "Firma", accessToken: "xoxp-1" });
    const [row] = fake.db.rows("slack_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(await getSlackToken(USER)).toBe("xoxp-1");
  });

  it("læser klartekst fra før krypteringen og krypterer den bagefter (Slack-tokens fornyes aldrig)", async () => {
    fake.db.seed("slack_tokens", [{ user_id: USER, team_id: "T1", team_name: "Firma", access_token: "xoxp-gammel", updated_at: new Date().toISOString() }]);
    expect(await getLatestSlackToken(USER)).toMatchObject({ accessToken: "xoxp-gammel", teamId: "T1" });
    await settle();
    const [row] = fake.db.rows("slack_tokens");
    expect(isEncryptedSecret(row!.access_token as string)).toBe(true);
    expect(await getSlackToken(USER)).toBe("xoxp-gammel");
  });
});

describe("isEncryptedSecret", () => {
  it("genkender kun vores eget format, ikke udbydernes tokens", () => {
    expect(isEncryptedSecret(encryptSecret("x"))).toBe(true);
    for (const token of ["EwBwA8l6BAAU…", "eyJ0eXAiOiJKV1QiLCJhbGciOi.x.y", "ya29.a0Af", "1//0gabc", "xoxp-123-456", "v1:abc"]) {
      expect(isEncryptedSecret(token)).toBe(false);
    }
  });
});
