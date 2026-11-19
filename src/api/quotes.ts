import { type Response, Router } from "express";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { QuoteEmailError } from "../connectors/inbox/quote-email.js";
import { LeadError } from "../connectors/inbox/quote-from-lead.js";
import { getQuotePage, QuotePageError, submitQuoteForApproval } from "../connectors/quotes/quote-page.js";
import { createManualQuote, createQuoteForProject, DealError } from "../connectors/quotes/create-deal.js";
import { getCustomers } from "../db/customers.js";
import { listPricingRules } from "../db/pricing-rules.js";
import { addQuoteComment, QuotePageStorageError, saveWorkspace, workspacePatchSchema } from "../db/quote-page.js";
import type { User } from "../db/users.js";
import { buildQuotePdf } from "../lib/quote-pdf.js";

// Tilbud: oprettelse direkte fra brugeren (uden henvendelse), PDF til download og tilbudssiden (/quotes/:id). PDF'en laves ved hvert kald ud fra tilbuddets aktuelle indhold, så
// den aldrig er forældet. Tilbudssidens id er henvendelsens eller tilbuddets id (connectors/quotes/quote-page.ts).
// Kun tilbud i den indloggede brugers egen organisation findes; andre giver 404 ligesom et ukendt id.
export const quotesRouter = Router();

const requireQuotesOrg = requireOrg("Tilbud");
const NOT_FOUND = { error: "Tilbuddet findes ikke." };

quotesRouter.get("/api/quotes/:id/pdf", requireQuotesOrg, async (req, res, next) => {
  try {
    const orgId = res.locals.orgId as string;
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(404).json(NOT_FOUND);
    const pdf = await buildQuotePdf(id.data, orgId);
    if (!pdf) return void res.status(404).json(NOT_FOUND);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${pdf.fileName}"`,
      "Content-Length": String(pdf.buffer.length),
      "Cache-Control": "private, no-store",
    });
    res.send(pdf.buffer);
  } catch (err) {
    next(err);
  }
});

// Forventelige stop svares med deres besked; true, hvis fejlen er besvaret.
function sendError(res: Response, err: unknown): boolean {
  const status =
    err instanceof QuotePageError || err instanceof DealError
      ? err.status
      : err instanceof QuotePageStorageError
        ? 503
        : err instanceof QuoteEmailError || err instanceof LeadError
          ? 409
          : null;
  if (!status) return false;
  res.status(status).json({ error: (err as Error).message });
  return true;
}

const userName = (user: User) => user.displayName?.trim() || user.email;

// --- Opret tilbud direkte (Overblik → Tilbud og sagsdetaljer) ---

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

const createQuoteBody = z.object({
  customer: z.union([
    // En eksisterende kunde; skal tilhøre organisationen (tjekkes i createDeal).
    z.object({ customerId: z.uuid() }).strict(),
    z
      .object({
        name: z.string().trim().min(1, "Kunden skal have et navn.").max(200),
        contactPerson: optionalText(200),
        email: z.union([z.literal(""), z.email("Ugyldig email.").max(320)]).optional().transform((value) => value || undefined),
        phone: optionalText(50),
        address: optionalText(300),
      })
      .strict(),
  ]),
  project: z
    .object({
      title: optionalText(200),
      address: optionalText(300),
      type: optionalText(100),
      squareMeters: z.number().positive().max(1_000_000).optional(),
      description: optionalText(5000),
    })
    .prefault({}),
});

// Kunde (valgt eller ny), sag og et udkast med én linje; prisen fra estimatet, når opgavetype og m² er givet. Svarer { quoteId }.
quotesRouter.post("/api/quotes", requireQuotesOrg, async (req, res, next) => {
  const body = createQuoteBody.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: z.prettifyError(body.error) });
  try {
    res.status(201).json(await createManualQuote(res.locals.orgId as string, body.data, (res.locals.user as User).email));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

// Ny tilbudsversion på en eksisterende sag i organisationen. Svarer { quoteId }.
quotesRouter.post("/api/projects/:id/quotes", requireQuotesOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Sagen findes ikke." });
  try {
    res.status(201).json(await createQuoteForProject(res.locals.orgId as string, id.data, (res.locals.user as User).email));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

// Kundesøgning til dialogen: navn eller kontaktperson, højst 20.
quotesRouter.get("/api/customers", requireQuotesOrg, async (req, res, next) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 200) : "";
  try {
    const customers = await getCustomers(res.locals.orgId as string, search ? { search } : {});
    res.set("Cache-Control", "private, no-store");
    res.json({
      customers: customers.slice(0, 20).map((c) => ({ id: c.id, name: c.name, contactPerson: c.contactPerson, email: c.email, phone: c.phone, address: c.address })),
    });
  } catch (err) {
    next(err);
  }
});

// Opgavetyperne fra organisationens prisregler (dropdown i dialogen); estimatet rammer kun en type med prisregel eller historik.
quotesRouter.get("/api/pricing-rules", requireQuotesOrg, async (_req, res, next) => {
  try {
    const rules = await listPricingRules(res.locals.orgId as string);
    res.set("Cache-Control", "private, no-store");
    res.json({ projectTypes: rules.map((r) => ({ type: r.projectType, unit: r.unit })) });
  } catch (err) {
    next(err);
  }
});

// Hele tilbudssiden: hoved, de fem sektioner, sagssystemet og kommentarerne.
quotesRouter.get("/api/quotes/:id", requireQuotesOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json(NOT_FOUND);
  try {
    const data = await getQuotePage(res.locals.orgId as string, id.data);
    if (!data) return void res.status(404).json(NOT_FOUND);
    res.set("Cache-Control", "private, no-store");
    res.json(data);
  } catch (err) {
    next(err);
  }
});

// Brugerens rettelser (tilbudstype, kontraktform, poster, risikotillæg og avance, bekræftelse, valg og brev). Svarer med siden.
quotesRouter.put("/api/quotes/:id/workspace", requireQuotesOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json(NOT_FOUND);
  const body = workspacePatchSchema.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: z.prettifyError(body.error) });
  try {
    const orgId = res.locals.orgId as string;
    const current = await getQuotePage(orgId, id.data);
    if (!current) return void res.status(404).json(NOT_FOUND);
    await saveWorkspace(orgId, current.id, body.data, userName(res.locals.user as User));
    res.set("Cache-Control", "private, no-store");
    res.json(await getQuotePage(orgId, id.data));
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

const commentBody = z.object({
  text: z.string().trim().min(1).max(4000),
  contextLabel: z.string().trim().min(1).max(120).nullable().optional(),
});

quotesRouter.post("/api/quotes/:id/comments", requireQuotesOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json(NOT_FOUND);
  const body = commentBody.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: "Kommentaren skal være mellem 1 og 4000 tegn." });
  try {
    const orgId = res.locals.orgId as string;
    const current = await getQuotePage(orgId, id.data);
    if (!current) return void res.status(404).json(NOT_FOUND);
    const comment = await addQuoteComment(orgId, current.id, { userName: userName(res.locals.user as User), contextLabel: body.data.contextLabel ?? null, text: body.data.text });
    res.status(201).json({ comment });
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});

const submitBody = z.object({ letter: z.string().trim().min(1).max(20_000) });

// Opretter eller retter tilbudsmailen (quote_send) til godkendelse. Svarer med handlingen og den opdaterede side.
quotesRouter.post("/api/quotes/:id/submit", requireQuotesOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json(NOT_FOUND);
  const body = submitBody.safeParse(req.body ?? {});
  if (!body.success) return void res.status(400).json({ error: "Tilbudsbrevet mangler." });
  try {
    const orgId = res.locals.orgId as string;
    const result = await submitQuoteForApproval(res.locals.user as User, orgId, id.data, body.data.letter);
    res.json({ ...result, page: await getQuotePage(orgId, id.data) });
  } catch (err) {
    if (!sendError(res, err)) next(err);
  }
});
