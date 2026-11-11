// Godkendelser-modulet (#approvals): platformens side for salgsagenten. Alt, agenten har forberedt og som venter på brugeren, i én
// liste, nyeste først (GET /api/agent-actions/approvals). Faner filtrerer listen i browseren: Alle, Mail (nye henvendelser,
// opklarende mails og kundesvar), Tilbud (tilbud og opfølgninger) og Fakturering (betalingspåmindelser), med antal, der følger
// med, når noget godkendes eller afvises. Hvert kort kan foldes ud til mailen og kundens oprindelige mail; "Ret" åbner en
// modal ("Ret før afsendelse") med emne, tekst og tilbudslinjer (PUT …/:id/draft). Godkend sender mailen
// (POST …/:id/approve), afvis dropper den med en årsag (POST …/:id/reject).
// Agentens indstillinger (GET/PUT /api/agents/settings), status og "Kør nu" (/api/agents, /api/agents/sales/run) ligger i
// panelet bag "Indstillinger". Antallet af ventende står som badge på Godkendelser i sidebaren (GET /api/agent-actions/stats).
// Mailtekst, navne og emner er upålidelig brugerdata og sættes kun som tekst.
// navigation.js kalder initApprovals(section) første gang modulet vises; data hentes igen ved hvert besøg.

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

// ---------- En handlings detalje ----------
// En ventende handlings detalje: konteksten, tilbudslinjerne, mailen som den sendes, rettelse af tekst og pris (PUT …/:id/draft,
// hvor serveren skalerer tilbudslinjerne proportionalt til den nye pris), afvisning med årsag og handlingsknapperne. Selve
// godkendelsen og afvisningen klarer kortet i onDecide, så det kan animere sit kort ud og opdatere sine tal.

const AgentActionUi = (() => {
  const { el, icon } = UiHelpers;
  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const kr = (amount) => `${money.format(amount)} kr.`;

  // Beløb på rækken: tilbuddets beløb ekskl. moms eller fakturaens beløb.
  function amountOf(action) {
    if (typeof action.mail.totalExclVat === "number") return action.mail.totalExclVat;
    if (typeof action.mail.invoice?.amount === "number") return action.mail.invoice.amount;
    return null;
  }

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

  // Tilbuddets linjer med beløb og total ekskl. moms; null uden tilbud eller linjer.
  function quoteLines(action) {
    const items = action.quote?.items ?? [];
    if (!items.length) return null;
    const table = el("dl", "agents-lines");
    for (const item of items) table.append(el("dt", "", item.description), el("dd", "", kr(item.amount ?? 0)));
    table.append(el("dt", "agents-lines-total", "I alt ekskl. moms"), el("dd", "agents-lines-total", kr(action.quote.totalExclVat)));
    return table;
  }

  // options: approveLabel, approveIcon, editLabel, showLines (tilbudslinjerne over mailen), onEdit (egen redigering i stedet
  // for på stedet), onDecide(verb, body) og onSaved(action) efter en gemt rettelse.
  function detail(action, options) {
    const { approveLabel = "Godkend og send", approveIcon = "send", editLabel = "Rediger", showLines = false, onEdit, onDecide, onSaved } = options;
    const panel = el("div", "agents-task-detail");
    panel.hidden = true;

    let context = contextLine(action);
    if (context) panel.append(context);
    let lines = showLines ? quoteLines(action) : null;
    if (lines) panel.append(lines);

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
    const approve = button(approveLabel, "button small", approveIcon);
    const edit = button(editLabel, "button secondary small", "pencil");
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
    // onEdit: modulet har sin egen redigering (Godkendelser åbner den i fuld bredde); ellers rettes der på stedet.
    edit.addEventListener("click", () => (onEdit ? onEdit() : setEditing(true)));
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
        // Konteksten og linjerne viser den nye pris; modulet opdaterer sin egen række i onSaved.
        const fresh = contextLine(action);
        if (context && fresh) context.replaceWith(fresh);
        context = fresh ?? context;
        const freshLines = showLines ? quoteLines(action) : null;
        if (lines && freshLines) lines.replaceWith(freshLines);
        lines = freshLines ?? lines;
        setEditing(false);
        onSaved?.(action);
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
      onDecide("reject", { reason: reason.value.trim() || undefined });
    });
    approve.addEventListener("click", () => onDecide("approve"));

    return { panel, showReject, showStatus, startEditing: () => setEditing(true) };
  }

  return Object.freeze({ kr, amountOf, request, contextLine, detail });
})();

// ---------- Badge i sidebaren ----------

const STATS_URL = "/api/agent-actions/stats";
const BADGE_REFRESH_MS = 2 * 60 * 1000;

// Antallet, der venter på godkendelse, på Godkendelser i sidebaren.
function setAgentBadge(count) {
  const badge = document.getElementById("approvals-badge");
  if (!badge) return;
  badge.hidden = !count;
  badge.textContent = count > 9 ? "9+" : String(count || "");
  badge.closest(".nav-item")?.setAttribute("aria-label", count ? `Godkendelser, ${count} venter på godkendelse` : "Godkendelser");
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

// Fanerne (APPROVAL_CATEGORIES i src/connectors/inbox/agent-actions.ts) og deres tomme tilstand.
const APPROVAL_TABS = [
  { key: "all", label: "Alle", empty: "Agenten har ikke noget, der venter på dig lige nu." },
  { key: "mail", label: "Mail", empty: "Ingen svar eller opklarende mails venter på dig." },
  { key: "quote", label: "Tilbud", empty: "Ingen tilbud eller opfølgninger venter på dig." },
  { key: "billing", label: "Fakturering", empty: "Ingen betalingspåmindelser venter på dig." },
];

// Pr. type: mærket på kortet, overskriften, når der ingen sag er, og den primære knap. Alle typer har "Ret" og "Afvis".
const APPROVAL_TYPES = {
  quote_send: { tag: "Tilbud", fallback: "Nyt tilbud", approve: "Godkend og send", approveIcon: "send" },
  followup: { tag: "Opfølgning", fallback: "Opfølgning på tilbud", approve: "Godkend og send", approveIcon: "send" },
  reply_draft: { tag: "Opklaring", fallback: "Ny henvendelse", approve: "Send svar", approveIcon: "send" },
  reply_to_question: { tag: "Svar", fallback: "Kundesvar", approve: "Send svar", approveIcon: "send" },
  payment_reminder: { tag: "Rykker", fallback: "Betalingspåmindelse", approve: "Godkend", approveIcon: "check" },
};
const APPROVAL_TONES = { mail: "tone-mail", quote: "tone-lead", billing: "tone-active" };

function initApprovals(section) {
  const { el, icon, emptyState, renderSourceIcon } = UiHelpers;
  const { kr, request } = AgentActionUi;

  // Topbaren har kun menuknappen (mobil); sidens egen overskrift står i det hvide bånd øverst.
  section.classList.add("module-approvals");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll approvals-page">
      <section class="approvals-list-view">
        <div class="approvals-band">
          <div class="approvals-head">
            <div class="approvals-head-text">
              <h1 class="approvals-title">Godkendelser</h1>
              <p class="approvals-subtitle">Det her venter på dig. Intet sendes, før du har godkendt det.</p>
            </div>
            <button type="button" class="approvals-settings-button agents-settings-link"><i data-lucide="settings" aria-hidden="true"></i>Indstillinger</button>
          </div>
          <div class="approvals-tabbar"><div class="approvals-tabs" role="tablist" aria-label="Kategorier"></div></div>
        </div>
        <div class="approvals-body">
          <p class="approvals-error" role="alert" hidden></p>
          <div class="approvals-panel" role="tabpanel" id="approvals-panel"></div>
        </div>
      </section>
    </div>
    <dialog class="agents-settings" aria-labelledby="agents-settings-title">
      <div class="agents-settings-head">
        <h3 id="agents-settings-title">Indstillinger</h3>
        <button type="button" class="icon-button agents-settings-close" aria-label="Luk indstillinger"><i data-lucide="x" aria-hidden="true"></i></button>
      </div>
      <div class="agents-settings-body"></div>
    </dialog>
    <dialog class="approval-modal" aria-labelledby="approval-modal-title"></dialog>`;
  const modal = section.querySelector(".approval-modal");
  const tabsBox = section.querySelector(".approvals-tabs");
  const errorBox = section.querySelector(".approvals-error");
  const panel = section.querySelector(".approvals-panel");
  const settingsDialog = section.querySelector(".agents-settings");
  const settingsBody = section.querySelector(".agents-settings-body");

  // actions: nyeste først, som serveren sender dem. tab: den valgte fane (#approvals/quote). modal: den åbne rettelse
  // ({ action, dirty, busy, opener }).
  const state = { actions: null, counts: { all: 0, mail: 0, quote: 0, billing: 0 }, tab: "all", openCard: null, loading: false, modal: null };

  // ---------- Formatering ----------

  const longFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeStyle: "short" });
  const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });

  // "lige nu", "12 min siden", "3 timer siden", "i går", "4 dage siden", ellers datoen.
  function relative(iso) {
    const date = new Date(iso);
    const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
    if (minutes < 1) return "lige nu";
    if (minutes < 60) return `${minutes} min siden`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${hours === 1 ? "time" : "timer"} siden`;
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
    if (days <= 1) return "i går";
    if (days < 7) return `${days} dage siden`;
    return dayFormat.format(date);
  }

  function timeEl(iso) {
    const time = el("time", "approval-time", relative(iso));
    time.dateTime = iso;
    time.title = longFormat.format(new Date(iso));
    return time;
  }

  // Tilbuddets beløb ekskl. moms (også på opfølgninger) eller fakturaens beløb.
  function amountOf(action) {
    return AgentActionUi.amountOf(action) ?? (typeof action.quote?.totalExclVat === "number" ? action.quote.totalExclVat : null);
  }

  // Overskriften: sagens navn, ellers henvendelsens emne, ellers typens navn.
  function titleOf(action) {
    return action.project?.title || action.lead?.subject || APPROVAL_TYPES[action.type]?.fallback || action.mail.subject;
  }

  function button(label, className, iconName) {
    const b = el("button", className);
    b.type = "button";
    if (iconName) b.append(icon(iconName));
    b.append(label);
    return b;
  }

  // Agent · kunde · tidspunkt.
  function metaLine(action) {
    const meta = el("span", "approval-meta");
    const agent = el("span", "approval-agent");
    agent.append(renderSourceIcon(action.source), "Salgsagent");
    meta.append(agent, el("span", "approval-dot", "·"), el("span", "approval-customer", action.customer), el("span", "approval-dot", "·"), timeEl(action.createdAt));
    return meta;
  }

  // Kundens oprindelige mail (henvendelsen eller svaret på et tilbud), som et citat, der kan foldes ud. Indholdet er de første
  // 2.000 tegn af mailen (inbox_items.body_preview). null, når handlingen ikke kommer fra en mail.
  const ORIGINAL_PREVIEW_CHARS = 2000;
  function originalMail(action, { open = false } = {}) {
    const lead = action.lead;
    if (!lead?.preview) return null;
    const box = el("details", "approval-original");
    box.open = open;
    const label = lead.classification === "quote_response" ? "kundens svar" : "henvendelse";
    const summary = el("summary", "approval-original-toggle");
    const show = el("span", "approval-original-show", `Vis ${label}`);
    const hide = el("span", "approval-original-hide", `Skjul ${label}`);
    summary.append(icon("chevron-right", "approval-original-chevron"), show, hide);
    const quote = el("blockquote", "approval-original-quote");
    const head = el("p", "approval-original-head");
    head.append(el("strong", "", lead.fromName || lead.fromEmail || action.customer));
    if (lead.fromEmail && lead.fromName) head.append(` <${lead.fromEmail}>`);
    if (lead.receivedAt) head.append(" · ", timeEl(lead.receivedAt));
    quote.append(head);
    if (lead.subject) quote.append(el("p", "approval-original-subject", lead.subject));
    quote.append(el("p", "approval-original-body", lead.preview));
    if (lead.preview.length >= ORIGINAL_PREVIEW_CHARS) quote.append(el("p", "approval-original-note", "Mailen er afkortet. Hele mailen ligger i Outlook."));
    box.append(summary, quote);
    return box;
  }

  // ---------- Faner og adresser ----------

  // #approvals eller #approvals/<fane>; null uden for modulet.
  function parseHash() {
    const [module, tab] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "approvals") return null;
    return { tab: APPROVAL_TABS.some((t) => t.key === tab) ? tab : "all" };
  }

  const tabHash = (key) => (key === "all" ? "approvals" : `approvals/${key}`);

  function setHash(hash) {
    const url = new URL(window.location.href);
    url.hash = hash;
    history.replaceState(null, "", url);
  }

  function selectTab(key) {
    const changed = key !== state.tab;
    state.tab = key;
    setHash(tabHash(key));
    renderTabs();
    renderList();
    // Listen toner ind, så skiftet kan ses (animationen genstartes ved at fjerne og sætte klassen igen).
    if (changed) {
      panel.classList.remove("switching");
      void panel.offsetWidth;
      panel.classList.add("switching");
    }
  }

  // Fanerne bygges én gang og opdateres derefter på stedet, så understregningen og badget kan glide over i den nye fane.
  const tabButtons = new Map(
    APPROVAL_TABS.map(({ key, label }) => {
      const tab = el("button", "approvals-tab");
      tab.type = "button";
      tab.id = `approvals-tab-${key}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", "approvals-panel");
      const badge = el("span", "approvals-tab-count");
      tab.append(label, badge);
      tab.addEventListener("click", () => selectTab(key));
      tabsBox.append(tab);
      return [key, { tab, badge }];
    }),
  );

  function renderTabs() {
    for (const [key, { tab, badge }] of tabButtons) {
      const selected = state.tab === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const count = state.counts[key] ?? 0;
      badge.textContent = String(count);
      badge.setAttribute("aria-label", `${count} venter`);
    }
    panel.setAttribute("aria-labelledby", `approvals-tab-${state.tab}`);
  }

  // Piletasterne flytter mellem fanerne.
  tabsBox.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const index = APPROVAL_TABS.findIndex((t) => t.key === state.tab);
    const next = APPROVAL_TABS[(index + (event.key === "ArrowRight" ? 1 : -1) + APPROVAL_TABS.length) % APPROVAL_TABS.length];
    selectTab(next.key);
    tabsBox.querySelector(`#approvals-tab-${next.key}`)?.focus();
  });

  // Fanen efter adressen (links og browserens frem/tilbage). Data skal være hentet (load kalder route bagefter).
  function route() {
    const target = parseHash();
    if (!target || !state.actions || target.tab === state.tab) return;
    state.tab = target.tab;
    renderTabs();
    renderList();
  }

  // ---------- Listen ----------

  const visible = () => (state.tab === "all" ? state.actions : state.actions.filter((a) => a.category === state.tab));

  function emptyBox() {
    const tab = APPROVAL_TABS.find((t) => t.key === state.tab);
    const box = emptyState({ icon: "check-check", title: "Alt er godkendt!", text: tab.empty });
    box.classList.add("approvals-empty");
    return box;
  }

  function renderList() {
    if (!state.actions) {
      panel.setAttribute("aria-busy", "true");
      const list = el("div", "approvals-list");
      list.append(...UiHelpers.skeletons(3).map((card) => (card.classList.add("approval-card"), card)));
      panel.replaceChildren(list);
      return;
    }
    panel.removeAttribute("aria-busy");
    state.openCard = null;
    const actions = visible();
    if (!actions.length) {
      panel.replaceChildren(emptyBox());
      return renderIcons();
    }
    const list = el("ul", "approvals-list");
    list.append(...actions.map(card));
    panel.replaceChildren(list);
    renderIcons();
  }

  // ---------- Et kort ----------

  // Tilbudssiden (/quotes/:id) for et tilbud: henvendelsens id, ellers tilbuddets, som på Overblik-tavlen.
  function quotePageLink(action) {
    if (action.category !== "quote") return null;
    const target = action.lead?.classification === "lead" ? action.lead.id : action.quote?.id;
    if (!target) return null;
    const link = el("a", "approval-quote-link", "Se tilbud →");
    link.href = `/quotes/${encodeURIComponent(target)}`;
    return link;
  }

  function card(action) {
    const def = APPROVAL_TYPES[action.type] ?? APPROVAL_TYPES.reply_draft;
    const item = el("li", `approval-card ${APPROVAL_TONES[action.category] ?? ""}`);
    item.dataset.id = action.id;

    // Hovedet folder kortet ud og ind.
    const open = el("button", "approval-open");
    open.type = "button";
    open.setAttribute("aria-expanded", "false");
    const top = el("span", "approval-top");
    top.append(el("span", "approval-title", titleOf(action)), el("span", "status-pill approval-tag", def.tag));
    open.append(top, el("span", "approval-desc", action.mail.subject || "(intet emne)"), metaLine(action), icon("chevron-down", "approval-chevron"));

    const summary = el("p", "approval-summary", action.summary);
    const original = originalMail(action);
    const quotePage = quotePageLink(action);

    // Bunden: beløbet og knapperne. Når kortet er foldet ud, har detaljen sine egne knapper.
    const foot = el("div", "approval-foot");
    const amount = amountOf(action);
    const amountBox = el("span", "approval-amount");
    if (amount !== null) amountBox.append(kr(amount), el("small", "", action.mail.invoice ? " inkl. moms" : " ekskl. moms"));
    if (action.mail.priceSource === "ai_estimate") amountBox.append(el("span", "agents-task-estimate approval-estimate", "AI-estimat"));
    const buttons = el("span", "approval-buttons");
    const reject = button("Afvis", "button danger-ghost small", "x");
    const edit = button("Ret", "button secondary small", "pencil");
    const primary = button(def.approve, "button small", def.approveIcon);
    buttons.append(reject, edit, primary);
    foot.append(amountBox, buttons);

    const detail = AgentActionUi.detail(action, {
      approveLabel: def.approve,
      approveIcon: def.approveIcon,
      editLabel: "Ret",
      showLines: action.category === "quote",
      onEdit: () => openEditor(action),
      onDecide: (verb, body) => decide(item, action, verb, body),
    });
    detail.panel.classList.add("approval-detail");

    function expand(nowOpen) {
      if (nowOpen === item.classList.contains("open")) return;
      // Kun ét kort er foldet ud ad gangen.
      if (nowOpen && state.openCard && state.openCard !== item) state.openCard.querySelector(".approval-open")?.click();
      item.classList.toggle("open", nowOpen);
      open.setAttribute("aria-expanded", String(nowOpen));
      detail.panel.hidden = !nowOpen;
      foot.hidden = nowOpen;
      state.openCard = nowOpen ? item : null;
    }

    open.addEventListener("click", () => expand(!item.classList.contains("open")));
    edit.addEventListener("click", () => openEditor(action));
    primary.addEventListener("click", () => decide(item, action, "approve"));
    reject.addEventListener("click", () => {
      expand(true);
      detail.showReject();
    });
    item.append(open, summary);
    if (quotePage) item.append(quotePage);
    if (original) item.append(original);
    item.append(foot, detail.panel);
    item.expand = expand;
    item.showStatus = detail.showStatus;
    return item;
  }

  // ---------- Godkend og afvis ----------

  function adjustCounts(action, delta) {
    state.counts.all = Math.max(0, state.counts.all + delta);
    state.counts[action.category] = Math.max(0, (state.counts[action.category] ?? 0) + delta);
    renderTabs();
    setAgentBadge(state.counts.all);
  }

  // Kortet falder sammen og toner ud; resolves, når animationen er færdig.
  function collapse(item, verb) {
    item.style.height = `${item.offsetHeight}px`;
    void item.offsetHeight; // læsningen tvinger layoutet igennem, så højden kan animeres til 0
    item.classList.add("leaving", verb === "approve" ? "approved" : "rejected");
    return new Promise((resolve) => setTimeout(resolve, 320));
  }

  function showEmptyIfDone() {
    if (visible().length) return;
    panel.replaceChildren(emptyBox());
    renderIcons();
  }

  // Kortet toner ud med det samme, og tallene opdateres; fejler kaldet, kommer det tilbage, foldet ud, med fejlen.
  async function decide(item, action, verb, body) {
    if (item.dataset.busy) return;
    item.dataset.busy = "true";
    const index = state.actions.indexOf(action);
    const list = item.parentElement;
    const next = item.nextElementSibling;

    if (state.openCard === item) state.openCard = null;
    const removed = collapse(item, verb);
    state.actions.splice(index, 1);
    adjustCounts(action, -1);

    try {
      await request(`/api/agent-actions/${encodeURIComponent(action.id)}/${verb}`, { method: "POST", body: body ?? {} });
      await removed;
      item.remove();
      showEmptyIfDone();
    } catch (err) {
      await removed;
      state.actions.splice(index, 0, action);
      adjustCounts(action, 1);
      delete item.dataset.busy;
      item.classList.remove("leaving", "approved", "rejected");
      item.style.height = "";
      if (!item.isConnected) list.insertBefore(item, next);
      item.expand(true);
      item.showStatus(err.message || "Handlingen kunne ikke udføres.", true);
    }
  }

  // Godkendt fra modalen: kortet toner ud i listen.
  async function removeDecided(action, verb) {
    const index = state.actions.indexOf(action);
    if (index >= 0) state.actions.splice(index, 1);
    adjustCounts(action, -1);
    const item = panel.querySelector(`.approval-card[data-id="${CSS.escape(action.id)}"]`);
    if (item) {
      await collapse(item, verb);
      item.remove();
    }
    showEmptyIfDone();
  }

  // ---------- Ret før afsendelse (modal) ----------
  // En <dialog> over listen: emne og tekst og, for tilbud, linjerne (tekst og beløb pr. linje) eller prisen (skaleres
  // forholdsmæssigt på serveren, når linjerne er prissat på timer). Escape, X, Annuller og klik på overlayet lukker; ugemte
  // ændringer kræver en bekræftelse.

  // true, hvis modalen er lukket. force: uden at spørge (efter gem, godkend).
  function closeModal({ force = false } = {}) {
    const current = state.modal;
    if (!current) return true;
    if (!force && current.dirty && !window.confirm("Du har ændringer, der ikke er gemt. Vil du kassere dem?")) return false;
    state.modal = null;
    current.cleanup?.();
    modal.close();
    modal.replaceChildren();
    if (current.opener?.isConnected) current.opener.focus();
    return true;
  }

  // Escape sender "cancel"; modalen lukker selv, så ugemte ændringer kan bekræftes først.
  modal.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!state.modal?.busy) closeModal();
  });
  // Et klik på overlayet rammer selve <dialog> (boksen fylder resten).
  modal.addEventListener("click", (event) => {
    if (event.target === modal && !state.modal?.busy) closeModal();
  });

  function openEditor(action, opener = document.activeElement) {
    const def = APPROVAL_TYPES[action.type] ?? APPROVAL_TYPES.reply_draft;
    const current = { action, dirty: false, busy: false, opener };
    state.modal = current;

    // --- Hoved: titel, luk og hvem det handler om ---
    const head = el("div", "approval-modal-head");
    const title = el("h2", "approval-modal-title", "Ret før afsendelse");
    title.id = "approval-modal-title";
    const close = el("button", "icon-button approval-modal-close");
    close.type = "button";
    close.setAttribute("aria-label", "Luk");
    close.append(icon("x"));
    head.append(title, close);
    const context = el("p", "approval-modal-context");
    const who = el("span", "approval-modal-who");
    who.append(el("strong", "", `${action.customer}:`), ` ${titleOf(action)}`);
    context.append(who, el("span", `status-pill approval-tag ${APPROVAL_TONES[action.category] ?? ""}`, def.tag));

    // --- Indhold (scroller) ---
    const content = el("div", "approval-modal-body");
    const original = originalMail(action);
    if (original) content.append(original);

    const markDirty = () => {
      current.dirty = true;
      save.disabled = current.busy;
    };

    // Tilbudslinjer: tekst og beløb pr. linje (prisen bliver summen), eller kun prisen, hvis linjerne er prissat på timer.
    let readLines = () => null;
    let readPrice = () => null;
    let firstField = null;
    if (action.quote && action.category === "quote") {
      const box = el("section", "approval-modal-section");
      box.append(el("h3", "approval-modal-label", "Tilbudslinjer"));
      const editable = action.type === "quote_send" && action.quote.linesEditable;
      const table = el("div", "approval-lines");
      const totalEl = el("strong", "approval-lines-total-value");
      const rows = action.quote.items.map((item) => {
        const row = el("div", "approval-line");
        if (editable) {
          const text = el("input", "approval-input");
          text.value = item.description;
          text.maxLength = 500;
          text.setAttribute("aria-label", "Linjens tekst");
          const amount = el("input", "approval-input approval-amount-input");
          amount.type = "number";
          amount.min = "0";
          amount.step = "1";
          amount.inputMode = "numeric";
          amount.value = String(Math.round(item.amount ?? 0));
          amount.setAttribute("aria-label", `Beløb for ${item.description}`);
          const unit = el("span", "approval-line-amount");
          unit.append(amount, el("span", "approval-unit", "kr."));
          row.append(text, unit);
          for (const input of [text, amount]) input.addEventListener("input", () => (markDirty(), updateTotal()));
          firstField ??= text;
          return { row, read: () => ({ id: item.id, description: text.value.trim(), amount: Number(amount.value) }) };
        }
        row.append(el("span", "approval-line-text", item.description), el("span", "approval-line-amount", kr(item.amount ?? 0)));
        return { row, read: null };
      });
      const totalRow = el("div", "approval-line approval-lines-total");
      totalRow.append(el("span", "", "I alt ekskl. moms"), totalEl);
      table.append(...rows.map((r) => r.row), totalRow);
      const updateTotal = () => {
        totalEl.textContent = editable ? kr(rows.reduce((sum, r) => sum + (Number(r.read().amount) || 0), 0)) : kr(action.quote.totalExclVat);
      };
      updateTotal();
      box.append(table);
      if (editable) {
        readLines = () => rows.map((r) => r.read());
        if (action.mail.priceSource === "ai_estimate") box.append(el("p", "approval-modal-hint warning", "Priserne er et AI-estimat. Tjek dem, før du sender."));
      } else if (action.type === "quote_send") {
        // Linjer prissat på timer og materialer: kun prisen kan rettes, og linjerne skaleres med.
        const price = el("label", "approval-field approval-price");
        const input = el("input", "approval-input approval-amount-input");
        input.type = "number";
        input.min = "1";
        input.step = "1";
        input.value = String(Math.round(action.mail.totalExclVat ?? action.quote.totalExclVat));
        input.addEventListener("input", markDirty);
        price.append(el("span", "approval-field-label", "Samlet pris ekskl. moms (kr.)"), input);
        box.append(price, el("p", "approval-modal-hint", "Linjerne er prissat på timer og materialer; en ny pris fordeles forholdsmæssigt på dem."));
        readPrice = () => Number(input.value);
        firstField ??= input;
      } else {
        box.append(el("p", "approval-modal-hint", "Opfølgningen sendes på tilbuddet, som det står. Linjerne rettes på sagen."));
      }
      content.append(box);
    }

    // Mailen: modtager, emne og tekst.
    const to = el("p", "approval-modal-to");
    to.append(el("span", "approval-field-label", "Til "), action.mail.to);
    const subjectField = el("label", "approval-field");
    const subject = el("input", "approval-input");
    subject.value = action.mail.subject || "";
    subject.maxLength = 300;
    // En opfølgnings emne sættes ved afsendelsen.
    subject.disabled = action.type === "followup";
    if (subject.disabled) subject.title = "Emnet på en opfølgning sættes automatisk ud fra tilbuddet.";
    subject.addEventListener("input", markDirty);
    subjectField.append(el("span", "approval-field-label", "Emne"), subject);
    const bodyField = el("label", "approval-field");
    const body = el("textarea", "approval-input approval-body");
    body.value = action.mail.body;
    body.maxLength = 5000;
    body.rows = 12;
    body.addEventListener("input", markDirty);
    bodyField.append(el("span", "approval-field-label", action.category === "quote" ? "Mailen" : "Tekst"), body);
    // Når brugeren trækker feltet højere, følger modalens scroll med, så håndtaget ikke forsvinder under bunden.
    let lastHeight = 0;
    const follow = new ResizeObserver(() => {
      const height = body.offsetHeight;
      if (lastHeight && height > lastHeight) {
        const overflow = body.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom + 16;
        if (overflow > 0) content.scrollTop += overflow;
      }
      lastHeight = height;
    });
    follow.observe(body);
    current.cleanup = () => follow.disconnect();
    const hint = el(
      "p",
      "approval-modal-hint",
      action.type === "quote_send" ? "Rettelserne gemmes på tilbuddet og i PDF'en, før det sendes." : "Mailen sendes præcis, som den står her.",
    );
    content.append(to, subjectField, bodyField, hint);

    const status = el("p", "agents-task-status approval-modal-status");
    status.setAttribute("role", "status");
    const showStatus = (text, error = false) => {
      status.hidden = !text;
      status.textContent = text || "";
      status.classList.toggle("error", error);
    };
    if (action.error) showStatus(`Seneste forsøg fejlede: ${action.error}`, true);
    else status.hidden = true;
    content.append(status);

    // --- Bund: Annuller, Gem og den primære handling ---
    const foot = el("div", "approval-modal-foot");
    const cancel = button("Annuller", "button ghost small");
    const save = button("Gem", "button secondary small", "check");
    const approve = button(def.approve, "button small", def.approveIcon);
    save.disabled = true;
    save.title = "Gem rettelserne uden at sende";
    foot.append(cancel, el("span", "agents-spacer"), save, approve);

    const box = el("div", "approval-modal-box");
    box.append(head, context, content, foot);
    modal.replaceChildren(box);
    renderIcons();
    modal.showModal();
    content.scrollTop = 0;
    (firstField ?? body).focus();

    // --- Gem og godkend ---
    const setBusy = (busy) => {
      current.busy = busy;
      for (const b of [approve, cancel, close]) b.disabled = busy;
      save.disabled = busy || !current.dirty;
    };

    async function persist() {
      const text = body.value.trim();
      if (!text) throw new Error("Mailen skal have en tekst.");
      const payload = { body: text };
      if (!subject.disabled) {
        if (!subject.value.trim()) throw new Error("Mailen skal have et emne.");
        payload.subject = subject.value.trim();
      }
      const lines = readLines();
      if (lines) {
        if (lines.some((l) => !l.description)) throw new Error("Alle linjer skal have en tekst.");
        if (lines.some((l) => !(l.amount >= 0))) throw new Error("Beløbene skal være 0 kr. eller mere.");
        if (!lines.some((l) => l.amount > 0)) throw new Error("Tilbuddet skal have en pris over 0 kr.");
        payload.lines = lines;
      }
      const price = readPrice();
      if (price !== null) {
        if (!(price > 0)) throw new Error("Skriv en pris over 0 kr.");
        payload.totalExclVat = price;
      }
      const data = await request(`/api/agent-actions/${encodeURIComponent(action.id)}/draft`, { method: "PUT", body: payload });
      // Kategorien følger ikke med svaret; resten (mail, tilbud, resumé) erstattes, og kortet tegnes om.
      Object.assign(action, data.action, { category: action.category });
      current.dirty = false;
    }

    save.addEventListener("click", async () => {
      setBusy(true);
      showStatus("Gemmer…");
      try {
        await persist();
        closeModal({ force: true });
        replaceCard(action);
      } catch (err) {
        showStatus(err.message, true);
        setBusy(false);
      }
    });

    approve.addEventListener("click", async () => {
      setBusy(true);
      try {
        if (current.dirty) {
          showStatus("Gemmer dine ændringer…");
          await persist();
          replaceCard(action);
        }
        showStatus("Sender…");
        await request(`/api/agent-actions/${encodeURIComponent(action.id)}/approve`, { method: "POST", body: {} });
        closeModal({ force: true });
        await removeDecided(action, "approve");
      } catch (err) {
        showStatus(err.message || "Handlingen kunne ikke udføres.", true);
        setBusy(false);
      }
    });

    cancel.addEventListener("click", () => closeModal());
    close.addEventListener("click", () => closeModal());
  }

  // Kortet tegnes om med de gemte ændringer (beløb, resumé, emne).
  function replaceCard(action) {
    const item = panel.querySelector(`.approval-card[data-id="${CSS.escape(action.id)}"]`);
    if (item) item.replaceWith(card(action));
    renderIcons();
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
      last.textContent = `Seneste kørsel ${relative(agent.lastRun.at)}: ${agent.lastRun.summary}`;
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
      const data = await request("/api/agent-actions/approvals");
      state.actions = data.actions;
      state.counts = data.counts;
      setAgentBadge(data.counts.all);
    } catch (err) {
      console.warn("Godkendelserne kunne ikke hentes:", err);
      errorBox.textContent = `Godkendelserne kunne ikke hentes: ${err.message}`;
      errorBox.hidden = false;
      state.actions ??= [];
    } finally {
      state.loading = false;
    }
    const target = parseHash();
    if (target?.tab) state.tab = target.tab;
    renderTabs();
    renderList();
    route();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil. Listen hentes ikke forfra under en åben
  // rettelse, så kortet bag modalen bliver stående.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "approvals") return;
    if (state.modal) return;
    document.title = `Godkendelser · ${APP_NAME}`;
    load();
  });
  // Links og browserens frem/tilbage: #approvals/<fane>.
  window.addEventListener("hashchange", () => {
    if (platformNav.current() === "approvals") route();
  });

  renderTabs();
  renderList();
  renderIcons();
}
