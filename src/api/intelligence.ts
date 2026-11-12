import { Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { getDocument } from "../db/documents.js";
import {
  createIntelligenceItem,
  deleteIntelligenceItem,
  INTELLIGENCE_AREAS,
  INTELLIGENCE_CATEGORIES,
  type IntelligenceCategory,
  type IntelligenceItem,
  listIntelligenceItems,
  updateIntelligenceItem,
} from "../db/intelligence.js";
import type { User } from "../db/users.js";
import { logWarning } from "../lib/log.js";

// Intelligens-siden (intelligens.js): virksomhedens vidensbase med skabeloner, erfaringstal, regler og standarder.
// Kun den indloggede brugers organisation; org_id kommer altid fra sessionen.
export const intelligenceRouter = Router();

const requireIntelligenceOrg = requireOrg("Intelligens");

const MAX_NAME = 200;
const MAX_DESCRIPTION = 1000;
const MAX_CONTENT = 50_000;
const MAX_LINKS = 50;

const ALL_AREAS = [...new Set(Object.values(INTELLIGENCE_AREAS).flat())] as [string, ...string[]];
const category = z.enum(INTELLIGENCE_CATEGORIES);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value ? value : null));

const inputSchema = z.object({
  category,
  name: z.string().trim().min(1, "Giv posten et navn.").max(MAX_NAME),
  description: optionalText(MAX_DESCRIPTION),
  area: z.enum(ALL_AREAS).nullish(),
  content: optionalText(MAX_CONTENT),
  links: z.array(z.uuid()).max(MAX_LINKS).optional(),
  documentId: z.uuid().nullish(),
});
const patchSchema = inputSchema.partial();
const listQuerySchema = z.object({ category: category.optional(), area: z.enum(ALL_AREAS).optional() });

const areaFits = (cat: IntelligenceCategory, area: string | null | undefined) => !area || (INTELLIGENCE_AREAS[cat] as readonly string[]).includes(area);

type Link = { id: string; name: string; category: IntelligenceCategory };

// Posten til siden: links slået op (kun poster, der stadig findes), poster der linker hertil, og den vedhæftede fil.
function toJson(item: IntelligenceItem, all: IntelligenceItem[], files: Map<string, { id: string; fileName: string }>) {
  const byId = new Map(all.map((i) => [i.id, i]));
  const link = (i: IntelligenceItem): Link => ({ id: i.id, name: i.name, category: i.category });
  return {
    id: item.id,
    category: item.category,
    name: item.name,
    description: item.description,
    area: item.area,
    content: item.content,
    owner: item.ownerName,
    usageCount: item.usageCount,
    links: item.links.map((id) => byId.get(id)).filter((i): i is IntelligenceItem => Boolean(i)).map(link),
    linkedFrom: all.filter((other) => other.links.includes(item.id)).map(link),
    document: item.documentId ? (files.get(item.documentId) ?? null) : null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function filesFor(orgId: string, items: IntelligenceItem[]) {
  const ids = [...new Set(items.map((i) => i.documentId).filter((id): id is string => Boolean(id)))];
  const docs = await Promise.all(
    ids.map((id) =>
      getDocument(orgId, id).catch((err) => {
        logWarning(`Filen ${id} til Intelligens kunne ikke hentes`, err);
        return null;
      }),
    ),
  );
  return new Map(docs.filter((d) => d !== null).map((d) => [d.id, { id: d.id, fileName: d.fileName }]));
}

// Links og fil skal høre til organisationen; ukendte links droppes, en ukendt fil afvises.
async function checkReferences(orgId: string, input: { links?: string[]; documentId?: string | null }, all: IntelligenceItem[], selfId?: string): Promise<string | null> {
  if (input.links) {
    const known = new Set(all.map((i) => i.id));
    input.links = [...new Set(input.links)].filter((id) => known.has(id) && id !== selfId);
  }
  if (input.documentId && !(await getDocument(orgId, input.documentId))) return "Filen findes ikke.";
  return null;
}

intelligenceRouter.get("/api/intelligence", requireIntelligenceOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  try {
    const all = await listIntelligenceItems(orgId);
    // Tællerne er for hele organisationen, så filtrene ikke ændrer dem.
    const counts = Object.fromEntries(INTELLIGENCE_CATEGORIES.map((c) => [c, all.filter((i) => i.category === c).length]));
    const items = all.filter((i) => (!parsed.data.category || i.category === parsed.data.category) && (!parsed.data.area || i.area === parsed.data.area));
    const files = await filesFor(orgId, items);
    res.set("Cache-Control", "private, no-store");
    res.json({ items: items.map((i) => toJson(i, all, files)), counts, areas: INTELLIGENCE_AREAS });
  } catch (err) {
    next(err);
  }
});

intelligenceRouter.post("/api/intelligence", requireIntelligenceOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const user = res.locals.user as User;
  const parsed = inputSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const input = parsed.data;
  if (!areaFits(input.category, input.area)) return void res.status(400).json({ error: "Området passer ikke til kategorien." });
  try {
    const all = await listIntelligenceItems(orgId);
    const problem = await checkReferences(orgId, input, all);
    if (problem) return void res.status(400).json({ error: problem });
    const item = await createIntelligenceItem(orgId, input, user.displayName?.trim() || user.email);
    res.status(201).json({ item: toJson(item, [...all, item], await filesFor(orgId, [item])) });
  } catch (err) {
    next(err);
  }
});

intelligenceRouter.put("/api/intelligence/:id", requireIntelligenceOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Posten findes ikke." });
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const patch = parsed.data;
  try {
    const all = await listIntelligenceItems(orgId);
    const current = all.find((i) => i.id === id.data);
    if (!current) return void res.status(404).json({ error: "Posten findes ikke." });
    // Skifter kategorien, skal området passe til den nye; et område, der ikke gør, fjernes.
    const cat = patch.category ?? current.category;
    const area = patch.area !== undefined ? patch.area : current.area;
    if (patch.area !== undefined && !areaFits(cat, area)) return void res.status(400).json({ error: "Området passer ikke til kategorien." });
    if (patch.category && !areaFits(cat, area)) patch.area = null;
    const problem = await checkReferences(orgId, patch, all, current.id);
    if (problem) return void res.status(400).json({ error: problem });
    const item = await updateIntelligenceItem(orgId, id.data, patch);
    if (!item) return void res.status(404).json({ error: "Posten findes ikke." });
    res.json({ item: toJson(item, all.map((i) => (i.id === item.id ? item : i)), await filesFor(orgId, [item])) });
  } catch (err) {
    next(err);
  }
});

intelligenceRouter.delete("/api/intelligence/:id", requireIntelligenceOrg, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Posten findes ikke." });
  try {
    if (!(await deleteIntelligenceItem(orgId, id.data))) return void res.status(404).json({ error: "Posten findes ikke." });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
