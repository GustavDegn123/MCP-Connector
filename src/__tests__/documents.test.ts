import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Dokumenter: filtype ud fra endelse og indhold, org-isolation og oprydning i storage, når metadata ikke kan gemmes.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  objects: new Map<string, Buffer>(),
  buckets: new Set<string>(),
}));

// Storage-delen af Supabase-klienten: kun det, db/documents.ts bruger.
const storage = {
  getBucket: async (id: string) => ({ data: fake.buckets.has(id) ? { id } : null, error: null }),
  createBucket: async (id: string) => {
    fake.buckets.add(id);
    return { data: { name: id }, error: null };
  },
  from: () => ({
    upload: async (path: string, body: Buffer) => {
      fake.objects.set(path, body);
      return { data: { path }, error: null };
    },
    remove: async (paths: string[]) => {
      for (const p of paths) fake.objects.delete(p);
      return { data: [], error: null };
    },
    createSignedUrls: async (paths: string[]) => ({ data: paths.map((path) => ({ path, signedUrl: `https://signed/${path}`, error: null })), error: null }),
    createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://signed/${path}` }, error: null }),
  }),
};

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => ({ ...fake.db.client(), storage }),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { createDocument, deleteDocument, DocumentInputError, fileTypeFor, getDocument, listDocuments, matchesSignature, setDocumentProject } = await import("../db/documents.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER = "00000000-0000-0000-0000-0000000000aa";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const PDF = Buffer.from("%PDF-1.7\n...");

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.objects.clear();
  fake.buckets.clear();
});

describe("filtyper", () => {
  it("udleder MIME-type og kategori af endelsen og afviser andre typer", () => {
    expect(fileTypeFor("Tag.JPG")).toEqual({ mime: "image/jpeg", kind: "image" });
    expect(fileTypeFor("kontrakt.docx")?.kind).toBe("word");
    expect(fileTypeFor("budget.xlsx")?.kind).toBe("excel");
    expect(fileTypeFor("side.html")).toBeNull();
  });

  it("kræver, at indholdet passer til endelsen", () => {
    expect(matchesSignature(PNG, "image/png")).toBe(true);
    expect(matchesSignature(Buffer.from("<html>"), "image/png")).toBe(false);
    expect(matchesSignature(PDF, "application/pdf")).toBe(true);
  });
});

describe("dokumenter", () => {
  it("opretter bucketten ved første upload og gemmer filen under organisationen", async () => {
    const doc = await createDocument(ORG_A, { fileName: "facade.png", buffer: PNG, uploadedBy: USER });
    expect(fake.buckets.has("documents")).toBe(true);
    expect(doc.storagePath.startsWith(`${ORG_A}/${doc.id}/`)).toBe(true);
    expect(fake.objects.has(doc.storagePath)).toBe(true);
    expect(doc).toMatchObject({ fileType: "image/png", kind: "image", previewable: true, fileSize: PNG.length, projectId: null });
  });

  it("afviser en fil, hvis indhold ikke passer til endelsen, uden at gemme noget", async () => {
    await expect(createDocument(ORG_A, { fileName: "falsk.png", buffer: Buffer.from("<script>"), uploadedBy: USER })).rejects.toBeInstanceOf(DocumentInputError);
    expect(fake.objects.size).toBe(0);
  });

  it("kan ikke kobles til et projekt fra en anden organisation", async () => {
    const [foreign] = fake.db.seed("construction.projects", [{ org_id: ORG_B, title: "B's projekt", status: "i_gang" }]);
    await expect(createDocument(ORG_A, { fileName: "a.pdf", buffer: PDF, uploadedBy: USER, projectId: foreign!.id as string })).rejects.toBeInstanceOf(DocumentInputError);
    const doc = await createDocument(ORG_A, { fileName: "a.pdf", buffer: PDF, uploadedBy: USER });
    await expect(setDocumentProject(ORG_A, doc.id, foreign!.id as string)).rejects.toBeInstanceOf(DocumentInputError);
  });

  it("lister kun organisationens egne dokumenter, filtreret på type og projekt", async () => {
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Tag", status: "i_gang" }]);
    const image = await createDocument(ORG_A, { fileName: "tag.png", buffer: PNG, uploadedBy: USER, projectId: project!.id as string });
    await createDocument(ORG_A, { fileName: "kontrakt.pdf", buffer: PDF, uploadedBy: USER });
    const other = await createDocument(ORG_B, { fileName: "b.pdf", buffer: PDF, uploadedBy: USER });

    expect((await listDocuments(ORG_A)).map((d) => d.fileName).sort()).toEqual(["kontrakt.pdf", "tag.png"]);
    expect((await listDocuments(ORG_A, { kind: "image" })).map((d) => d.id)).toEqual([image.id]);
    expect((await listDocuments(ORG_A, { projectId: project!.id as string })).map((d) => d.id)).toEqual([image.id]);
    expect(await getDocument(ORG_A, other.id)).toBeNull();
    expect(await deleteDocument(ORG_A, other.id)).toBe(false);
    expect(fake.objects.has(other.storagePath)).toBe(true);
  });

  it("sletter både metadata og filen", async () => {
    const doc = await createDocument(ORG_A, { fileName: "slet.pdf", buffer: PDF, uploadedBy: USER });
    expect(await deleteDocument(ORG_A, doc.id)).toBe(true);
    expect(await getDocument(ORG_A, doc.id)).toBeNull();
    expect(fake.objects.has(doc.storagePath)).toBe(false);
  });
});
