// Chattens startskærm (kontrolcentret): hilsen med status og "Kræver opmærksomhed" grupperet efter type (Kundesvar,
// Henvendelser, Økonomi, Projekter, Tilbud) ud fra GET /api/agents/overview, og en kort række forslag. Vises kun i en tom
// samtale. Siden viser, hvad der venter; man handler på de rigtige sider, så hvert punkt linker dertil (Godkendelser for mails
// og tilbud, Overblik for økonomi, projektet for projekter). Mails fra kunder er upålidelig tekst: den bygges som DOM-tekst,
// aldrig som HTML, og det, der kommer med i en besked, er én kort linje.

import { send } from "./chat-core.js";
import { $, messagesEl, state } from "./chat-state.js";

// Skift af fane eller modul henter først igen efter så længe, så hurtige skift frem og tilbage ikke giver unødige kald.
const REFRESH_INTERVAL_MS = 30_000;
const MAX_SUGGESTIONS = 4;
const MIN_SUGGESTIONS = 3;
const NAME_MAX_LENGTH = 80;
const PREVIEW_MAX_LENGTH = 160;

const RESPONSE_LABELS = { accepted: "Accept", rejected: "Afslag", question: "Spørgsmål", negotiation: "Forhandling", unclear: "Uklart svar" };
const PHASE_NAMES = { ordre: "Ordre", udforelse: "Udførelse", aflevering: "Aflevering", garantiperiode: "Garantiperiode" };

// Hvor man handler på punkterne.
const LINKS = {
  mail: "#approvals/mail",
  quotes: "#approvals/quote",
  economy: "#overview",
  salesSettings: "#agents/sales/settings",
  projects: "#projects",
  project: (id) => `#projects/${encodeURIComponent(id)}`,
};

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
const oneLine = (text, max = NAME_MAX_LENGTH) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const capitalize = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);
const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
const shortDate = (value) => dateFormat.format(new Date(`${value.slice(0, 10)}T12:00:00`)).replace(".", "");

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
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ""));
  return node;
}

function icon(name) {
  const node = document.createElement("i");
  node.dataset.lucide = name;
  node.setAttribute("aria-hidden", "true");
  return node;
}

function link(label, href, className = "attention-cta") {
  const node = el("a", className, label);
  node.href = href;
  return node;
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
      button.closest(".attention-row")?.remove();
    } catch (err) {
      console.warn("Mailen kunne ikke afvises:", err);
      button.disabled = false;
      return;
    }
    refreshOverview();
  });
  return button;
}

// ---------- Kræver opmærksomhed ----------

// Én række: titel (fed), beskrivelse, evt. et uddrag, beløb, en CTA til siden, hvor man handler, og evt. afvis.
function row({ title, meta, preview, tag, amount, cta, dismiss, tone }) {
  const text = el("div", "attention-row-text", el("div", "attention-row-title", el("strong", null, title), tag ? el("span", "attention-tag", tag) : null), meta ? el("span", "attention-row-meta", meta) : null, preview ? el("span", "attention-row-preview", preview) : null);
  return el("li", `attention-row${tone ? ` tone-${tone}` : ""}`, text, typeof amount === "number" ? el("span", "attention-amount", kroner(amount)) : null, cta, dismiss);
}

// Et gruppekort: ikon, titel og antal i hovedet; rækkerne under; "Se alle" til siden, når der er flere end vist.
function groupCard(kind, iconName, title, count, rows, more) {
  const head = el("header", "attention-group-head", el("span", "attention-group-icon", icon(iconName)), el("h3", null, title), el("span", "attention-count", String(count)));
  const hidden = count - rows.length;
  if (hidden > 0 && more) head.append(link(`Se alle ${count}`, more, "attention-more"));
  return el("section", `attention-group ${kind}`, head, el("ul", "attention-rows", ...rows));
}

// Kundesvar: salgsagenten skriver et svar-udkast til hvert svar, den ikke selv afgør. Ligger udkastet klar, fører "Se svar" til
// Godkendelser; ellers kommer det ved næste kørsel, medmindre svar på kundesvar er slået fra i agentens indstillinger.
function responseCta(r, repliesEnabled) {
  if (r.has_draft) return link("Se svar", LINKS.mail);
  if (repliesEnabled === false) return link("Indstillinger", LINKS.salesSettings);
  return null;
}

function responseNote(r, repliesEnabled) {
  if (r.has_draft) return null;
  return repliesEnabled === false ? "Agenten svarer ikke: svar på kundesvar er slået fra" : "Agenten skriver et svar ved næste kørsel";
}

function responsesGroup({ customer_responses: responses }) {
  if (!responses.count) return null;
  const rows = responses.items.map((r) => {
    const name = oneLine(r.from_name) || "Ukendt afsender";
    const note = responseNote(r, responses.replies_enabled);
    return row({
      title: name,
      tag: RESPONSE_LABELS[r.response_type],
      meta: [oneLine(r.subject), note].filter(Boolean).join(" · "),
      preview: r.preview ? oneLine(r.preview, PREVIEW_MAX_LENGTH) : null,
      cta: responseCta(r, responses.replies_enabled),
      dismiss: dismissButton(r.id, `kundesvaret fra ${name}`),
    });
  });
  return groupCard("kind-responses", "message-circle", "Kundesvar", responses.count, rows, LINKS.mail);
}

function inquiriesGroup({ inquiries }) {
  if (!inquiries.count) return null;
  const rows = inquiries.items.map((i) => {
    const name = oneLine(i.from_name) || "Ukendt afsender";
    return row({
      title: name,
      meta: [capitalize(oneLine(i.project_type)), oneLine(i.subject)].filter(Boolean).join(" · "),
      cta: link("Se i Godkendelser", LINKS.mail),
      dismiss: dismissButton(i.id, `henvendelsen fra ${name}`),
    });
  });
  return groupCard("kind-inquiries", "mail", "Henvendelser", inquiries.count, rows, LINKS.mail);
}

// Økonomi som advarselskort med farvet venstrekant og ikon.
function warningCard(tone, iconName, title, amount, note) {
  return el(
    "li",
    `attention-warning tone-${tone}`,
    el("span", "attention-warning-icon", icon(iconName)),
    el("div", "attention-row-text", el("strong", null, title), note ? el("span", "attention-row-meta", note) : null),
    amount > 0 ? el("span", "attention-amount", kroner(amount)) : null,
    link("Se detaljer", LINKS.economy),
  );
}

function economyGroup({ overdue_invoices: overdue, unbilled_work: unbilled }) {
  const cards = [];
  if (overdue.count) cards.push(warningCard("danger", "triangle-alert", plural(overdue.count, "forfalden faktura", "forfaldne fakturaer"), overdue.total_amount, "Inkl. moms"));
  if (unbilled.count) cards.push(warningCard("warning", "receipt", plural(unbilled.count, "projekt med ufaktureret arbejde", "projekter med ufaktureret arbejde"), unbilled.total_amount, "Tilbudsbeløb ekskl. moms"));
  if (!cards.length) return null;
  return el("section", "attention-group attention-economy", el("header", "attention-group-head plain", el("h3", null, "Økonomi")), el("ul", "attention-warnings", ...cards));
}

function issueText(issue) {
  if (issue.kind === "budget") return `Budget overskredet med ${kroner(issue.amount)}`;
  if (issue.kind === "deadline") return `Deadline ${shortDate(issue.date)} er overskredet med ${plural(issue.days, "dag", "dage")}`;
  return "Ingen dokumenter på projektet";
}

function projectsGroup({ projects_attention: projects }) {
  if (!projects?.count) return null;
  const rows = projects.items.map((p) =>
    row({
      title: oneLine(p.title) || "Uden titel",
      tag: PHASE_NAMES[p.phase],
      meta: [oneLine(p.customer_name), p.issues.map(issueText).join(" · ")].filter(Boolean).join(" · "),
      tone: p.severity,
      cta: link("Åbn projekt", LINKS.project(p.id)),
    }),
  );
  return groupCard("kind-projects", "clipboard-list", "Projekter", projects.count, rows, LINKS.projects);
}

function quotesGroup({ quotes_draft: drafts, followups_needed: followups }) {
  const count = drafts.count + followups.count;
  if (!count) return null;
  const rows = [
    ...drafts.items.map((q) =>
      row({ title: oneLine(q.customer_name) || "Ukendt kunde", tag: "Venter på godkendelse", meta: capitalize(oneLine(q.project_type)), amount: q.total, cta: link("Se tilbud", LINKS.quotes) }),
    ),
    ...followups.items.map((q) =>
      row({
        title: oneLine(q.customer_name) || "Ukendt kunde",
        tag: "Mangler svar",
        meta: [capitalize(oneLine(q.project_type)), q.days_since_sent === null ? "" : `Sendt for ${plural(q.days_since_sent, "dag", "dage")} siden`, q.followup_count ? plural(q.followup_count, "opfølgning", "opfølgninger") : ""].filter(Boolean).join(" · "),
        amount: q.total,
        cta: link("Se opfølgning", LINKS.quotes),
      }),
    ),
  ];
  return groupCard("kind-quotes", "file-text", "Tilbud", count, rows, LINKS.quotes);
}

// Antal ting, der venter: mails, tilbud, projekter og økonomiposter.
export function pendingCount(data = overview) {
  if (!data) return 0;
  return (
    data.customer_responses.count +
    data.inquiries.count +
    data.quotes_draft.count +
    data.followups_needed.count +
    (data.projects_attention?.count ?? 0) +
    data.overdue_invoices.count +
    data.unbilled_work.count
  );
}

function attentionBlock(data) {
  const groups = [responsesGroup(data), inquiriesGroup(data), economyGroup(data), projectsGroup(data), quotesGroup(data)].filter(Boolean);
  const body = groups.length
    ? groups
    : [el("div", "attention-clear", el("span", "attention-group-icon", icon("circle-check")), el("div", "attention-row-text", el("strong", null, "Intet kræver din opmærksomhed lige nu"), el("span", "attention-row-meta", "Agenterne holder øje med indbakken, tilbuddene og økonomien.")))];
  return el("section", "attention", el("h2", "welcome-label", "Kræver opmærksomhed"), ...body);
}

// ---------- Forslag ----------

// Spørgsmål, som chatten kan svare på med sine tools, ud fra det, der faktisk venter.
export function suggestionsFor(data) {
  const type = data.inquiries.items.map((i) => oneLine(i.project_type).toLowerCase()).find(Boolean);
  const suggestions = [
    data.customer_responses.count ? "Hvad har kunderne svaret på vores tilbud?" : null,
    data.overdue_invoices.count ? "Hvilke kunder skylder os mest?" : null,
    data.projects_attention?.count ? "Hvilke projekter er i risiko?" : null,
    data.inquiries.count ? "Hvilke nye henvendelser haster mest?" : null,
    type ? `Hvad har vi tidligere lavet af ${type}, og hvad kostede det?` : null,
    data.followups_needed.count ? "Hvilke tilbud har ventet længst på svar?" : null,
    data.unbilled_work.count ? "Kan nogle fakturaer kobles til det ufakturerede arbejde?" : null,
  ].filter(Boolean);
  for (const fallback of ["Hvilke projekter er i gang lige nu?", "Hvilke tilbud er accepteret for nylig?", "Hvordan går økonomien i denne måned?"]) {
    if (suggestions.length < MIN_SUGGESTIONS) suggestions.push(fallback);
  }
  return suggestions.slice(0, MAX_SUGGESTIONS);
}

function suggestionsBlock(data) {
  const chips = suggestionsFor(data).map((text) => {
    const button = el("button", "chip suggestion-chip", el("span", null, text));
    button.type = "button";
    // En fil, der ligger klar i feltet, hører ikke til forslagets besked.
    button.addEventListener("click", () => send(text, { attach: false }));
    return button;
  });
  return el("section", "overview-suggestions", el("h2", "welcome-label", "Forslag"), el("div", "overview-chips", ...chips));
}

// Pladsholdere, mens oversigten hentes første gang; layoutet er det samme som bagefter.
function skeletonBlock() {
  const card = () => el("div", "attention-group", el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line"), el("span", "skeleton skeleton-line"));
  return el("section", "attention", el("h2", "welcome-label", "Kræver opmærksomhed"), card(), card());
}

// ---------- Hilsen og status ----------

export const DEFAULT_WELCOME = "Hvad kan jeg hjælpe med?";
// Tidligere standardtekster tæller som ikke sat.
const OLD_DEFAULTS = new Set(["Hvad kan jeg hjælpe med?", "Jeg har adgang til dine projekter, økonomi, mails og dokumenter"]);
// Statuslinjen under hilsenen: hvor meget der venter; uden data orgens egen velkomst eller standardteksten.
export function welcomeText(theme) {
  if (overview) {
    const pending = pendingCount();
    return pending ? `${pending} ting afventer din gennemgang.` : "Intet afventer din gennemgang lige nu.";
  }
  const custom = theme?.welcomeMessage?.trim();
  return custom && !OLD_DEFAULTS.has(custom) ? custom : DEFAULT_WELCOME;
}

// Tegner startskærmen ud fra de seneste data. Kaldes også, når brugerens navn og orgens velkomst er hentet.
export function renderOverview() {
  const name = firstName(state.me);
  $("welcome-greeting").textContent = name ? `${greeting()}, ${name}` : greeting();
  $("welcome-message").textContent = welcomeText(state.me?.theme ?? window.__ORG_THEME__);

  const root = $("agent-overview");
  root.hidden = failed && !overview;
  if (root.hidden) return root.replaceChildren();
  if (!overview) {
    root.setAttribute("aria-busy", "true");
    return root.replaceChildren(skeletonBlock());
  }
  root.removeAttribute("aria-busy");
  root.replaceChildren(attentionBlock(overview), suggestionsBlock(overview));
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
