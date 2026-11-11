// Samtalehistorikken i sidebaren: liste, søgning, åbn, ny, omdøb og slet, samt indgangene fra andre moduler (askInChat osv.).

import { clearAttachment } from "./chat-upload.js";
import { addMessage, addMeta, autoresize, scrollToBottom, send, toast, updateWelcome } from "./chat-core.js";
import { $, input, messagesEl, state } from "./chat-state.js";
import { refreshOverview } from "./chat-overview.js";
// ---------- Samtaler ----------

const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
const dayYearFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const daysAgo = (date) => Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);

// Datogruppen i sidebarens samtaleliste.
function dateGroup(value) {
  const days = daysAgo(new Date(value));
  if (days <= 0) return "I dag";
  if (days === 1) return "I går";
  return days <= 7 ? "Sidste 7 dage" : "Ældre";
}

function relativeDate(value) {
  const date = new Date(value);
  const days = daysAgo(date);
  if (days <= 0) return "I dag";
  if (days === 1) return "I går";
  const format = date.getFullYear() === new Date().getFullYear() ? dayFormat : dayYearFormat;
  return format.format(date).replace(/\.$/, "").replace(/\.(\s\d{4})$/, "$1");
}

// ---------- Søgning ----------

const SEARCH_DEBOUNCE_MS = 300;
export let search = null; // { query, results } mens en søgning er aktiv; null viser den normale liste
let searchTimer = 0;
let searchController = null;

// Tekst med søgeordene markeret i <mark>; bygges som DOM-noder, aldrig som HTML.
function highlight(text, query) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const fragment = document.createDocumentFragment();
  if (!terms.length) {
    fragment.append(text);
    return fragment;
  }
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  for (const part of text.split(pattern)) {
    if (!part) continue;
    if (terms.includes(part.toLowerCase())) fragment.append(Object.assign(document.createElement("mark"), { textContent: part }));
    else fragment.append(part);
  }
  return fragment;
}

function renderSearchResults() {
  const { query, results, loading } = search;
  $("history-title").textContent = loading && !results ? "Søger…" : "Søgeresultater";
  const list = $("conversation-list");
  list.classList.add("search-results");
  list.replaceChildren(
    ...(results || []).map((r) => {
      const li = document.createElement("li");
      li.className = r.id === state.currentId ? "conversation-item active" : "conversation-item";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "conversation-open";
      if (r.id === state.currentId) open.setAttribute("aria-current", "page");
      const strong = document.createElement("strong");
      strong.append(highlight(r.title, query));
      const snippet = document.createElement("span");
      snippet.className = "snippet";
      snippet.append(highlight(r.snippet, query));
      const small = document.createElement("small");
      small.textContent = relativeDate(r.updatedAt);
      open.append(strong, ...(r.snippet ? [snippet] : []), small);
      open.addEventListener("click", () => openConversation(r.id));
      li.append(open);
      return li;
    }),
  );
  const empty = $("list-empty");
  empty.textContent = search.error || `Ingen samtaler matcher "${query}".`;
  empty.hidden = !results || results.length > 0;
}

async function runSearch(query) {
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  try {
    const res = await fetch(`/api/conversations/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
    if (res.status === 401) return void (window.location.href = "/login");
    if (!res.ok) throw new Error();
    const data = await res.json();
    if (searchController !== controller || search?.query !== query) return;
    search = { query, results: data.results };
  } catch (err) {
    console.warn("Søgning i samtaler fejlede:", err);
    if (err.name === "AbortError" || searchController !== controller || search?.query !== query) return;
    search = { query, results: [], error: "Søgningen fejlede. Prøv igen." };
  }
  renderConversationList();
}

function onSearchInput() {
  const query = $("search").value.trim();
  $("search-clear").hidden = !$("search").value;
  clearTimeout(searchTimer);
  if (!query) return closeSearch({ keepFocus: true });
  // Tidligere resultater bliver stående, indtil de nye er hentet.
  search = { query, results: search?.results ?? null, loading: true };
  renderConversationList();
  searchTimer = setTimeout(() => runSearch(query), SEARCH_DEBOUNCE_MS);
}

export function closeSearch({ keepFocus = false } = {}) {
  clearTimeout(searchTimer);
  searchController?.abort();
  searchController = null;
  const wasActive = search !== null || $("search").value;
  search = null;
  $("search").value = "";
  $("search-clear").hidden = true;
  if (wasActive) renderConversationList();
  if (!keepFocus) $("search").blur();
}

$("search").addEventListener("input", onSearchInput);
$("search").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  }
});
$("search-clear").addEventListener("click", () => {
  closeSearch({ keepFocus: true });
  $("search").focus();
});

// Klokkeslæt i dag, ellers kort dato ("14.05", "3. nov").
const clockFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
const shortDateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
function shortTime(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return at.toDateString() === new Date().toDateString() ? clockFormat.format(at).replace(":", ".") : shortDateFormat.format(at).replace(/([a-zæøå])\./, "$1");
}

function renderConversationList() {
  if (search) return renderSearchResults();
  $("history-title").textContent = "Samtaler";
  $("conversation-list").classList.remove("search-results");
  $("list-empty").textContent = conversationsFailed ? "Samtalerne kunne ikke hentes. Genindlæs siden for at prøve igen." : "Ingen samtaler endnu. Start en ny med knappen ovenfor.";
  const list = $("conversation-list");
  // Listen er sorteret efter seneste aktivitet, så en ny gruppe starter, hver gang gruppen skifter.
  let group = null;
  list.replaceChildren(
    ...state.conversations.flatMap((c) => {
      const heading = [];
      if (dateGroup(c.updatedAt) !== group) {
        group = dateGroup(c.updatedAt);
        heading.push(Object.assign(document.createElement("li"), { className: "conversation-group", textContent: group }));
      }
      const li = document.createElement("li");
      li.className = c.id === state.currentId ? "conversation-item active" : "conversation-item";

      const open = document.createElement("button");
      open.type = "button";
      open.className = "conversation-open";
      if (c.id === state.currentId) open.setAttribute("aria-current", "page");
      // Titel og tidspunkt øverst, uddrag af sidste besked under (serveren sender preview; ældre servere gør ikke).
      const top = document.createElement("span");
      top.className = "conversation-top";
      const strong = document.createElement("strong");
      strong.textContent = c.title;
      const time = document.createElement("span");
      time.className = "conversation-time";
      time.textContent = shortTime(c.updatedAt);
      top.append(strong, time);
      const small = document.createElement("small");
      small.textContent = relativeDate(c.updatedAt);
      open.title = `${c.title} · ${small.textContent}`;
      open.append(top, small);
      if (c.preview) {
        const preview = document.createElement("span");
        preview.className = "conversation-preview";
        preview.textContent = c.preview;
        open.append(preview);
      }
      open.addEventListener("click", () => openConversation(c.id));

      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-button conversation-delete";
      del.setAttribute("aria-label", `Slet "${c.title}"`);
      del.title = "Slet samtale";
      del.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
      del.addEventListener("click", () => removeConversation(c));

      li.append(open, del);
      return [...heading, li];
    }),
  );
  $("list-empty").hidden = state.conversations.length > 0;
  list.removeAttribute("aria-busy");
}

// Fejler hentningen, siger listen det, i stedet for at påstå at der ingen samtaler er.
let conversationsFailed = false;

export async function loadConversations() {
  try {
    const res = await fetch("/api/conversations");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.conversations = (await res.json()).conversations;
    conversationsFailed = false;
  } catch (err) {
    console.warn("Samtaler kunne ikke hentes:", err);
    conversationsFailed = true;
    toast("Kunne ikke hente dine samtaler.", "error");
  }
  renderConversationList();
}

function setTitle(title) {
  const el = $("title");
  el.textContent = title || "Ny samtale";
  el.classList.toggle("editable", Boolean(state.currentId));
  if (platformNav.current() === "chat") document.title = `${state.currentId ? title : "Chat"} · ${APP_NAME}`;
}

// Hashen (#chat, #reports, …) er det aktive modul og bevares.
export function setUrl() {
  const url = new URL(window.location.href);
  url.search = state.currentId ? `?c=${state.currentId}` : "";
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// Serveren har gemt samtalen: nyt id ved første svar, ny titel og placering øverst i listen.
export function onConversationSaved(saved) {
  const isNew = state.currentId !== saved.id;
  state.currentId = saved.id;
  state.conversations = [{ id: saved.id, title: saved.title, updatedAt: saved.updatedAt }, ...state.conversations.filter((c) => c.id !== saved.id)];
  renderConversationList();
  setTitle(saved.title);
  if (isNew) setUrl();
}

export function onTitle({ id, title }) {
  if (!id || !title) return;
  state.conversations = state.conversations.map((c) => (c.id === id ? { ...c, title } : c));
  renderConversationList();
  if (id === state.currentId) setTitle(title);
}

export function blockedWhileBusy() {
  if (!state.busy) return false;
  toast("Vent til svaret er færdigt – eller svar på bekræftelsen.", "error");
  return true;
}

function resetChat() {
  artifacts.reset();
  messagesEl.replaceChildren();
  state.conversation = [];
  clearAttachment();
  $("jump").hidden = true;
  updateWelcome();
}

export function newConversation() {
  if (blockedWhileBusy()) return;
  platformNav.go("chat");
  state.currentId = null;
  resetChat();
  setTitle("Ny samtale");
  setUrl();
  renderConversationList();
  closeSidebarOnMobile();
  input.focus();
  refreshOverview();
}

// navigate: false ved sideindlæsning, så et andet modul i URL'en (fx #reports) bliver stående.
export async function openConversation(id, { navigate = true } = {}) {
  if (blockedWhileBusy()) return;
  // Samtalerne ligger i den fælles sidebar, så et klik fra et andet modul går til chatten.
  if (navigate) platformNav.go("chat");
  if (id === state.currentId && messagesEl.children.length) {
    closeSidebarOnMobile();
    return;
  }
  let data;
  try {
    const res = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
    if (res.status === 401) return void (window.location.href = "/login");
    if (!res.ok) throw new Error(res.status === 404 ? "Samtalen findes ikke længere." : "Kunne ikke åbne samtalen.");
    data = await res.json();
  } catch (err) {
    console.warn("Samtalen kunne ikke åbnes:", err);
    toast(err.message || "Kunne ikke åbne samtalen.", "error");
    if (id === state.currentId || !state.currentId) newConversation();
    return;
  }
  state.currentId = data.id;
  resetChat();
  artifacts.load(data.id);
  state.conversation = data.messages;
  data.messages.forEach((m, i) => {
    const el = addMessage(m.role, m.content, m.role === "user" ? i : undefined);
    if (m.role === "assistant") addMeta(el, m);
  });
  setTitle(data.title);
  setUrl();
  renderConversationList();
  closeSidebarOnMobile();
  requestAnimationFrame(() => scrollToBottom(false));
}

// Andre moduler (fx Dokumenter) stiller et spørgsmål i en ny samtale; newConversation skifter til chatten.
export function askInChat(text) {
  if (blockedWhileBusy()) return;
  newConversation();
  send(text);
}

// Som askInChat, men beskeden står klar i feltet, så brugeren kan rette den og selv sende (fx fra Godkendelser).
export function draftInChat(text) {
  if (blockedWhileBusy()) return;
  newConversation();
  setDraft(text);
}

function setDraft(text) {
  input.value = text;
  autoresize();
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

// Præsentationer-modulet åbner et artefakt i split-view: i dets samtale, så man kan bede om ændringer, ellers i en ny.
// Et artefakt med content (eksempler uden for databasen) vises direkte; ellers hentes det. draft forudfylder beskedfeltet.
export async function openArtifactInChat(artifact, { draft } = {}) {
  if (blockedWhileBusy()) return;
  if (artifact.conversationId) await openConversation(artifact.conversationId);
  else newConversation();
  if (artifact.content) artifacts.add(artifact);
  else artifacts.open(artifact.id);
  if (draft) setDraft(draft);
}

async function removeConversation(c) {
  if (c.id === state.currentId && blockedWhileBusy()) return;
  if (!confirm(`Slet samtalen "${c.title}"? Det kan ikke fortrydes.`)) return;
  try {
    const res = await fetch(`/api/conversations/${encodeURIComponent(c.id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error();
  } catch (err) {
    console.warn("Samtalen kunne ikke slettes:", err);
    toast("Kunne ikke slette samtalen.", "error");
    return;
  }
  state.conversations = state.conversations.filter((x) => x.id !== c.id);
  if (c.id === state.currentId) newConversation();
  else renderConversationList();
}

// Titel kan omdøbes ved klik (kun gemte samtaler).
$("title").addEventListener("click", () => {
  if (!state.currentId) return;
  const button = $("title");
  const field = document.createElement("input");
  field.className = "title-input";
  field.value = button.textContent;
  field.maxLength = 200;
  field.setAttribute("aria-label", "Samtaletitel");
  button.hidden = true;
  button.after(field);
  field.focus();
  field.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const title = field.value.trim();
    field.remove();
    button.hidden = false;
    if (!save || !title || title === button.textContent) return;
    const previous = button.textContent;
    setTitle(title);
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(state.currentId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) throw new Error();
      const saved = await res.json();
      state.conversations = state.conversations.map((c) => (c.id === saved.id ? { ...c, title: saved.title } : c));
      renderConversationList();
    } catch (err) {
      console.warn("Samtalen kunne ikke omdøbes:", err);
      setTitle(previous);
      toast("Kunne ikke omdøbe samtalen.", "error");
    }
  };
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); finish(true); }
    if (event.key === "Escape") finish(false);
  });
  field.addEventListener("blur", () => finish(true));
});

// Sidebaren (åbn/luk, moduler) styres af navigation.js. Tilbage i chatten får fanen samtalens titel igen.
document.addEventListener("modulechange", (event) => {
  if (event.detail.module === "chat") document.title = `${state.currentId ? $("title").textContent : "Chat"} · ${APP_NAME}`;
});
