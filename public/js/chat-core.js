// Chattens kerne: markdown, beskedbobler og deres handlinger, afsendelse af beskeder, tema, forbindelser og opstart.
// Indgangsmodul (chat.html); udstiller det, andre moduler (Projekter, Godkendelser, Dokumenter …) bruger, som window.ChatApp.

import { addFileCard, clearAttachment, renderAttachment, uploadFile } from "./chat-upload.js";
import { $, app, form, input, messagesEl, mobileQuery, scroller, sendButton, state } from "./chat-state.js";
import { createTurn, streamInto } from "./chat-stream.js";
import { askInChat, blockedWhileBusy, closeSearch, draftInChat, loadConversations, newConversation, openArtifactInChat, openConversation, search, setUrl } from "./chat-history.js";
import { refreshOverview, renderOverview, welcomeText } from "./chat-overview.js";
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---------- Markdown (letvægts, ingen eksterne libraries). Al tekst escapes før HTML bygges. ----------

function safeUrl(url) {
  try {
    const parsed = new URL(url, window.location.href);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    // Ikke en gyldig URL i svaret: vises som tekst, ikke som link (forventet udfald, ikke en fejl).
    return null;
  }
}

function inlineFormatting(html) {
  return html
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

function renderInline(text) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  const link = (href, label) => keep(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  let s = text.replace(/\u0000/g, "");
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (match, label, url) => {
    const href = safeUrl(url);
    return href ? link(href, inlineFormatting(escapeHtml(label))) : match;
  });
  s = s.replace(/\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g, (url) => {
    const href = safeUrl(url);
    return href ? link(href, escapeHtml(url)) : url;
  });
  s = inlineFormatting(escapeHtml(s));
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

function splitRow(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function renderTable(rows) {
  const [head, , ...body] = rows;
  const th = splitRow(head).map((c) => `<th>${renderInline(c)}</th>`).join("");
  const tr = body.map((row) => `<tr>${splitRow(row).map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^\s*>/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const isTableStart = (lines, i) => /^\s*\|/.test(lines[i]) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "");
// "27. sep 2026" må ikke blive til en nummereret liste: et tal ≠ 1 starter kun en liste,
// hvis næste linje også er et listepunkt, og det kan ikke afbryde et afsnit (som i CommonMark).
function isListStart(lines, i, interrupting) {
  const m = lines[i].match(LIST_ITEM);
  if (!m) return false;
  if (!/\d/.test(m[2])) return Boolean(m[3].trim());
  if (parseInt(m[2], 10) === 1) return true;
  return !interrupting && LIST_ITEM.test(lines[i + 1] ?? "");
}
const isBlockStart = (lines, i) =>
  FENCE.test(lines[i]) || HEADING.test(lines[i]) || QUOTE.test(lines[i]) || isListStart(lines, i, true) || RULE.test(lines[i]) || isTableStart(lines, i);

function renderBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // Kodeblok – også ufærdig under streaming
    const fence = line.match(FENCE);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fence[1]}\\s*$`).test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const tag = heading[1].length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${renderInline(heading[2])}</${tag}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push("<hr>"); i++; continue; }

    // Blockquote → kort. Indholdet renderes rekursivt, så fed tekst, lister mm. virker inde i kortet.
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].replace(/^\s*> ?/, ""));
      out.push(`<blockquote>${renderBlocks(inner)}</blockquote>`);
      continue;
    }

    if (isTableStart(lines, i)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      out.push(renderTable(rows));
      continue;
    }

    const item = isListStart(lines, i, false) && line.match(LIST_ITEM);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_ITEM);
        if (m && /\d/.test(m[2]) === ordered) { items.push(m[3]); i++; continue; }
        // Indrykkede linjer hører til forrige punkt
        if (items.length && /^\s{2,}\S/.test(lines[i]) && !m) { items[items.length - 1] += `\n${lines[i].trim()}`; i++; continue; }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      const start = ordered ? parseInt(item[2], 10) : 1;
      const lis = items.map((it) => `<li>${it.split("\n").map(renderInline).join("<br>")}</li>`).join("");
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${lis}</${tag}>`);
      continue;
    }

    // Afsnit: enkelt linjeskift → <br>, tom linje → nyt afsnit
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) para.push(lines[i++]);
    const isNote = para.length === 1 && /^\[(Brugeren|Venter)[^\]]*\]$/.test(para[0].trim());
    out.push(`<p${isNote ? ' class="note"' : ""}>${para.map(renderInline).join("<br>")}</p>`);
  }
  return out.join("");
}

export function renderMarkdown(text) {
  return renderBlocks(text.replace(/\r\n?/g, "\n").split("\n"));
}

// Andel af afstanden til bunden der scrolles per frame, når chatten følger med under streaming.
const FOLLOW_EASE = 0.2;

// ---------- Småting: toast, scroll, input ----------

let toastTimer;
export function toast(text, kind = "success") {
  const el = $("toast");
  el.className = `toast ${kind}`;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}

function isNearBottom() {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
}
export const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// Følger chatten bunden? Afgøres af brugerens egne scroll-handlinger, ikke af afstanden lige nu:
// et smooth scroll er undervejs i op til et par hundrede ms og ville ellers ligne "brugeren scrollede op".
let followBottom = true;
let userScrollAt = 0;
let followFrame = 0;
for (const type of ["wheel", "touchmove", "mousedown", "keydown"]) {
  scroller.addEventListener(type, (event) => {
    userScrollAt = Date.now();
    // Tydelig hensigt om at læse længere oppe: stop med at følge med det samme.
    if ((type === "wheel" && event.deltaY < 0) || (type === "keydown" && ["PageUp", "ArrowUp", "Home"].includes(event.key))) followBottom = false;
  }, { passive: true });
}
scroller.addEventListener("scroll", () => {
  if (Date.now() - userScrollAt < 1000) followBottom = isNearBottom();
  if (isNearBottom()) $("jump").hidden = true;
});

export function scrollToBottom(smooth = true) {
  followBottom = true;
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth && !reducedMotion.matches ? "smooth" : "auto" });
  $("jump").hidden = true;
}

// Under streaming glider chatten med ned i takt med teksten: en eased bevægelse per frame, i stedet for
// gentagne scrollTo({ behavior: "smooth" }), som hver især genstarter animationen og får den til at hakke.
export function noteNewContent() {
  if (!followBottom) {
    $("jump").hidden = false;
    return;
  }
  if (!followFrame) followFrame = requestAnimationFrame(followStep);
}

function followStep() {
  followFrame = 0;
  // Brugeren er i gang med at scrolle selv; vent til næste stykke tekst.
  if (!followBottom || Date.now() - userScrollAt < 300) return;
  const target = scroller.scrollHeight - scroller.clientHeight;
  const distance = target - scroller.scrollTop;
  if (distance < 1) return;
  scroller.scrollTop = reducedMotion.matches || distance < 2 ? target : scroller.scrollTop + Math.max(1, distance * FOLLOW_EASE);
  followFrame = requestAnimationFrame(followStep);
}
$("jump").addEventListener("click", () => scrollToBottom(true));

export function setBusy(value) {
  state.busy = value;
  sendButton.disabled = value || input.disabled;
}
export function setInputLocked(locked) {
  input.disabled = locked;
  $("attach").disabled = locked;
  sendButton.disabled = locked || state.busy;
}
export function autoresize() {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

// ---------- Beskeder ----------

export function updateWelcome() {
  const empty = messagesEl.children.length === 0;
  $("welcome").hidden = !empty;
  messagesEl.hidden = empty;
}

// ---------- Handlinger på beskeder ----------

// Rå markdown per assistent-boble, til "Kopiér markdown".
export const rawMarkdown = new WeakMap();

// Ikoner til handlingsknapperne (statisk SVG, ingen brugerdata).
const ACTION_ICONS = {
  copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  markdown: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
  regenerate: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  edit: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
};

function actionButton(icon, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-action";
  button.innerHTML = icon;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(button);
  });
  return button;
}

function showTip(button, text) {
  button.querySelector(".action-tip")?.remove();
  const tip = document.createElement("span");
  tip.className = "action-tip";
  tip.setAttribute("role", "status");
  tip.textContent = text;
  button.append(tip);
  setTimeout(() => tip.remove(), 1500);
}

async function copyText(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    showTip(button, "Kopieret");
  } catch (err) {
    console.warn("Kunne ikke kopiere:", err);
    showTip(button, "Kunne ikke kopiere");
  }
}

export function addActions(el) {
  if (el.querySelector(":scope > .message-actions")) return;
  const bar = document.createElement("div");
  bar.className = "message-actions";
  bar.setAttribute("role", "toolbar");
  if (el.classList.contains("assistant")) {
    bar.setAttribute("aria-label", "Handlinger for svaret");
    bar.append(
      actionButton(ACTION_ICONS.copy, "Kopiér", (b) => copyText(b, el.querySelector(".content").innerText.trim())),
      actionButton(ACTION_ICONS.markdown, "Kopiér markdown", (b) => copyText(b, rawMarkdown.get(el) ?? "")),
      actionButton(ACTION_ICONS.regenerate, "Regenerér", () => regenerate(el)),
    );
  } else {
    bar.setAttribute("aria-label", "Handlinger for beskeden");
    bar.append(actionButton(ACTION_ICONS.edit, "Redigér", () => startEdit(el)));
  }
  el.prepend(bar);
}

// Brugerens besked, som et assistent-svar hører til: nærmeste bruger-boble før svaret.
function userBubbleBefore(el) {
  for (let node = el.previousElementSibling; node; node = node.previousElementSibling) {
    if (node.matches(".message.user")) return node;
  }
  return null;
}

// Sender en bruger-besked igen fra dens plads i samtalen: alt fra beskeden og frem erstattes.
function resendFrom(userEl, text) {
  if (blockedWhileBusy()) return;
  const index = Number(userEl?.dataset.index);
  if (!userEl || !Number.isInteger(index) || state.conversation[index]?.role !== "user") {
    toast("Beskeden kan ikke sendes igen.", "error");
    return;
  }
  if (state.conversation.slice(index + 1).some((m) => m.role === "user") && !confirm("De efterfølgende beskeder i samtalen bliver fjernet. Fortsæt?")) return;
  state.conversation = state.conversation.slice(0, index);
  for (let node = userEl; node; ) {
    const next = node.nextElementSibling;
    node.remove();
    node = next;
  }
  send(text, { attach: false });
}

function regenerate(assistantEl) {
  const userEl = userBubbleBefore(assistantEl);
  const index = Number(userEl?.dataset.index);
  resendFrom(userEl, state.conversation[index]?.content ?? "");
}

function startEdit(el) {
  if (blockedWhileBusy() || el.classList.contains("editing")) return;
  const original = state.conversation[Number(el.dataset.index)]?.content ?? el.querySelector(".text")?.textContent ?? "";
  const field = document.createElement("textarea");
  field.className = "edit-input";
  field.value = original;
  field.rows = 1;
  field.setAttribute("aria-label", "Redigér besked");
  const hint = document.createElement("small");
  hint.className = "edit-hint";
  hint.textContent = "Enter sender · Esc annullerer";
  const saved = [...el.childNodes];
  el.classList.add("editing");
  el.replaceChildren(field, hint);
  const fit = () => {
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  };
  fit();
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);

  const cancel = () => {
    el.classList.remove("editing");
    el.replaceChildren(...saved);
  };
  field.addEventListener("input", fit);
  field.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) return;
      cancel();
      resendFrom(el, text);
    }
  });
  field.addEventListener("blur", () => {
    if (el.isConnected && el.classList.contains("editing")) cancel();
  });
}

// Touch-enheder har ingen hover: et tryk på boblen viser/skjuler handlingerne.
const canHover = window.matchMedia("(hover: hover)");
messagesEl.addEventListener("click", (event) => {
  if (canHover.matches || event.target.closest("a, button, textarea, .message-actions")) return;
  const bubble = event.target.closest(".message.user, .message.assistant");
  for (const open of messagesEl.querySelectorAll(".message.actions-open")) if (open !== bubble) open.classList.remove("actions-open");
  bubble?.classList.toggle("actions-open");
});

// ---------- Tidsstempler ----------

const timeFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });

// Klokkeslæt nederst i boblen. Kun for beskeder i denne session; gemt historik har ingen tidspunkter pr. besked.
export function addTime(el, at = new Date()) {
  if (!el?.isConnected || el.querySelector(":scope > .message-time")) return;
  const time = document.createElement("time");
  time.className = "message-time";
  time.dateTime = at.toISOString();
  time.textContent = timeFormat.format(at).replace(":", ".");
  el.append(time);
}

// ---------- Projektet i samtalen (headeren) ----------

// Samtalen handler om et projekt, når et svar har et "Åbn projekt"-link, eller en besked nævner "projekt-id <uuid>"
// (som når man åbner chatten fra et projekt). Headeren viser så projekt, kunde og status og et link til projektet.
const PROJECT_ID = /projekt-id ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const projectCache = new Map();
let contextProjectId;

function conversationProjectId() {
  const link = [...messagesEl.querySelectorAll('a.quick-action[href^="#projects/"]')].at(-1);
  if (link) return decodeURIComponent(link.getAttribute("href").split("/")[1] || "") || null;
  for (const message of [...state.conversation].reverse()) {
    const match = typeof message.content === "string" ? message.content.match(PROJECT_ID) : null;
    if (match) return match[1];
  }
  return null;
}

function loadProject(id) {
  if (!projectCache.has(id)) {
    projectCache.set(
      id,
      fetch(`/api/projects/${encodeURIComponent(id)}`)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
    );
  }
  return projectCache.get(id);
}

async function updateChatContext() {
  const id = conversationProjectId();
  if (id === contextProjectId) return;
  contextProjectId = id;
  const avatar = $("chat-avatar");
  const subtitle = $("chat-subtitle");
  const open = $("open-project");
  const reset = () => {
    avatar.textContent = "N";
    avatar.classList.remove("project");
    subtitle.hidden = true;
    open.hidden = true;
  };
  if (!id) return reset();
  const project = await loadProject(id);
  if (contextProjectId !== id) return;
  if (!project) return reset();
  avatar.textContent = (project.title || "P").trim().charAt(0).toUpperCase();
  avatar.classList.add("project");
  subtitle.textContent = [project.title, project.customer?.name, ProjectUi.statusName(project.status)].filter(Boolean).join(" · ");
  subtitle.hidden = false;
  open.href = `#projects/${encodeURIComponent(id)}`;
  open.hidden = false;
}

let contextTimer = 0;
new MutationObserver(() => {
  clearTimeout(contextTimer);
  contextTimer = setTimeout(updateChatContext, 150);
}).observe(messagesEl, { childList: true });

// index: brugerbeskedens plads i conversation (bruges til regenerér/redigér).
// Kilde-tag over et assistent-svar; artefakter og hurtighandlinger under det.
export function addMeta(el, { sources = [], actions = [], artifacts: refs = [] }) {
  el.querySelector(":scope > .message-meta")?.remove();
  el.querySelector(":scope > .context-tag")?.remove();
  const badges = sources.filter((s) => CONNECTOR_META[s]);
  const isProjectId = (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
  const buttons = actions.filter(
    (a) => a.type === "tool_call" || (a.type === "external_link" && safeActionUrl(a.payload?.url)) || (a.type === "open_project" && isProjectId(a.payload?.projectId)),
  );
  if (!badges.length && !buttons.length && !refs.length) return;

  const meta = document.createElement("div");
  meta.className = "message-meta";
  if (refs.length) {
    const cards = document.createElement("div");
    cards.className = "artifact-cards";
    for (const ref of refs) cards.append(artifacts.card(ref));
    meta.append(cards);
  }
  // Kilderne står som et lille tag over svaret: "D OS  Dinero + Ordrestyring.dk".
  if (badges.length) {
    const tag = document.createElement("div");
    tag.className = "context-tag";
    tag.setAttribute("aria-label", `Kilder: ${badges.map((key) => CONNECTOR_META[key].name).join(", ")}`);
    const icons = document.createElement("span");
    icons.className = "context-tag-icons";
    for (const key of badges) icons.append(UiHelpers.SOURCES[key] ? UiHelpers.renderSourceIcon(key) : connectorIcon(key, 14));
    tag.append(icons, badges.map((key) => CONNECTOR_META[key].name).join(" + "));
    el.querySelector(":scope > .content")?.before(tag);
  }
  if (!buttons.length && !refs.length) return;
  if (buttons.length) {
    const row = document.createElement("div");
    row.className = "quick-actions";
    for (const action of buttons) {
      if (action.type === "open_project") {
        // Projektet åbnes i samme fane; samtalen ligger stadig i sidebaren.
        const link = document.createElement("a");
        link.className = "quick-action";
        link.href = `#projects/${encodeURIComponent(action.payload.projectId)}`;
        link.textContent = action.label;
        row.append(link);
      } else if (action.type === "external_link") {
        const link = document.createElement("a");
        link.className = "quick-action";
        link.href = safeActionUrl(action.payload.url);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = action.label;
        row.append(link);
      } else {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quick-action primary";
        button.textContent = action.label;
        button.addEventListener("click", () => runAction(action));
        row.append(button);
      }
    }
    meta.append(row);
  }
  el.append(meta);
}

// tool_call-handling: knappens tekst sendes som brugerens besked, og serveren viser bekræftelseskortet for toolet.
async function runAction(action) {
  if (state.busy || input.disabled) return;
  const userMessage = { role: "user", content: action.label };
  const history = state.conversation.map(({ role, content }) => ({ role, content }));
  state.conversation.push(userMessage);
  const userEl = addMessage("user", action.label, state.conversation.length - 1);
  addTime(userEl);
  setBusy(true);
  const turn = createTurn({ userIndex: state.conversation.length - 1, userEl });
  const outcome = await streamInto(turn, "/api/chat/action", {
    conversationId: state.currentId || undefined,
    messages: history,
    label: action.label,
    action: action.payload,
  });
  if (outcome !== "confirm") {
    setBusy(false);
    if (!mobileQuery.matches) input.focus();
  }
}

export function addMessage(role, content, index) {
  const el = document.createElement("div");
  el.className = `message ${role}`;
  if (role === "assistant") {
    el.innerHTML = `<div class="content md">${renderMarkdown(content)}</div>`;
    if (/<(table|blockquote)/.test(el.innerHTML)) el.classList.add("wide");
    rawMarkdown.set(el, content);
  } else {
    // Teksten ligger i sit eget element, så toolbaren ikke bliver en del af den.
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = content;
    el.append(text);
    if (index !== undefined) el.dataset.index = String(index);
  }
  if (role === "assistant" || index !== undefined) addActions(el);
  messagesEl.appendChild(el);
  updateWelcome();
  return el;
}

export function addError(text, { loginLink = false, parent = messagesEl } = {}) {
  const el = document.createElement("div");
  el.className = parent === messagesEl ? "message error" : "message error inline";
  el.textContent = text;
  if (loginLink) {
    el.append(" ");
    const link = document.createElement("a");
    link.href = "/login";
    link.textContent = "Log ind igen";
    el.appendChild(link);
  }
  parent.appendChild(el);
  updateWelcome();
  scrollToBottom();
}

// attach: false ved regenerér/redigér, så en fil der ligger klar i feltet ikke kommer med.
export async function send(textOverride, { attach = true } = {}) {
  if (state.busy || input.disabled) return;
  if (state.attachment?.status === "uploading") {
    toast("Vent til filen er uploadet.", "error");
    return;
  }
  const file = attach && state.attachment?.status === "ready" ? state.attachment : null;
  // En fil kan sendes uden tekst; så beder vi om en generel analyse.
  const text = (textOverride ?? input.value).trim() || (file ? "Analysér denne fil." : "");
  if (!text) return;

  if (textOverride === undefined) {
    input.value = "";
    autoresize();
  }
  if (file) {
    addFileCard(file);
    clearAttachment();
  }
  const userMessage = { role: "user", content: text };
  state.conversation.push(userMessage);
  const userEl = addMessage("user", text, state.conversation.length - 1);
  addTime(userEl);

  setBusy(true);
  const turn = createTurn({ userIndex: state.conversation.length - 1, userEl });
  const outcome = await streamInto(turn, "/api/chat", {
    conversationId: state.currentId || undefined,
    messages: state.conversation,
    fileId: file?.info.fileId,
  });
  // Fejlede beskeden helt, får brugeren filen tilbage, så næste forsøg også har den med.
  if (outcome === "error" && file && !state.conversation.includes(userMessage) && !state.attachment) {
    state.attachment = file;
    renderAttachment();
  }
  // Ved bekræftelse forbliver chatten optaget, indtil brugeren har svaret.
  if (outcome !== "confirm") {
    setBusy(false);
    if (!mobileQuery.matches) input.focus();
  }
}

// ---------- Tema ----------

function renderThemeToggle() {
  const dark = document.documentElement.dataset.theme === "dark";
  // SVG-elementer har ingen .hidden-property, så attributten sættes direkte.
  document.querySelector(".icon-moon").toggleAttribute("hidden", dark);
  document.querySelector(".icon-sun").toggleAttribute("hidden", !dark);
  $("theme-toggle").setAttribute("aria-label", dark ? "Skift til lyst tema" : "Skift til mørkt tema");
}
$("theme-toggle").addEventListener("click", () => {
  setColorScheme(getColorScheme() === "dark" ? "light" : "dark");
  renderThemeToggle();
});
renderThemeToggle();

// ---------- Forbindelser ----------

const CONNECTION_KEYS = ["outlook", "slack", "google", "economic", "dinero", "eregnskab", "ordrestyring", "minuba"];

// Den kompakte linje i sidebaren: hvert system som et logo med statusprik; navn og status står i tooltippet.
function renderConnectionSummary(failed = false) {
  if (failed) {
    const none = document.createElement("span");
    none.className = "connection-none";
    none.textContent = "Kunne ikke hente status";
    return $("connection-summary").replaceChildren(none);
  }
  const items = CONNECTION_KEYS.map((key) => {
    const row = $(`${key}-dot`).closest(".connection");
    const on = $(`${key}-dot`).classList.contains("on");
    const label = `${row.querySelector("strong").textContent}: ${on ? $(`${key}-status`).textContent : "Ikke forbundet"}`;
    const item = document.createElement("span");
    item.className = on ? "connection-icon" : "connection-icon off";
    item.title = label;
    item.setAttribute("role", "img");
    item.setAttribute("aria-label", label);
    const dot = document.createElement("span");
    dot.className = on ? "connection-dot on" : "connection-dot";
    item.append(connectorIcon(key, 16), dot);
    return item;
  });
  $("connection-summary").replaceChildren(...items);
}

// connectors er null, hvis status ikke kunne hentes. enabled = personlige connectors orgen tillader.
function renderConnectors(connectors, enabled = []) {
  renderConnectorRows(connectors, enabled);
  renderConnectionSummary(!connectors);
}

function renderConnectorRows(connectors, enabled) {
  const set = (key, connected, text, canConnect) => {
    $(`${key}-dot`).classList.toggle("on", connected);
    $(`${key}-status`).textContent = text;
    const link = document.getElementById(`${key}-connect`);
    if (link) link.hidden = !canConnect;
  };
  if (!connectors) {
    for (const key of CONNECTION_KEYS) set(key, false, "Kunne ikke hente status", false);
    return;
  }
  const DISABLED = "Ikke aktiveret af din organisation";
  if (enabled.includes("outlook")) {
    set("outlook", connectors.outlook, connectors.outlook ? "Microsoft 365" : "Ikke forbundet", !connectors.outlook);
  } else {
    set("outlook", false, DISABLED, false);
  }
  const slack = connectors.slack || {};
  if (enabled.includes("slack")) {
    set("slack", Boolean(slack.connected), slack.connected ? slack.teamName || "Forbundet" : "Ikke forbundet", !slack.connected);
  } else {
    set("slack", false, DISABLED, false);
  }
  const google = connectors.google || {};
  if (enabled.includes("google")) {
    set("google", Boolean(google.connected), google.connected ? "Google Workspace" : "Ikke forbundet", !google.connected);
  } else {
    set("google", false, DISABLED, false);
  }
  const economic = connectors.economic || {};
  if (enabled.includes("economic")) {
    set("economic", Boolean(economic.connected), economic.connected ? economic.companyName || "Forbundet" : "Ikke forbundet", !economic.connected);
  } else {
    set("economic", false, DISABLED, false);
  }
  const dinero = connectors.dinero || {};
  if (enabled.includes("dinero")) {
    set("dinero", Boolean(dinero.connected), dinero.connected ? dinero.organizationName || "Forbundet" : "Ikke forbundet", !dinero.connected);
  } else {
    set("dinero", false, DISABLED, false);
  }
  const eregnskab = connectors.eregnskab || {};
  if (enabled.includes("eregnskab")) {
    const name = eregnskab.companyName || "Forbundet";
    set("eregnskab", Boolean(eregnskab.connected), eregnskab.connected ? (eregnskab.demo ? `${name} · demo` : name) : "Ikke forbundet", !eregnskab.connected);
  } else {
    set("eregnskab", false, DISABLED, false);
  }
  const ordrestyring = connectors.ordrestyring || {};
  if (enabled.includes("ordrestyring")) {
    const name = ordrestyring.companyName || "Forbundet";
    set("ordrestyring", Boolean(ordrestyring.connected), ordrestyring.connected ? (ordrestyring.demo ? `${name} · demo` : name) : "Ikke forbundet", !ordrestyring.connected);
  } else {
    set("ordrestyring", false, DISABLED, false);
  }
  const minuba = connectors.minuba || {};
  if (enabled.includes("minuba")) {
    const name = minuba.companyName || "Forbundet";
    set("minuba", Boolean(minuba.connected), minuba.connected ? (minuba.demo ? `${name} · demo` : name) : "Ikke forbundet", !minuba.connected);
  } else {
    set("minuba", false, DISABLED, false);
  }
}

function applyTheme(theme = {}) {
  // Platformens farver er neutrale (layout.css); orgen styrer kun primærfarven (accent-bjælke og send-knap).
  if (theme.primaryColor) {
    document.documentElement.style.setProperty("--primary", theme.primaryColor);
    document.documentElement.style.setProperty("--org-primary", theme.primaryColor);
  }
  // Præsentationernes accentfarve (titelslide og grafer, se chat.css og artifacts.js).
  if (theme.accentColor) document.documentElement.style.setProperty("--org-accent", theme.accentColor);

  state.brandTitle = theme.companyName?.trim() || APP_NAME;
  $("brand-name").textContent = state.brandTitle;
  // De andre moduler sætter selv fanetitlen.
  if (platformNav.current() === "chat") document.title = `${state.currentId ? $("title").textContent : "Chat"} · ${APP_NAME}`;

  // Lille mærke i sidebaren: logoet, ellers forbogstavet i navnet.
  const mark = $("brand-mark");
  const logoUrl = theme.logoUrl?.trim();
  if (logoUrl) {
    if (mark.querySelector("img")?.getAttribute("src") !== logoUrl) mark.replaceChildren(Object.assign(document.createElement("img"), { src: logoUrl, alt: "" }));
  } else {
    mark.textContent = state.brandTitle.charAt(0).toUpperCase();
  }
  mark.classList.toggle("has-logo", Boolean(logoUrl));
  applyOrgFavicon(theme);
  // Orgens logo er det første man ser i en ny samtale: stort og centreret over velkomsten.
  const welcomeLogo = $("welcome-logo");
  if (logoUrl) {
    welcomeLogo.src = logoUrl;
    welcomeLogo.alt = state.brandTitle;
  } else {
    welcomeLogo.removeAttribute("src");
  }
  welcomeLogo.hidden = !logoUrl;

  $("welcome-message").textContent = welcomeText(theme);
  // Den tidligere standard-placeholder tæller som ikke sat.
  const placeholder = theme.chatPlaceholder?.trim();
  input.placeholder = placeholder && placeholder !== "Spørg mig om noget..." && placeholder !== "Skriv en besked..." ? placeholder : "Skriv en besked eller spørg om noget...";
}

applyTheme(window.__ORG_THEME__ || {});

fetch("/api/me")
  .then((res) => {
    if (res.status === 401) {
      window.location.href = "/login";
      return null;
    }
    return res.json();
  })
  .then((data) => {
    if (!data) return;
    state.me = data;
    applyTheme(data.theme || {});
    initUserMenu(data);
    // Brugerens avatar ved egne beskeder (chat.css, .message.user::after).
    messagesEl.style.setProperty("--user-initial", JSON.stringify(userInitials(data).charAt(0) || "?"));
    const isAdmin = ["platform_admin", "org_admin"].includes(data.role);
    $("admin-link").hidden = !isAdmin;
    $("admin-link").href = data.role === "platform_admin" ? "/settings#all-orgs" : "/settings#users";
    $("admin-label").textContent = data.role === "org_admin" ? "Brugere" : "Administration";

    const orgName = data.organization?.name?.trim();
    $("user-org").textContent = orgName || "";
    $("user-org").hidden = !orgName;
    // Hilsenen har brugerens navn, og velkomsten kan komme fra orgens tema.
    renderOverview();

    const enabled = data.enabledPersonalConnectors || [];
    renderConnectors(data.connectors, enabled);
    const c = data.connectors;
    // Kun når brugeren intet har forbundet, og organisationen heller intet har sat op. Har orgen systemer slået til,
    // viser startskærmen forslag til dem i stedet, og "+ Forbind flere systemer" ligger i Forbindelser.
    const nothingConnected = c && !c.outlook && !c.slack?.connected && !c.google?.connected && !c.economic?.connected && !c.dinero?.connected && !c.eregnskab?.connected && !c.ordrestyring?.connected && !c.minuba?.connected && !c.sql?.personal && !c.sql?.shared;
    if (nothingConnected && enabled.length === 0) {
      $("welcome-hint").textContent = "Din organisation har endnu ikke slået nogen forbindelser til – men du kan altid bede mig læse en webside.";
      $("welcome-hint").hidden = false;
    }
  })
  .catch(() => renderConnectors(null));

// Luk forbindelses-menuen ved klik udenfor.
const connectionsEl = $("connections");
document.addEventListener("click", (event) => {
  if (connectionsEl.open && !connectionsEl.contains(event.target)) connectionsEl.open = false;
});

// ---------- Events ----------

form.addEventListener("submit", (event) => {
  event.preventDefault();
  send();
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
input.addEventListener("input", autoresize);

$("attach").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = ""; // samme fil kan vælges igen
  if (file) uploadFile(file);
});

for (const id of ["chips", "composer-chips"]) {
  $(id).addEventListener("click", (event) => {
    const chip = event.target.closest(".chip");
    if (chip?.dataset.send) send(chip.dataset.send);
  });
}

$("new-chat").addEventListener("click", newConversation);

document.addEventListener("keydown", (event) => {
  const mod = event.metaKey || event.ctrlKey;
  // Ctrl/⌘+N er reserveret af de fleste browsere (nyt vindue); Ctrl/⌘+Shift+O virker overalt.
  if (mod && ((event.key.toLowerCase() === "n" && !event.shiftKey) || (event.key.toLowerCase() === "o" && event.shiftKey))) {
    event.preventDefault();
    newConversation();
  }
  // Dialogen lukker selv på Escape; resten af siden skal ikke reagere.
  if (event.key === "Escape" && !economicDialog.open) {
    if (connectionsEl.open) {
      connectionsEl.open = false;
      connectionsEl.querySelector("summary").focus();
    } else if (search) {
      closeSearch();
    } else if (app.classList.contains("open")) {
      setSidebarOpen(false);
    }
  }
});

// ---------- Start ----------

// Tilbage fra en connector-OAuth (eller en afvist admin-side): vis resultatet én gang.
// ---------- e-conomic: tokens indtastes her, da e-conomic ikke bruger OAuth ----------

async function refreshConnectors() {
  try {
    const res = await fetch("/api/me", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    state.me = data;
    renderConnectors(data.connectors, data.enabledPersonalConnectors || []);
  } catch (err) { console.warn("Forbindelser kunne ikke opdateres:", err); }
}

const economicDialog = $("economic-dialog");
const economicForm = $("economic-form");
const economicError = $("economic-error");

$("economic-connect").addEventListener("click", () => {
  connectionsEl.open = false;
  economicForm.reset();
  economicError.hidden = true;
  economicDialog.showModal();
});
$("economic-cancel").addEventListener("click", () => economicDialog.close());

economicForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const appSecretToken = economicForm.elements.appSecretToken.value.trim();
  const agreementGrantToken = economicForm.elements.agreementGrantToken.value.trim();
  if (!appSecretToken || !agreementGrantToken) {
    economicError.textContent = "Udfyld begge tokens.";
    economicError.hidden = false;
    return;
  }
  const save = $("economic-save");
  save.disabled = true;
  save.textContent = "Tester forbindelsen…";
  economicError.hidden = true;
  try {
    const res = await fetch("/api/economic-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appSecretToken, agreementGrantToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || "Kunne ikke forbinde til e-conomic.");
    economicDialog.close();
    $("welcome-hint").hidden = true;
    toast(`${data.message || "e-conomic er forbundet"}. Du kan nu spørge til kunder, fakturaer og varer.`);
    refreshConnectors();
  } catch (err) {
    console.warn("e-conomic kunne ikke forbindes:", err);
    economicError.textContent = err.message;
    economicError.hidden = false;
  } finally {
    save.disabled = false;
    save.textContent = "Gem tokens";
  }
});

const RESULT_MESSAGES = {
  outlook: {
    connected: ["success", "Microsoft 365 er forbundet. Du kan nu spørge til mail, kalender, filer, kontakter og opgaver."],
    cancelled: ["error", "Forbindelsen til Outlook blev annulleret."],
    error: ["error", "Outlook-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  slack: {
    connected: ["success", "Slack er forbundet. Du kan nu spørge til dine kanaler og beskeder."],
    cancelled: ["error", "Forbindelsen til Slack blev annulleret."],
    error: ["error", "Slack-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  google: {
    connected: ["success", "Google er forbundet. Du kan nu spørge til Gmail, kalender, Drive, kontakter og opgaver."],
    partial: ["error", "Google er forbundet, men ikke alle tilladelser blev givet. Forbind igen og sæt flueben ved alle for at bruge alle funktioner."],
    cancelled: ["error", "Forbindelsen til Google blev annulleret."],
    error: ["error", "Google-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  economic: {
    connected: ["success", "e-conomic er forbundet. Du kan nu spørge til kunder, fakturaer og varer."],
    cancelled: ["error", "Forbindelsen til e-conomic blev annulleret."],
    expired: ["error", "e-conomic-forbindelsen skal startes fra Forbindelser. Prøv igen derfra."],
    error: ["error", "e-conomic-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  dinero: {
    connected: ["success", "Dinero er forbundet. Du kan nu spørge til fakturaer, kontakter, produkter og saldobalance."],
  },
  error: { admin: ["error", "Administrationen kræver administratoradgang."] },
};
const params = new URLSearchParams(window.location.search);
for (const [param, messages] of Object.entries(RESULT_MESSAGES)) {
  const result = messages[params.get(param)];
  if (result) toast(result[1], result[0]);
}

updateWelcome();
renderOverview();
loadConversations();
const startId = params.get("c");
const opensConversation = Boolean(startId && /^[0-9a-f-]{36}$/i.test(startId));
if (opensConversation) openConversation(startId, { navigate: false });
else setUrl();
// Et forslag valgt i velkomstguiden (/chat?q=…) stilles med det samme i en ny samtale.
const startQuestion = params.get("q")?.trim().slice(0, 500);
if (startQuestion && !startId) send(startQuestion);
// Oversigten hører til den tomme samtale; åbnes en bestemt samtale, hentes den først ved "Ny samtale".
else if (!opensConversation) refreshOverview();

// Det, de klassiske scripts (Projekter, Godkendelser, Rapporter, Dokumenter, Præsentationer) bruger fra chatten.
window.ChatApp = Object.freeze({ askInChat, draftInChat, openArtifactInChat });
