// Agent-oversigten på chattens startskærm: hilsen, tællere, kort med ventende opgaver og forslag (GET /api/agents/overview).
// Vises kun i en tom samtale. Knapperne sender en almindelig chat-besked. Mails fra kunder er upålidelig tekst: den bygges som
// DOM-tekst, aldrig som HTML, og det, der kommer med i en besked, er én kort linje.

import { send } from "./chat-core.js";
import { $, messagesEl, state } from "./chat-state.js";

// Skift af fane eller modul henter først igen efter så længe, så hurtige skift frem og tilbage ikke giver unødige kald.
const REFRESH_INTERVAL_MS = 30_000;
const MAX_SUGGESTIONS = 5;
const MIN_SUGGESTIONS = 3;
const NAME_MAX_LENGTH = 80;

const RESPONSE_LABELS = { accepted: "Accept", rejected: "Afslag", question: "Spørgsmål", negotiation: "Forhandling", unclear: "Uklart svar" };

// Seneste oversigt huskes i fanen pr. bruger, så startskærmen er klar med det samme og bare opdateres i baggrunden.
const CACHE_KEY = document.documentElement.dataset.themeKey ? `agent-overview:${document.documentElement.dataset.themeKey}` : null;
const OVERVIEW_GROUPS = ["inquiries", "quotes_draft", "followups_needed", "customer_responses", "unbilled_work", "overdue_invoices"];
const validOverview = (data) => Boolean(data) && OVERVIEW_GROUPS.every((key) => typeof data[key]?.count === "number");

function readCache() {
  if (!CACHE_KEY) return null;
  try {
    const data = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
    return validOverview(data) ? data : null;
  } catch {
    return null;
  }
}

function writeCache(data) {
  if (!CACHE_KEY) return;
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (err) { console.warn("Agent-oversigten kunne ikke gemmes i fanen:", err); }
}

let overview = readCache();
// true, når hentningen fejlede og der ikke er en tidligere oversigt at vise.
let failed = false;
let loadedAt = 0;
let controller = null;

const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const kroner = (amount) => `${amountFormat.format(amount)} kr.`;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const oneLine = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX_LENGTH);

export function greeting(hour = new Date().getHours()) {
  if (hour >= 5 && hour < 12) return "God morgen";
  if (hour >= 12 && hour < 18) return "God eftermiddag";
  return "God aften";
}

function firstName(me) {
  const name = me?.displayName?.trim().split(/\s+/)[0];
  if (name) return name;
  const local = (me?.email || "").split("@")[0].split(/[._-]/)[0];
  return local ? local[0].toUpperCase() + local.slice(1) : "";
}

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

function icon(name) {
  const node = document.createElement("i");
  node.dataset.lucide = name;
  node.setAttribute("aria-hidden", "true");
  return node;
}

function actionButton(label, prompt, className = "quick-action primary") {
  const button = el("button", className, label);
  button.type = "button";
  // En fil, der ligger klar i feltet, hører ikke til knappens besked.
  button.addEventListener("click", () => send(prompt, { attach: false }));
  return button;
}

// Navnet identificerer rækken i beskeden; har to rækker samme navn, skilles de ad med detail.
function identify(items, nameOf, detailOf) {
  const seen = new Map();
  for (const item of items) seen.set(nameOf(item), (seen.get(nameOf(item)) ?? 0) + 1);
  return (item) => {
    const name = nameOf(item);
    const detail = detailOf(item);
    return seen.get(name) > 1 && detail ? `${name} (${detail})` : name;
  };
}

function row(title, meta, amount, button, dismiss = null) {
  return el(
    "li",
    "overview-row",
    el("div", "overview-row-text", el("strong", null, title), meta ? el("span", null, meta) : null),
    amount === null || amount === undefined ? null : el("span", "overview-amount", kroner(amount)),
    button,
    dismiss,
  );
}

// Afviser en mail fra indbakken (spam, et lead der ikke skal være en sag, et besvaret kundesvar): den markeres som håndteret
// (PATCH /api/inbox/:id) og forsvinder fra oversigten. Rækken fjernes med det samme; tallene hentes igen bagefter.
function dismissButton(id, what) {
  const button = el("button", "overview-dismiss", icon("x"));
  button.type = "button";
  button.title = `Afvis ${what}`;
  button.setAttribute("aria-label", `Afvis ${what}`);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const res = await fetch(`/api/inbox/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processed: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      button.closest(".overview-row")?.remove();
    } catch (err) {
      console.warn("Mailen kunne ikke afvises:", err);
      button.disabled = false;
      return;
    }
    refreshOverview();
  });
  return button;
}

function section(kind, iconName, title, data, rows, morePrompt) {
  if (!data.count) return null;
  const hidden = data.count - data.items.length;
  return el(
    "section",
    `overview-card ${kind}`,
    el("h2", null, icon(iconName), `${title} (${data.count})`),
    el("ul", null, ...rows),
    hidden > 0 ? actionButton(`Vis ${hidden} mere`, morePrompt, "overview-more") : null,
  );
}

function inquiriesSection({ inquiries }) {
  const nameOf = (i) => oneLine(i.from_name) || "ukendt afsender";
  const label = identify(inquiries.items, nameOf, (i) => oneLine(i.subject));
  const rows = inquiries.items.map((i) => {
    const type = oneLine(i.project_type);
    const meta = [type.charAt(0).toUpperCase() + type.slice(1), oneLine(i.subject)].filter(Boolean).join(" · ");
    return row(nameOf(i), meta, null, actionButton("Opret projekt", `Opret projekt fra henvendelsen fra ${label(i)}`), dismissButton(i.id, `henvendelsen fra ${nameOf(i)}`));
  });
  return section("kind-inquiries", "mail", "Henvendelser", inquiries, rows, "Vis alle nye henvendelser");
}

function draftsSection({ quotes_draft: drafts }) {
  const nameOf = (q) => oneLine(q.customer_name) || "kunden";
  const label = identify(drafts.items, nameOf, (q) => oneLine(q.project_type));
  const rows = drafts.items.map((q) => row(oneLine(q.customer_name) || "Ukendt kunde", oneLine(q.project_type), q.total, actionButton("Send tilbud", `Send tilbuddet til ${label(q)}`)));
  return section("kind-quotes", "file-text", "Tilbud klar til afsendelse", drafts, rows, "Vis alle tilbud, der er klar til afsendelse");
}

function followupsSection({ followups_needed: followups }) {
  const nameOf = (q) => oneLine(q.customer_name) || "kunden";
  const label = identify(followups.items, nameOf, (q) => oneLine(q.project_type));
  const rows = followups.items.map((q) => {
    const meta = [oneLine(q.project_type), q.days_since_sent === null ? "" : `${plural(q.days_since_sent, "dag", "dage")} siden afsendelse`, q.followup_count ? plural(q.followup_count, "opfølgning", "opfølgninger") : ""]
      .filter(Boolean)
      .join(" · ");
    return row(nameOf(q), meta, q.total, actionButton("Følg op", `Følg op på tilbuddet til ${label(q)}`));
  });
  return section("kind-followups", "clock", "Opfølgning", followups, rows, "Hvilke tilbud mangler opfølgning?");
}

function responsesSection({ customer_responses: responses }) {
  const nameOf = (r) => oneLine(r.from_name) || "ukendt afsender";
  const label = identify(responses.items, nameOf, (r) => oneLine(r.subject));
  const rows = responses.items.map((r) => {
    const meta = [RESPONSE_LABELS[r.response_type], oneLine(r.subject)].filter(Boolean).join(" · ");
    return row(nameOf(r), meta, null, actionButton("Se svar", `Vis kundesvaret fra ${label(r)}`), dismissButton(r.id, `kundesvaret fra ${nameOf(r)}`));
  });
  return section("kind-responses", "message-circle", "Kundesvar", responses, rows, "Hvilke kundesvar venter på mig?");
}

function financeRows({ overdue_invoices: overdue, unbilled_work: unbilled }) {
  const rows = [];
  if (overdue.count) rows.push(actionButton([plural(overdue.count, "forfalden faktura", "forfaldne fakturaer"), kroner(overdue.total_amount)].join(" · "), "Hvilke fakturaer er forfaldne?", "overview-finance overdue"));
  if (unbilled.count) {
    const parts = [plural(unbilled.count, "projekt med ufaktureret arbejde", "projekter med ufaktureret arbejde")];
    if (unbilled.total_amount > 0) parts.push(kroner(unbilled.total_amount));
    rows.push(actionButton(parts.join(" · "), "Hvad mangler jeg at fakturere?", "overview-finance unbilled"));
  }
  return rows.length ? el("div", "overview-finances", ...rows) : null;
}

function tile(kind, label, count) {
  return el("div", `overview-tile ${kind}${count ? "" : " empty"}`, el("span", "overview-tile-count", String(count)), el("span", "overview-tile-label", label));
}

// Spørgsmål, som chatten kan svare på med sine tools, ud fra det, der faktisk venter.
export function suggestionsFor(data) {
  const type = data.inquiries.items.map((i) => oneLine(i.project_type).toLowerCase()).find(Boolean);
  const suggestions = [
    type ? `Hvad har vi tidligere lavet af ${type}, og hvad kostede det?` : null,
    data.inquiries.count ? "Hvilke nye henvendelser haster mest?" : null,
    data.customer_responses.count ? "Hvad har kunderne svaret på vores tilbud?" : null,
    data.followups_needed.count ? "Hvilke tilbud har ventet længst på svar?" : null,
    data.overdue_invoices.count ? "Hvilke kunder skylder os mest?" : null,
    data.unbilled_work.count ? "Kan nogle fakturaer kobles til det ufakturerede arbejde?" : null,
    data.quotes_draft.count ? "Hvilke tilbudsudkast er ældst?" : null,
  ].filter(Boolean);
  for (const fallback of ["Hvilke projekter er i gang lige nu?", "Hvilke tilbud er accepteret for nylig?"]) {
    if (suggestions.length < MIN_SUGGESTIONS) suggestions.push(fallback);
  }
  return suggestions.slice(0, MAX_SUGGESTIONS);
}

function suggestionsBlock(data) {
  return el(
    "div",
    "overview-suggestions",
    el("h2", null, "Forslag"),
    el("div", "overview-chips", ...suggestionsFor(data).map((text) => actionButton(text, text, "chip"))),
  );
}

// Pladsholdere i fliserne, mens oversigten hentes første gang; layoutet er det samme som bagefter.
function skeletonTiles() {
  return el(
    "div",
    "overview-tiles",
    ...["kind-inquiries", "kind-quotes", "kind-followups", "kind-responses"].map((kind) =>
      el("div", `overview-tile empty ${kind}`, el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line short")),
    ),
  );
}

export const DEFAULT_WELCOME = "Jeg har adgang til dine projekter, økonomi, mails og dokumenter";
// Orgens egen velkomst står under overskriften. Den tidligere standardtekst er nu selve overskriften og tæller som ikke sat.
export function welcomeText(theme) {
  const custom = theme?.welcomeMessage?.trim();
  return custom && custom !== "Hvad kan jeg hjælpe med?" ? custom : DEFAULT_WELCOME;
}

// Tegner startskærmen ud fra de seneste data. Kaldes også, når brugerens navn og orgens velkomst er hentet.
export function renderOverview() {
  const name = firstName(state.me);
  $("welcome-greeting").textContent = name ? `${greeting()}, ${name}` : greeting();
  $("welcome-message").textContent = welcomeText(state.me?.theme ?? window.__ORG_THEME__);

  // Layoutet er det samme før og efter hentningen: fliserne står altid øverst, først som skeletons.
  const root = $("agent-overview");
  root.hidden = failed && !overview;
  if (root.hidden) return root.replaceChildren();
  if (!overview) {
    root.setAttribute("aria-busy", "true");
    return root.replaceChildren(skeletonTiles());
  }
  root.removeAttribute("aria-busy");
  root.replaceChildren(
    el(
      "div",
      "overview-tiles",
      tile("kind-inquiries", "Henvendelser", overview.inquiries.count),
      tile("kind-quotes", "Tilbud klar", overview.quotes_draft.count),
      tile("kind-followups", "Opfølgning", overview.followups_needed.count),
      tile("kind-responses", "Kundesvar", overview.customer_responses.count),
    ),
    ...[inquiriesSection(overview), responsesSection(overview), draftsSection(overview), followupsSection(overview), financeRows(overview), suggestionsBlock(overview)].filter(Boolean),
  );
  renderIcons();
}

export async function refreshOverview() {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  loadedAt = Date.now();
  try {
    const res = await fetch("/api/agents/overview", { cache: "no-store", signal: current.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (controller !== current) return;
    if (!validOverview(data)) throw new Error("Uventet svar");
    overview = data;
    failed = false;
    writeCache(data);
  } catch (err) {
    if (err.name === "AbortError" || controller !== current) return;
    console.warn("Agent-oversigten kunne ikke hentes:", err);
    // En tidligere oversigt bliver stående; uden en skjules området.
    failed = true;
  }
  renderOverview();
}

// Tilbage til fanen eller chat-modulet: oversigten opdateres, hvis den er på skærmen.
function refreshIfShowing() {
  if (document.visibilityState !== "visible" || platformNav.current() !== "chat" || messagesEl.children.length) return;
  if (Date.now() - loadedAt >= REFRESH_INTERVAL_MS) refreshOverview();
  // Hilsenen følger klokken, også hvis fanen har stået åben længe.
  else renderOverview();
}

document.addEventListener("visibilitychange", refreshIfShowing);
document.addEventListener("modulechange", (event) => {
  if (event.detail.module === "chat") refreshIfShowing();
});
