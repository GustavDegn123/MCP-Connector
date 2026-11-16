// Chattens startskærm (kontrolcentret): hilsen med status, én boks med det, agenterne venter med (faner Mail, Tilbud og
// Fakturering med antal; ét punkt ad gangen med forrige/næste, så man kan sende, rette eller vente) og en kort række forslag.
// Vises kun i en tom samtale. Boksen bruger Godkendelsers data og handlinger (GET /api/agent-actions/approvals, POST
// …/:id/approve og PUT …/:id/draft); hilsenens status og forslagene kommer fra GET /api/agents/overview. Mails og navne fra
// kunder er upålidelig tekst: de bygges som DOM-tekst, aldrig som HTML.

import { send } from "./chat-core.js";
import { $, messagesEl, state } from "./chat-state.js";

// Skift af fane eller modul henter først igen efter så længe, så hurtige skift frem og tilbage ikke giver unødige kald.
const REFRESH_INTERVAL_MS = 30_000;
const MAX_SUGGESTIONS = 4;
const MIN_SUGGESTIONS = 3;
const NAME_MAX_LENGTH = 80;

// Fanerne i boksen: Godkendelsers kategorier (APPROVAL_CATEGORIES i src/connectors/inbox/agent-actions.ts).
const INBOX_TABS = [
  { key: "mail", label: "Mail", empty: "Ingen svar eller opklarende mails venter på dig." },
  { key: "quote", label: "Tilbud", empty: "Ingen tilbud eller opfølgninger venter på dig." },
  { key: "billing", label: "Fakturering", empty: "Ingen betalingspåmindelser venter på dig." },
];
// Godkend-knappens tekst pr. handlingstype; "Bekræft alle" bruger fanens ord.
const APPROVE_LABELS = { reply_draft: "Send svar", reply_to_question: "Send svar", quote_send: "Send tilbud", followup: "Send opfølgning", payment_reminder: "Send påmindelse" };
const TYPE_LABELS = { reply_draft: "Svar på henvendelse", reply_to_question: "Svar til kunde", quote_send: "Tilbud", followup: "Opfølgning", payment_reminder: "Betalingspåmindelse" };
const ALL_WORDS = { mail: ["mail", "mails"], quote: ["tilbudsmail", "tilbudsmails"], billing: ["påmindelse", "påmindelser"] };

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
// Godkendelsers kø ({ counts, actions }); null, før den er hentet. queueFailed: hentningen fejlede.
let queue = null;
let queueFailed = false;
// Den valgte fane og punktet i hver fane; busy: en afsendelse er i gang (boksen tegnes ikke om imens).
const inbox = { tab: null, index: { mail: 0, quote: 0, billing: 0 }, busy: false, notice: null, editing: null };
let loadedAt = 0;
let controller = null;

const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const kroner = (amount) => `${amountFormat.format(amount)} kr.`;
const oneLine = (text, max = NAME_MAX_LENGTH) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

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

function link(label, href, className = "attention-more") {
  const node = el("a", className, label);
  node.href = href;
  return node;
}

// ---------- Kræver opmærksomhed: én boks med faner ----------

const relativeTime = (iso) => {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 60) return minutes <= 1 ? "lige nu" : `${minutes} min siden`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "time" : "timer"} siden`;
  const days = Math.round(hours / 24);
  return days === 1 ? "i går" : `${days} dage siden`;
};

const tabActions = (key) => (queue?.actions ?? []).filter((a) => a.category === key);

// Den valgte fane: brugerens valg, ellers den første med noget i.
function activeTab() {
  if (inbox.tab) return inbox.tab;
  return (INBOX_TABS.find((t) => tabActions(t.key).length) ?? INBOX_TABS[0]).key;
}

function button(label, className, iconName) {
  const node = el("button", className, iconName ? icon(iconName) : null, label);
  node.type = "button";
  return node;
}

// Punktets indhold: hvem og hvad, agentens resumé, konteksten (tilbud, faktura, henvendelse), kundens mail og agentens mail.
function itemContent(action) {
  const amount = AgentActionUi.amountOf(action);
  const head = el(
    "header",
    "agent-inbox-item-head",
    el("div", "agent-inbox-item-title", el("span", "attention-tag", TYPE_LABELS[action.type] ?? "Mail"), el("strong", null, oneLine(action.customer) || "Ukendt kunde")),
    el("span", "agent-inbox-item-meta", [typeof amount === "number" ? kroner(amount) : null, relativeTime(action.createdAt)].filter(Boolean).join(" · ")),
  );
  const parts = [head, el("p", "agent-inbox-summary", action.summary)];
  const context = AgentActionUi.contextLine(action);
  if (context) parts.push(context);

  // Kundens egen mail (henvendelsen eller svaret), som agentens udkast svarer på.
  if (action.lead && (action.type === "reply_draft" || action.type === "reply_to_question") && (action.lead.subject || action.lead.preview)) {
    parts.push(
      el(
        "div",
        "agent-inbox-original",
        el("span", "agent-inbox-label", `Fra ${oneLine(action.lead.fromName || action.lead.fromEmail) || "kunden"}`),
        action.lead.subject ? el("strong", null, oneLine(action.lead.subject, 200)) : null,
        action.lead.preview ? el("p", null, oneLine(action.lead.preview, 400)) : null,
      ),
    );
  }

  // Tilbuddets linjer.
  const items = action.quote?.items ?? [];
  if (action.category === "quote" && items.length) {
    const lines = el("dl", "agents-lines");
    for (const item of items) lines.append(el("dt", null, item.description), el("dd", null, kroner(item.amount ?? 0)));
    lines.append(el("dt", "agents-lines-total", "I alt ekskl. moms"), el("dd", "agents-lines-total", kroner(action.quote.totalExclVat)));
    parts.push(lines);
  }

  // Agentens mail, som den sendes; i "Ret" bliver teksten (og et tilbuds pris) til felter.
  const mail = el("div", "agent-inbox-mail");
  mail.append(
    el("span", "agent-inbox-label", "Agentens mail"),
    el("dl", "agents-mail-fields", el("dt", null, "Til"), el("dd", null, action.mail.to), el("dt", null, "Emne"), el("dd", null, action.mail.subject)),
  );
  if (inbox.editing === action.id) {
    const canPrice = action.type === "quote_send" && Boolean(action.quote);
    if (canPrice) {
      const price = el("input", "agent-inbox-price");
      price.type = "number";
      price.min = "1";
      price.step = "1";
      price.inputMode = "numeric";
      price.value = String(Math.round(action.mail.totalExclVat ?? action.quote.totalExclVat));
      price.setAttribute("aria-label", "Pris ekskl. moms");
      mail.append(el("label", "agents-price", el("span", "agents-price-label", "Pris ekskl. moms"), price, el("span", "agents-price-unit", "kr.")));
    }
    const editor = el("textarea", "agents-mail-editor agent-inbox-editor");
    editor.maxLength = 5000;
    editor.value = action.mail.body;
    editor.setAttribute("aria-label", "Mailens tekst");
    mail.append(editor);
  } else {
    mail.append(el("p", "agents-mail-body agent-inbox-body", action.mail.body));
  }
  parts.push(mail);
  if (action.error) parts.push(el("p", "agent-inbox-status error", `Seneste forsøg fejlede: ${action.error}`));
  return parts;
}

async function approve(action) {
  await AgentActionUi.request(`/api/agent-actions/${encodeURIComponent(action.id)}/approve`, { method: "POST", body: {} });
  queue.actions = queue.actions.filter((a) => a.id !== action.id);
  queue.counts[action.category] = Math.max(0, (queue.counts[action.category] ?? 1) - 1);
}

// Efter afsendelser: sidebarens badge og hilsenens status følger med.
function afterDecisions() {
  if (typeof refreshAgentBadge === "function") refreshAgentBadge();
  refreshOverview({ queue: false });
}

function showNotice(text, error = false) {
  inbox.notice = text ? { text, error } : null;
}

// Knapperne under punktet: send, ret (eller gem/annullér) og beslut senere.
function itemActions(action, list, index) {
  const bar = el("div", "agent-inbox-actions");
  const go = (delta) => {
    inbox.editing = null;
    inbox.index[action.category] = (index + delta + list.length) % list.length;
    renderInbox(delta > 0 ? "next" : "prev");
  };

  if (inbox.editing === action.id) {
    const save = button("Gem ændringer", "button small", "check");
    const cancel = button("Annullér", "button secondary small");
    cancel.addEventListener("click", () => {
      inbox.editing = null;
      renderInbox();
    });
    save.addEventListener("click", async () => {
      const box = save.closest(".agent-inbox-card");
      const text = box.querySelector(".agent-inbox-editor").value.trim();
      const priceInput = box.querySelector(".agent-inbox-price");
      const price = priceInput ? Number(priceInput.value) : undefined;
      if (!text) return void (showNotice("Mailen skal have en tekst.", true), renderInbox());
      if (priceInput && !(price > 0)) return void (showNotice("Skriv en pris over 0 kr.", true), renderInbox());
      save.disabled = cancel.disabled = true;
      try {
        const data = await AgentActionUi.request(`/api/agent-actions/${encodeURIComponent(action.id)}/draft`, { method: "PUT", body: { body: text, ...(priceInput ? { totalExclVat: price } : {}) } });
        Object.assign(action, data.action, { category: action.category, summary: action.summary });
        inbox.editing = null;
        showNotice("Ændringerne er gemt.");
      } catch (err) {
        showNotice(err.message, true);
      }
      renderInbox();
    });
    bar.append(save, cancel);
    return bar;
  }

  const send = button(APPROVE_LABELS[action.type] ?? "Godkend og send", "button small", "send");
  send.addEventListener("click", async () => {
    inbox.busy = true;
    send.disabled = true;
    try {
      await approve(action);
      showNotice(`${APPROVE_LABELS[action.type]?.replace(/^Send /, "") ?? "Mailen"} sendt til ${action.mail.to}.`.replace(/^./, (c) => c.toUpperCase()));
      inbox.index[action.category] = Math.min(index, Math.max(0, list.length - 2));
      afterDecisions();
    } catch (err) {
      action.error = err.message;
      showNotice(err.message, true);
    }
    inbox.busy = false;
    renderInbox("next");
  });
  const edit = button("Ret", "button secondary small", "pencil");
  edit.addEventListener("click", () => {
    inbox.editing = action.id;
    showNotice(null);
    renderInbox();
    document.querySelector(".agent-inbox-editor")?.focus();
  });
  const later = button("Beslut senere", "button ghost small", "clock");
  later.disabled = list.length < 2;
  later.title = list.length < 2 ? "Det er det eneste punkt i fanen" : "Gå videre til næste; punktet venter, til du kommer tilbage";
  later.addEventListener("click", () => {
    showNotice(null);
    go(1);
  });
  bar.append(send, edit, later);
  return bar;
}

// "Bekræft alle": sender alt i fanen efter en bekræftelse. Det, der fejler, bliver stående med fejlen.
function approveAllButton(key, list) {
  const [one, many] = ALL_WORDS[key];
  const all = button(`Bekræft alle ${list.length}`, "button secondary small agent-inbox-all", "check-check");
  all.disabled = !list.length || inbox.editing !== null;
  all.addEventListener("click", async () => {
    const what = `${list.length} ${list.length === 1 ? one : many}`;
    if (!window.confirm(`Send ${what} til kunderne nu? Det kan ikke fortrydes.`)) return;
    inbox.busy = true;
    const failures = [];
    for (const [i, action] of [...list].entries()) {
      showNotice(`Sender ${i + 1} af ${list.length}…`);
      renderInbox();
      try {
        await approve(action);
      } catch (err) {
        action.error = err.message;
        failures.push(action);
      }
    }
    inbox.busy = false;
    inbox.index[key] = 0;
    const sent = list.length - failures.length;
    showNotice(failures.length ? `${sent} sendt. ${failures.length} kunne ikke sendes; de står stadig her med fejlen.` : `Alle ${what} er sendt.`, failures.length > 0);
    afterDecisions();
    renderInbox();
  });
  return all;
}

function tabBar(current) {
  const tabs = el("div", "agent-inbox-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Venter på dig");
  for (const tab of INBOX_TABS) {
    const count = queue.counts[tab.key] ?? 0;
    const node = el("button", "agent-inbox-tab", tab.label, el("span", "agent-inbox-count", String(count)));
    node.type = "button";
    node.id = `agent-inbox-tab-${tab.key}`;
    node.setAttribute("role", "tab");
    node.setAttribute("aria-selected", String(tab.key === current));
    node.setAttribute("aria-controls", "agent-inbox-panel");
    node.tabIndex = tab.key === current ? 0 : -1;
    node.addEventListener("click", () => {
      if (inbox.tab === tab.key && tab.key === current) return;
      inbox.tab = tab.key;
      inbox.editing = null;
      showNotice(null);
      renderInbox("tab");
    });
    // Piletaster flytter mellem fanerne (som på Godkendelser).
    node.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const i = INBOX_TABS.findIndex((t) => t.key === tab.key);
      const next = INBOX_TABS[(i + (event.key === "ArrowRight" ? 1 : -1) + INBOX_TABS.length) % INBOX_TABS.length];
      inbox.tab = next.key;
      inbox.editing = null;
      showNotice(null);
      renderInbox("tab");
      document.getElementById(`agent-inbox-tab-${next.key}`)?.focus();
    });
    tabs.append(node);
  }
  return tabs;
}

// Hele boksen. transition: "next", "prev" eller "tab" giver punktet en kort animation (CSS, slås fra ved reduceret bevægelse).
function inboxBox(transition) {
  const current = activeTab();
  const list = tabActions(current);
  const index = Math.min(inbox.index[current] ?? 0, Math.max(0, list.length - 1));
  inbox.index[current] = index;

  const head = el("div", "agent-inbox-head", tabBar(current), approveAllButton(current, list));
  const panel = el("div", "agent-inbox-panel");
  panel.id = "agent-inbox-panel";
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-labelledby", `agent-inbox-tab-${current}`);

  if (!list.length) {
    panel.append(el("div", `agent-inbox-empty${transition ? ` enter-${transition}` : ""}`, el("span", "attention-group-icon", icon("circle-check")), el("p", null, INBOX_TABS.find((t) => t.key === current).empty)));
  } else {
    const action = list[index];
    const nav = el("div", "agent-inbox-nav");
    const prev = button("", "icon-button agent-inbox-step", "chevron-left");
    prev.setAttribute("aria-label", "Forrige");
    const next = button("", "icon-button agent-inbox-step", "chevron-right");
    next.setAttribute("aria-label", "Næste");
    prev.disabled = next.disabled = list.length < 2;
    const step = (delta) => {
      inbox.editing = null;
      showNotice(null);
      inbox.index[current] = (index + delta + list.length) % list.length;
      renderInbox(delta > 0 ? "next" : "prev");
    };
    prev.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    const position = el("span", "agent-inbox-position", `${index + 1} af ${list.length}`);
    position.setAttribute("aria-live", "polite");
    nav.append(prev, position, next);

    const card = el("article", `agent-inbox-card${transition ? ` enter-${transition}` : ""}`, ...itemContent(action));
    card.setAttribute("aria-label", `${TYPE_LABELS[action.type] ?? "Mail"} til ${oneLine(action.customer)}`);
    const foot = el("div", "agent-inbox-foot", itemActions(action, list, index), nav);
    card.append(foot);
    panel.append(card);
  }

  const notice = el("p", `agent-inbox-notice${inbox.notice?.error ? " error" : ""}`, inbox.notice?.text ?? "");
  notice.setAttribute("role", "status");
  notice.hidden = !inbox.notice;
  const more = link("Åbn Godkendelser", `#approvals/${current}`, "attention-more");
  return el("section", "attention", el("div", "attention-heading", el("h2", "welcome-label", "Kræver opmærksomhed"), more), el("div", "agent-inbox", head, notice, panel));
}

// Tegner kun boksen om (fx efter en afsendelse), uden at røre hilsenen og forslagene.
function renderInbox(transition) {
  const current = document.querySelector("#agent-overview .attention");
  if (!current || !queue) return renderOverview();
  current.replaceWith(inboxBox(transition));
  renderIcons();
}

function attentionBlock() {
  if (queueFailed && !queue) {
    return el("section", "attention", el("h2", "welcome-label", "Kræver opmærksomhed"), el("div", "attention-clear", el("span", "attention-group-icon", icon("triangle-alert")), el("div", "attention-row-text", el("strong", null, "Godkendelserne kunne ikke hentes"), el("span", "attention-row-meta", "Prøv at genindlæse siden, eller åbn Godkendelser."))));
  }
  return inboxBox();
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
  const box = el("div", "agent-inbox", el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line"), el("span", "skeleton skeleton-line"), el("span", "skeleton skeleton-line"));
  return el("section", "attention", el("h2", "welcome-label", "Kræver opmærksomhed"), box);
}

// ---------- Hilsen og status ----------

export const DEFAULT_WELCOME = "Hvad kan jeg hjælpe med?";
// Tidligere standardtekster tæller som ikke sat.
const OLD_DEFAULTS = new Set(["Hvad kan jeg hjælpe med?", "Jeg har adgang til dine projekter, økonomi, mails og dokumenter"]);
// Statuslinjen under hilsenen: hvor meget der venter; uden data orgens egen velkomst eller standardteksten.
export function welcomeText(theme) {
  // Samme tal som boksens faner, når køen er hentet; ellers oversigtens tal.
  if (queue || overview) {
    const pending = queue ? queue.actions.length : pendingCount();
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
  root.hidden = failed && !overview && queueFailed && !queue;
  if (root.hidden) return root.replaceChildren();
  // Mens et punkt sendes eller rettes, tegnes boksen ikke om (fx når hilsenens tal kommer tilbage).
  if (inbox.busy || inbox.editing) return;
  if (!queue && !queueFailed) {
    root.setAttribute("aria-busy", "true");
    return root.replaceChildren(skeletonBlock(), ...(overview ? [suggestionsBlock(overview)] : []));
  }
  root.removeAttribute("aria-busy");
  root.replaceChildren(attentionBlock(), ...(overview ? [suggestionsBlock(overview)] : []));
  renderIcons();
}

async function fetchQueue(signal) {
  try {
    const res = await fetch("/api/agent-actions/approvals", { cache: "no-store", signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.actions) || typeof data.counts !== "object") throw new Error("Uventet svar");
    return data;
  } catch (err) {
    if (err.name === "AbortError") throw err;
    console.warn("Godkendelserne kunne ikke hentes til startskærmen:", err);
    return null;
  }
}

// queue: false henter kun hilsenens tal (efter en afsendelse, hvor køen allerede er opdateret i browseren).
export async function refreshOverview({ queue: withQueue = true } = {}) {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  loadedAt = Date.now();
  const queueRequest = withQueue ? fetchQueue(current.signal) : Promise.resolve(undefined);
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
  try {
    const fresh = await queueRequest;
    if (controller !== current) return;
    if (fresh) {
      queue = fresh;
      queueFailed = false;
    } else if (fresh === null) {
      queueFailed = true;
    }
  } catch (err) {
    if (err.name === "AbortError" || controller !== current) return;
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
