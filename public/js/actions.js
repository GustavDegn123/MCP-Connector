// Agenter-modulet: en indbakke over det, salgsagenten har forberedt og venter på brugerens godkendelse. Øverst tallene
// (GET /api/agent-actions/stats), derunder køen pr. kategori (GET /api/agent-actions/pending): betalingspåmindelser, tilbud,
// kundesvar og opfølgning, der hver kan godkendes (POST …/:id/approve sender mailen), afvises med en årsag (POST …/:id/reject)
// eller rettes først (PUT …/:id/draft), og nederst statusopdateringerne som en feed, der ikke skal godkendes. Agentens
// indstillinger (GET/PUT /api/agents/settings) og status og "Kør nu" (/api/agents, /api/agents/sales/run) ligger bag
// "Indstillinger". Antallet af ventende mails står som badge på Agenter i sidebaren.
// Mailtekst, navne og emner er upålidelig brugerdata og sættes kun som tekst.
// navigation.js kalder initActions(section) første gang modulet vises; data hentes igen ved hvert besøg.

// Køens kategorier i den rækkefølge, de haster (AGENT_CATEGORIES i src/connectors/inbox/agent-actions.ts).
const AGENT_CATEGORIES = {
  payment_reminder: { name: "Betalingspåmindelser", icon: "banknote", tone: "warning", desc: "Automatiske rykkere for forfaldne fakturaer", empty: "Ingen betalingspåmindelser venter lige nu" },
  quote_send: { name: "Tilbud", icon: "file-text", tone: "accent", desc: "Tilbud genereret fra nye henvendelser", empty: "Ingen tilbud venter lige nu" },
  replies: { name: "Kundesvar", icon: "reply", tone: "purple", desc: "Svar på spørgsmål og opklarende mails", empty: "Ingen kundesvar venter lige nu" },
  followup: { name: "Opfølgning", icon: "refresh-cw", tone: "success", desc: "Automatisk opfølgning på ubesvarede tilbud", empty: "Ingen opfølgninger venter lige nu" },
};
const STATUS_CATEGORY = { name: "Statusopdateringer", icon: "bell", tone: "neutral", desc: "Tilbud accepteret, afvist eller tabt", empty: "Ingen statusopdateringer de seneste 14 dage" };

// Hvad mailen er, til "Åbn i chat" og skærmlæsere.
const TASK_LABELS = {
  payment_reminder: "betalingspåmindelsen",
  quote_send: "tilbudsmailen",
  reply_draft: "svaret på henvendelsen",
  reply_to_question: "svaret til kunden",
  followup: "opfølgningen",
};

// Agentindstillingerne (AGENT_TASKS og AGENT_SCHEDULES i src/db/agent-settings.ts).
const AGENT_TASK_OPTIONS = [
  ["leads", "Nye henvendelser", "Laver tilbud, eller beder kunden om de oplysninger, der mangler"],
  ["replies", "Kundesvar", "Skriver svar, når en kunde spørger til eller vil forhandle om et tilbud"],
  ["followups", "Opfølgning", "Følger op på tilbud, kunden ikke har svaret på"],
  ["reminders", "Betalingspåmindelser", "Skriver rykkere for forfaldne fakturaer fra regnskabssystemet"],
];
const AGENT_SCHEDULE_OPTIONS = [
  ["three_daily", "Tre gange dagligt", "Kl. 6, 12 og 18. Opfølgning og påmindelser kl. 6"],
  ["morning", "Hver morgen", "Kl. 6, med opfølgning og påmindelser"],
  ["manual", "Kun manuelt", "Agenten kører kun, når du trykker Kør nu"],
];

// ---------- Badge i sidebaren ----------

const STATS_URL = "/api/agent-actions/stats";
const BADGE_REFRESH_MS = 2 * 60 * 1000;

function setAgentBadge(count) {
  const badge = document.getElementById("agent-badge");
  if (!badge) return;
  badge.hidden = !count;
  badge.textContent = count > 9 ? "9+" : String(count || "");
  badge.closest(".nav-item")?.setAttribute("aria-label", count ? `Agenter, ${count} venter på godkendelse` : "Agenter");
}

async function refreshAgentBadge() {
  try {
    const res = await fetch(STATS_URL);
    if (!res.ok) return;
    const data = await res.json();
    setAgentBadge(data.pending);
  } catch (err) {
    console.warn("Antal ventende agent-handlinger kunne ikke hentes:", err);
  }
}

refreshAgentBadge();
setInterval(() => {
  if (document.visibilityState === "visible") refreshAgentBadge();
}, BADGE_REFRESH_MS);

function initActions(section) {
  const { el, icon, emptyState } = UiHelpers;

  section.classList.add("module-actions");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Agenter</h1>
    </header>
    <div class="module-scroll agents-page">
      <div class="agents-head">
        <h2 class="agents-title">Agenter <span class="agents-count" hidden></span></h2>
        <button type="button" class="agents-settings-link"><i data-lucide="settings" aria-hidden="true"></i>Indstillinger</button>
      </div>
      <div class="agents-stats" aria-live="polite"></div>
      <p class="agents-error" role="alert" hidden></p>
      <div class="agents-queue"></div>
    </div>
    <dialog class="agents-settings" aria-labelledby="agents-settings-title">
      <div class="agents-settings-head">
        <h3 id="agents-settings-title">Indstillinger</h3>
        <button type="button" class="icon-button agents-settings-close" aria-label="Luk indstillinger"><i data-lucide="x" aria-hidden="true"></i></button>
      </div>
      <div class="agents-settings-body"></div>
    </dialog>`;
  const countBadge = section.querySelector(".agents-count");
  const statsBox = section.querySelector(".agents-stats");
  const errorBox = section.querySelector(".agents-error");
  const queueBox = section.querySelector(".agents-queue");
  const settingsDialog = section.querySelector(".agents-settings");
  const settingsBody = section.querySelector(".agents-settings-body");

  // open: kategorier, der er foldet ud (første besøg: den første med noget, der venter). openTask: den mail, der er foldet ud.
  const state = { queue: null, stats: null, open: null, openTask: null, loading: false };

  // ---------- Formatering ----------

  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const kr = (amount) => `${money.format(amount)} kr.`;
  const timeFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
  const dayYearFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });
  const longFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeStyle: "short" });

  // "06:02" i dag, "I går" i går, ellers "3. nov." (med år, hvis det ikke er i år).
  function when(iso) {
    const date = new Date(iso);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
    if (days <= 0) return timeFormat.format(date).replace(".", ":");
    if (days === 1) return "I går";
    return (date.getFullYear() === new Date().getFullYear() ? dayFormat : dayYearFormat).format(date);
  }

  function timeEl(iso) {
    const time = el("time", "task-time", when(iso));
    time.dateTime = iso;
    time.title = longFormat.format(new Date(iso));
    return time;
  }

  // Beløb på rækken: tilbuddets beløb ekskl. moms eller fakturaens beløb.
  function amountOf(action) {
    if (typeof action.mail.totalExclVat === "number") return action.mail.totalExclVat;
    if (typeof action.mail.invoice?.amount === "number") return action.mail.invoice.amount;
    return null;
  }

  const categoryOf = (action) => (action.type === "reply_draft" || action.type === "reply_to_question" ? "replies" : action.type);

  // ---------- API ----------

  async function request(url, options = {}) {
    const res = await fetch(url, options.body ? { ...options, headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) } : options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  // ---------- Tal ----------

  function renderStats() {
    if (!state.stats) {
      statsBox.setAttribute("aria-busy", "true");
      statsBox.replaceChildren(
        ...Array.from({ length: 4 }, () => {
          const card = el("div", "agents-stat skeleton-card");
          card.setAttribute("aria-hidden", "true");
          card.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"));
          return card;
        }),
      );
      return;
    }
    statsBox.removeAttribute("aria-busy");
    const stat = (label, value, tone) => {
      const card = el("div", `agents-stat${tone ? ` ${tone}` : ""}`);
      card.append(el("span", "agents-stat-label", label), el("strong", "agents-stat-value", String(value)));
      return card;
    };
    const { pending, approvedToday, rejectedToday, sentThisWeek } = state.stats;
    statsBox.replaceChildren(
      stat("Venter på dig", pending, pending ? "warning" : ""),
      stat("Godkendt i dag", approvedToday, approvedToday ? "success" : ""),
      stat("Afvist i dag", rejectedToday),
      stat("Sendt denne uge", sentThisWeek),
    );
    countBadge.hidden = !pending;
    countBadge.textContent = String(pending);
    countBadge.setAttribute("aria-label", `${pending} venter`);
    setAgentBadge(pending);
  }

  // Godkend og afvis opdaterer tallene med det samme; delta er fx { pending: -1, approvedToday: 1, sentThisWeek: 1 }.
  function adjustStats(delta) {
    if (!state.stats) return;
    for (const [key, value] of Object.entries(delta)) state.stats[key] = Math.max(0, state.stats[key] + value);
    renderStats();
  }

  // ---------- Køen ----------

  function categoryCard(key, def, { count, body }) {
    const open = state.open.has(key);
    const card = el("section", `agents-category tone-${def.tone}`);
    card.dataset.category = key;
    card.classList.toggle("open", open);
    const head = el("button", "agents-category-head");
    head.type = "button";
    head.setAttribute("aria-expanded", String(open));
    head.setAttribute("aria-controls", `agents-category-${key}`);
    const tile = el("span", "agents-category-icon");
    tile.append(icon(def.icon));
    const text = el("span", "agents-category-text");
    text.append(el("span", "agents-category-name", def.name), el("span", "agents-category-desc", def.desc));
    head.append(tile, text);
    if (count !== null) {
      const badge = el("span", count ? "agents-category-count" : "agents-category-count zero", String(count));
      badge.setAttribute("aria-label", `${count} venter`);
      head.append(badge);
    }
    head.append(icon("chevron-down", "agents-chevron"));
    const panel = el("div", "agents-category-panel");
    panel.id = `agents-category-${key}`;
    const inner = el("div", "agents-category-inner");
    inner.append(body);
    panel.append(inner);
    head.addEventListener("click", () => {
      const nowOpen = !card.classList.contains("open");
      card.classList.toggle("open", nowOpen);
      head.setAttribute("aria-expanded", String(nowOpen));
      if (nowOpen) state.open.add(key);
      else state.open.delete(key);
    });
    card.append(head, panel);
    return card;
  }

  function emptyLine(text) {
    return el("p", "agents-empty", text);
  }

  function renderQueue() {
    if (!state.queue) {
      queueBox.setAttribute("aria-busy", "true");
      queueBox.replaceChildren(
        ...Object.values(AGENT_CATEGORIES).map(() => {
          const card = el("div", "agents-category skeleton-card skeleton-row");
          card.setAttribute("aria-hidden", "true");
          const lines = el("div");
          lines.append(el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line short"));
          card.append(el("span", "skeleton skeleton-circle"), lines);
          return card;
        }),
      );
      return;
    }
    queueBox.removeAttribute("aria-busy");
    const byKey = Object.fromEntries(state.queue.categories.map((c) => [c.key, c]));
    // Første besøg: den første kategori med noget, der venter, er foldet ud.
    if (!state.open) {
      const first = state.queue.categories.find((c) => c.count > 0);
      state.open = new Set(first ? [first.key] : []);
    }
    const cards = Object.entries(AGENT_CATEGORIES).map(([key, def]) => {
      const category = byKey[key] ?? { count: 0, actions: [] };
      const list = el("ul", "agents-tasks");
      list.append(...category.actions.map(taskRow));
      return categoryCard(key, def, { count: category.count, body: category.actions.length ? list : emptyLine(def.empty) });
    });
    cards.push(categoryCard("status", STATUS_CATEGORY, { count: null, body: statusFeed(state.queue.statusUpdates) }));
    queueBox.replaceChildren(...cards);
    renderIcons();
  }

  // Antallet på kategorien efter godkend, afvis eller fortryd.
  function updateCategoryCount(key) {
    const category = state.queue.categories.find((c) => c.key === key);
    const card = queueBox.querySelector(`.agents-category[data-category="${key}"]`);
    if (!category || !card) return;
    category.count = category.actions.length;
    const badge = card.querySelector(".agents-category-count");
    badge.textContent = String(category.count);
    badge.classList.toggle("zero", !category.count);
    badge.setAttribute("aria-label", `${category.count} venter`);
    const list = card.querySelector(".agents-tasks");
    if (!category.count && list) list.replaceWith(emptyLine(AGENT_CATEGORIES[key].empty));
  }

  // ---------- En mail i køen ----------

  function taskRow(action) {
    const item = el("li", "agents-task");
    item.dataset.id = action.id;
    const row = el("div", "agents-task-row");

    const open = el("button", "agents-task-open");
    open.type = "button";
    open.setAttribute("aria-expanded", "false");
    const main = el("span", "agents-task-main");
    const who = el("span", "agents-task-customer");
    const source = el("span", "agents-task-source");
    source.title = action.source === "outlook" ? "Fra en mail i Outlook" : action.source === "construction" ? "Fra jeres sager og tilbud" : "Fra regnskabssystemet";
    source.append(connectorIcon(action.source || "construction", 13));
    who.append(el("span", "agents-task-name", action.customer), source);
    main.append(who, el("span", "agents-task-subject", action.mail.subject || "(intet emne)"));
    const meta = el("span", "agents-task-meta");
    const amount = amountOf(action);
    // Claudes prisskøn skal rettes, før tilbuddet sendes; det står ved beløbet, til brugeren har sat sin egen pris.
    if (action.mail.priceSource === "ai_estimate") meta.append(el("span", "agents-task-estimate", "AI-estimat"));
    if (amount !== null) meta.append(el("span", "agents-task-amount", kr(amount)));
    meta.append(timeEl(action.createdAt));
    open.append(main, meta);

    const quick = el("span", "agents-task-quick");
    const approve = el("button", "agents-quick approve");
    approve.type = "button";
    approve.title = "Godkend og send";
    approve.setAttribute("aria-label", `Godkend og send ${TASK_LABELS[action.type] ?? "mailen"} til ${action.customer}`);
    approve.append(icon("check"));
    const reject = el("button", "agents-quick reject");
    reject.type = "button";
    reject.title = "Afvis";
    reject.setAttribute("aria-label", `Afvis ${TASK_LABELS[action.type] ?? "mailen"} til ${action.customer}`);
    reject.append(icon("x"));
    quick.append(approve, reject);
    row.append(open, quick);

    const detail = taskDetail(action, item);
    item.append(row, detail.panel);

    open.addEventListener("click", () => toggleTask(item, open, detail));
    approve.addEventListener("click", () => decide(item, action, "approve"));
    reject.addEventListener("click", () => {
      if (!item.classList.contains("open")) toggleTask(item, open, detail);
      detail.showReject();
    });
    return item;
  }

  function toggleTask(item, button, detail) {
    const nowOpen = !item.classList.contains("open");
    // Kun én mail er foldet ud ad gangen, så køen forbliver til at overskue.
    if (nowOpen && state.openTask && state.openTask !== item) state.openTask.querySelector(".agents-task-open")?.click();
    item.classList.toggle("open", nowOpen);
    button.setAttribute("aria-expanded", String(nowOpen));
    detail.panel.hidden = !nowOpen;
    state.openTask = nowOpen ? item : null;
  }

  // Detaljen under rækken: mailen, som den sendes, og handlingerne.
  function taskDetail(action, item) {
    const panel = el("div", "agents-task-detail");
    panel.hidden = true;

    let context = contextLine(action);
    if (context) panel.append(context);

    const preview = el("div", "agents-mail");
    const fields = el("dl", "agents-mail-fields");
    fields.append(el("dt", "", "Til"), el("dd", "", action.mail.to), el("dt", "", "Emne"), el("dd", "", action.mail.subject));
    const body = el("p", "agents-mail-body", action.mail.body);
    const editor = el("textarea", "agents-mail-editor");
    editor.hidden = true;
    editor.maxLength = 5000;
    editor.setAttribute("aria-label", "Mailens tekst");
    // Et tilbuds pris rettes sammen med teksten; tilbuddets linjer og "Tilbudssum" i mailen følger med.
    const canPrice = action.type === "quote_send" && Boolean(action.quote);
    const priceField = el("label", "agents-price");
    priceField.hidden = true;
    const priceInput = el("input");
    priceInput.type = "number";
    priceInput.min = "1";
    priceInput.step = "1";
    priceInput.inputMode = "numeric";
    priceField.append(el("span", "agents-price-label", "Pris ekskl. moms"), priceInput, el("span", "agents-price-unit", "kr."));
    preview.append(fields, priceField, body, editor);
    if (action.type === "quote_send" && action.quote) {
      const pdf = el("a", "agents-mail-attachment");
      pdf.href = `/api/quotes/${encodeURIComponent(action.quote.id)}/pdf`;
      pdf.target = "_blank";
      pdf.rel = "noopener";
      pdf.append(icon("paperclip"), action.mail.attachment || "Tilbud.pdf");
      preview.append(pdf);
    }
    panel.append(preview);

    const status = el("p", "agents-task-status");
    const showStatus = (text, error = false) => {
      status.hidden = !text;
      status.textContent = text || "";
      status.classList.toggle("error", error);
    };
    if (action.error) showStatus(`Seneste forsøg fejlede: ${action.error}`, true);
    else status.hidden = true;
    panel.append(status);

    const bar = el("div", "agents-task-actions");
    const button = (label, className, iconName) => {
      const b = el("button", className);
      b.type = "button";
      if (iconName) b.append(icon(iconName));
      b.append(label);
      return b;
    };
    const approve = button("Godkend og send", "button small", "send");
    const edit = button("Rediger", "button secondary small", "pencil");
    const chat = button("Åbn i chat", "button ghost small", "message-square");
    const reject = button("Afvis", "button danger-ghost small", "x");
    const save = button("Gem ændringer", "button small", "check");
    const cancel = button("Annullér", "button secondary small");
    save.hidden = cancel.hidden = true;
    bar.append(approve, edit, save, cancel, chat, el("span", "agents-spacer"), reject);
    panel.append(bar);

    const rejectForm = el("form", "agents-reject");
    rejectForm.hidden = true;
    const reason = el("input");
    reason.type = "text";
    reason.maxLength = 500;
    reason.placeholder = "Hvorfor afviser du? (valgfrit)";
    reason.setAttribute("aria-label", "Årsag til afvisning");
    const confirmReject = el("button", "button danger small", "Afvis mailen");
    confirmReject.type = "submit";
    const keep = el("button", "button secondary small", "Fortryd");
    keep.type = "button";
    rejectForm.append(reason, confirmReject, keep);
    panel.append(rejectForm);

    const setEditing = (on) => {
      body.hidden = on;
      editor.hidden = !on;
      approve.hidden = edit.hidden = on;
      save.hidden = cancel.hidden = !on;
      priceField.hidden = !on || !canPrice;
      if (on) {
        if (canPrice) priceInput.value = String(Math.round(action.mail.totalExclVat ?? action.quote.totalExclVat));
        editor.value = action.mail.body;
        editor.style.height = `${Math.max(body.offsetHeight, 160)}px`;
        editor.focus();
      }
    };
    edit.addEventListener("click", () => setEditing(true));
    cancel.addEventListener("click", () => setEditing(false));
    save.addEventListener("click", async () => {
      const text = editor.value.trim();
      if (!text) return showStatus("Mailen skal have en tekst.", true);
      const price = canPrice ? Number(priceInput.value) : undefined;
      if (canPrice && !(price > 0)) return showStatus("Skriv en pris over 0 kr.", true);
      save.disabled = cancel.disabled = true;
      showStatus("Gemmer…");
      try {
        const data = await request(`/api/agent-actions/${encodeURIComponent(action.id)}/draft`, { method: "PUT", body: { body: text, ...(canPrice ? { totalExclVat: price } : {}) } });
        action.mail = data.action.mail;
        action.quote = data.action.quote;
        body.textContent = action.mail.body;
        // Rækken og konteksten viser den nye pris, og AI-markeringen forsvinder, når brugeren har sat prisen.
        const amount = amountOf(action);
        const amountEl = item.querySelector(".agents-task-amount");
        if (amountEl && amount !== null) amountEl.textContent = kr(amount);
        if (action.mail.priceSource !== "ai_estimate") item.querySelector(".agents-task-estimate")?.remove();
        const fresh = contextLine(action);
        if (context && fresh) context.replaceWith(fresh);
        context = fresh ?? context;
        setEditing(false);
        showStatus(canPrice ? "Ændringerne er gemt. Tilbuddet og PDF'en har den nye pris." : "Ændringerne er gemt. Mailen sendes med din tekst, når du godkender.");
      } catch (err) {
        showStatus(err.message, true);
      } finally {
        save.disabled = cancel.disabled = false;
      }
    });

    chat.addEventListener("click", () => {
      const what = TASK_LABELS[action.type] ?? "mailen";
      ChatApp.draftInChat(`Hjælp mig med ${what} til ${action.customer} (${action.mail.to}). Emne: "${action.mail.subject}". Agentens udkast:\n\n${action.mail.body}\n\n`);
    });

    const showReject = () => {
      rejectForm.hidden = false;
      reason.focus();
    };
    reject.addEventListener("click", showReject);
    keep.addEventListener("click", () => (rejectForm.hidden = true));
    rejectForm.addEventListener("submit", (event) => {
      event.preventDefault();
      decide(item, action, "reject", { reason: reason.value.trim() || undefined });
    });
    approve.addEventListener("click", () => decide(item, action, "approve"));

    return { panel, showReject, showStatus };
  }

  // Kort kontekst over mailen: fakturaen, henvendelsen eller tilbuddet, den handler om.
  function contextLine(action) {
    const line = el("p", "agents-task-context");
    const inv = action.mail.invoice;
    if (inv) {
      line.append(`Faktura ${inv.number ? `nr. ${inv.number}` : "uden nummer"}`);
      if (typeof inv.amount === "number") line.append(` · ${kr(inv.amount)} inkl. moms`);
      line.append(` · ${inv.daysOverdue} ${inv.daysOverdue === 1 ? "dag" : "dage"} over forfald`);
      return line;
    }
    if (action.lead && (action.type === "reply_draft" || action.type === "reply_to_question")) {
      line.append(`${action.lead.classification === "quote_response" ? "Kundens svar" : "Henvendelse"}: ${action.lead.subject || "(intet emne)"}`);
      if (action.mail.missing?.length) line.append(` · Mangler: ${action.mail.missing.join(", ")}`);
      return line;
    }
    if (action.quote) {
      line.append(`Tilbud på ${kr(action.quote.totalExclVat)} ekskl. moms`);
      if (action.mail.priceSource === "ai_estimate") line.append(" · ", el("strong", "agents-estimate-note", "Prisen er et AI-estimat. Ret den under Rediger, før du godkender"));
      if (action.mail.priceSource === "calculated") line.append(" · Pris ud fra jeres prisregler og tidligere sager");
      if (action.mail.followupNumber) line.append(` · ${action.mail.followupNumber === 2 ? "Sidste opfølgning" : "Første opfølgning"}`);
      if (action.project) {
        line.append(" · ");
        const link = el("a", "", action.project.title);
        link.href = `#projects/${encodeURIComponent(action.project.id)}`;
        line.append(link);
      }
      return line;
    }
    return null;
  }

  // Godkend eller afvis med det samme i køen: rækken glider ud, og tallene opdateres; fejler kaldet, kommer den tilbage med fejlen.
  async function decide(item, action, verb, body) {
    if (item.dataset.busy) return;
    item.dataset.busy = "true";
    const key = categoryOf(action);
    const category = state.queue.categories.find((c) => c.key === key);
    const index = category.actions.indexOf(action);
    const list = item.parentElement;
    const next = item.nextElementSibling;
    const delta = verb === "approve" ? { pending: -1, approvedToday: 1, sentThisWeek: 1 } : { pending: -1, rejectedToday: 1 };
    const undo = Object.fromEntries(Object.entries(delta).map(([k, v]) => [k, -v]));

    if (state.openTask === item) state.openTask = null;
    // Højden sættes fast, før den animeres til 0 (læsningen af offsetHeight tvinger layoutet igennem).
    item.style.height = `${item.offsetHeight}px`;
    void item.offsetHeight;
    item.classList.add("leaving");
    category.actions.splice(index, 1);
    adjustStats(delta);
    const removed = new Promise((resolve) => setTimeout(resolve, 220));

    try {
      await request(`/api/agent-actions/${encodeURIComponent(action.id)}/${verb}`, { method: "POST", body: body ?? {} });
      await removed;
      item.remove();
      updateCategoryCount(key);
    } catch (err) {
      await removed;
      category.actions.splice(index, 0, action);
      adjustStats(undo);
      delete item.dataset.busy;
      item.classList.remove("leaving");
      item.style.height = "";
      if (!item.isConnected) list.insertBefore(item, next);
      // Fejlen vises i detaljen, så brugeren kan se, hvad der gik galt, og prøve igen.
      if (!item.classList.contains("open")) item.querySelector(".agents-task-open").click();
      const status = item.querySelector(".agents-task-status");
      status.hidden = false;
      status.classList.add("error");
      status.textContent = err.message || "Handlingen kunne ikke udføres.";
      updateCategoryCount(key);
    }
  }

  // ---------- Statusopdateringer ----------

  function statusFeed(updates) {
    if (!updates.length) return emptyLine(STATUS_CATEGORY.empty);
    const list = el("ul", "agents-feed");
    for (const update of updates) {
      const accepted = update.quote?.status === "accepteret" || /accepteret/i.test(update.mail.subject);
      const row = el("li", "agents-feed-row");
      const dot = el("span", accepted ? "agents-feed-dot ok" : "agents-feed-dot lost");
      dot.setAttribute("aria-hidden", "true");
      const text = el("div", "agents-feed-text");
      text.append(el("p", "agents-feed-title", update.mail.subject), el("p", "agents-feed-body", update.mail.body));
      if (update.project) {
        const link = el("a", "agents-feed-link", update.project.title);
        link.href = `#projects/${encodeURIComponent(update.project.id)}`;
        text.append(link);
      }
      row.append(dot, text, timeEl(update.createdAt));
      list.append(row);
    }
    return list;
  }

  // ---------- Indstillinger ----------

  const settingsState = { settings: null, canEdit: false, agent: null, error: null, running: false, runResult: null };

  async function openSettings() {
    settingsDialog.showModal();
    settingsState.error = null;
    renderSettings();
    try {
      const [settings, agents] = await Promise.all([request("/api/agents/settings"), request("/api/agents")]);
      settingsState.settings = settings.settings;
      settingsState.canEdit = settings.canEdit;
      settingsState.agent = agents.agents.find((a) => a.key === "sales") ?? null;
    } catch (err) {
      settingsState.error = err.message;
    }
    renderSettings();
  }

  function settingsGroup(title, ...children) {
    const group = el("section", "agents-settings-group");
    group.append(el("h4", "", title), ...children);
    return group;
  }

  function agentStatus() {
    const agent = settingsState.agent;
    const box = el("div", "agents-settings-status");
    const badge = el("span", agent?.active ? "agent-status on" : "agent-status");
    badge.append(el("span", "agent-status-dot"), agent?.active ? "Aktiv" : "Inaktiv");
    const head = el("div", "agents-settings-status-head");
    head.append(el("strong", "", "Salgsagent"), badge);
    box.append(head);
    if (agent?.reason) box.append(el("p", "agent-reason", agent.reason));
    const result = settingsState.runResult;
    const last = el("p", "agents-settings-last");
    if (result) {
      last.classList.toggle("error", Boolean(result.error));
      last.textContent = result.error || result.summary;
    } else if (agent?.lastRun) {
      last.classList.toggle("error", !agent.lastRun.ok);
      last.textContent = `Seneste kørsel ${when(agent.lastRun.at).toLowerCase()}: ${agent.lastRun.summary}`;
    } else last.textContent = "Ikke kørt endnu";
    box.append(last);

    const run = el("button", "button secondary small");
    run.type = "button";
    run.disabled = settingsState.running || !agent?.active;
    run.append(icon(settingsState.running ? "loader-2" : "play", settingsState.running ? "spin" : ""), settingsState.running ? "Kører…" : "Kør nu");
    run.title = "Kører hele pipelinen nu, inkl. opfølgning og påmindelser";
    run.addEventListener("click", runNow);
    box.append(run);
    if (agent && !agent.active) {
      const connect = el("a", "button secondary small");
      connect.href = "/settings#connections";
      connect.append(icon("plug"), "Forbind Outlook");
      box.append(connect);
    }
    return box;
  }

  async function runNow() {
    settingsState.running = true;
    settingsState.runResult = null;
    renderAgentStatus();
    try {
      const data = await request("/api/agents/sales/run", { method: "POST" });
      settingsState.runResult = { summary: data.summary };
    } catch (err) {
      settingsState.runResult = { error: err.message || "Kørslen fejlede." };
    }
    settingsState.running = false;
    renderAgentStatus();
    load();
  }

  // Kun agentens status tegnes om under "Kør nu", så ugemte ændringer i formularen bliver stående.
  let statusSlot = null;
  function renderAgentStatus() {
    if (!statusSlot) return;
    statusSlot.replaceChildren(agentStatus());
    renderIcons();
  }

  function renderSettings() {
    if (settingsState.error) {
      settingsBody.replaceChildren(emptyState({ compact: true, icon: "triangle-alert", title: "Indstillingerne kunne ikke hentes", text: settingsState.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: openSettings } }));
      return renderIcons();
    }
    if (!settingsState.settings) {
      settingsBody.setAttribute("aria-busy", "true");
      settingsBody.replaceChildren(...UiHelpers.skeletons(3));
      return;
    }
    settingsBody.removeAttribute("aria-busy");
    const { settings, canEdit } = settingsState;
    const form = el("form", "agents-settings-form");

    const tasks = el("div", "agents-toggles");
    for (const [key, label, desc] of AGENT_TASK_OPTIONS) {
      const row = el("label", "agents-toggle");
      const input = el("input");
      input.type = "checkbox";
      input.name = `task-${key}`;
      input.checked = settings.tasks[key];
      input.disabled = !canEdit;
      input.setAttribute("role", "switch");
      const text = el("span", "agents-toggle-text");
      text.append(el("strong", "", label), el("small", "", desc));
      row.append(text, input);
      tasks.append(row);
    }

    const schedule = el("div", "agents-choices");
    for (const [value, label, desc] of AGENT_SCHEDULE_OPTIONS) {
      const row = el("label", "agents-choice");
      const input = el("input");
      input.type = "radio";
      input.name = "schedule";
      input.value = value;
      input.checked = settings.schedule === value;
      input.disabled = !canEdit;
      const text = el("span", "agents-toggle-text");
      text.append(el("strong", "", label), el("small", "", desc));
      row.append(input, text);
      schedule.append(row);
    }

    const signature = el("textarea", "agents-signature");
    signature.name = "signature";
    signature.maxLength = 500;
    signature.rows = 4;
    signature.value = settings.signature ?? "";
    signature.placeholder = "Med venlig hilsen\nJeres navn\nFirma · telefon";
    signature.disabled = !canEdit;
    signature.setAttribute("aria-label", "Signatur");
    const signatureHelp = el("p", "agents-settings-help", "Erstatter \"Med venlig hilsen\" og firmanavnet nederst i agentens mails. Tom: firmanavnet bruges.");

    const status = el("p", "agents-settings-saved", "");
    status.setAttribute("role", "status");
    const save = el("button", "button small", "Gem indstillinger");
    save.type = "submit";
    save.disabled = !canEdit;
    const footer = el("div", "agents-settings-footer");
    footer.append(canEdit ? status : el("p", "agents-settings-help", "Kun administratorer kan ændre agentens indstillinger."), save);

    statusSlot = el("div");
    statusSlot.append(agentStatus());
    form.append(
      settingsGroup("Agenten", statusSlot),
      settingsGroup("Det må agenten forberede", tasks),
      settingsGroup("Hvornår agenten kører", schedule),
      settingsGroup("Signatur", signature, signatureHelp),
      footer,
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      status.classList.remove("error");
      status.textContent = "Gemmer…";
      const values = new FormData(form);
      try {
        const data = await request("/api/agents/settings", {
          method: "PUT",
          body: {
            tasks: Object.fromEntries(AGENT_TASK_OPTIONS.map(([key]) => [key, values.get(`task-${key}`) === "on"])),
            schedule: values.get("schedule"),
            signature: String(values.get("signature") || "").trim() || null,
          },
        });
        settingsState.settings = data.settings;
        status.textContent = "Gemt";
      } catch (err) {
        status.classList.add("error");
        status.textContent = err.message;
      } finally {
        save.disabled = false;
      }
    });
    settingsBody.replaceChildren(form);
    renderIcons();
  }

  section.querySelector(".agents-settings-link").addEventListener("click", openSettings);
  section.querySelector(".agents-settings-close").addEventListener("click", () => settingsDialog.close());
  // Klik på baggrunden lukker panelet.
  settingsDialog.addEventListener("click", (event) => {
    if (event.target === settingsDialog) settingsDialog.close();
  });

  // ---------- Data ----------

  async function load() {
    if (state.loading) return;
    state.loading = true;
    errorBox.hidden = true;
    try {
      const [queue, stats] = await Promise.all([request("/api/agent-actions/pending"), request(STATS_URL)]);
      state.queue = queue;
      state.stats = stats;
      state.openTask = null;
    } catch (err) {
      console.warn("Agenternes kø kunne ikke hentes:", err);
      errorBox.textContent = `Køen kunne ikke hentes: ${err.message}`;
      errorBox.hidden = false;
      state.queue ??= { total: 0, categories: [], statusUpdates: [] };
      state.stats ??= { pending: 0, approvedToday: 0, rejectedToday: 0, sentThisWeek: 0 };
    } finally {
      state.loading = false;
    }
    renderStats();
    renderQueue();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "actions") return;
    document.title = `Agenter · ${APP_NAME}`;
    load();
  });

  renderStats();
  renderQueue();
  renderIcons();
}
