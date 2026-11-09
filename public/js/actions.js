// Agenter-modulet (GET /api/agents): øverst "Venter på godkendelse" med de mails, salgsagenten har forberedt (svar, tilbud med
// PDF, opfølgninger og betalingspåmindelser), som først sendes, når brugeren trykker "Godkend" (POST /api/agent-actions/:id/approve).
// Derunder salgsagentens pipeline (status, seneste kørsel, tal og "Kør nu", POST /api/agents/sales/run), aktivitetsloggen og
// nederst estimeringsagenten, som bruges i chatten. Antallet af ventende mails står som badge på Agenter i sidebaren.
// Mailtekst og henvendelser er upålidelig brugerdata og sættes kun som tekst.
// navigation.js kalder initActions(section) første gang modulet vises; data hentes igen ved hvert besøg.

// Slags i aktivitetsloggen (ActivityKind i src/connectors/inbox/agents.ts): ikon og filter-chip.
const ACTIVITY_KINDS = {
  scan: { label: "Kørsler", icon: "refresh-cw" },
  quote: { label: "Tilbud", icon: "file-text" },
  reply: { label: "Svar", icon: "reply" },
  followup: { label: "Opfølgning", icon: "bell-ring" },
  reminder: { label: "Betaling", icon: "receipt" },
  status: { label: "Status", icon: "circle-check" },
  estimate: { label: "Estimering", icon: "calculator" },
};
const AGENT_NAMES = { sales: "Salgsagent", estimate: "Estimeringsagent" };
const ESTIMATE_EXAMPLE = "Hvad koster en badeværelsesrenovering på 8 m²?";

// Hvert slags forberedt mail: ikon og overskrift på kortet.
const PENDING_TYPES = {
  quote_send: { icon: "file-text", title: (a, kr) => `Send tilbud${a.quote ? ` på ${kr(a.quote.totalExclVat)} ekskl. moms` : ""}` },
  reply_draft: { icon: "mail-question", title: () => "Svar kunden og bed om flere oplysninger" },
  reply_to_question: { icon: "reply", title: (a) => (a.mail.responseType === "negotiation" ? "Svar på kundens ønske om at forhandle" : "Besvar kundens spørgsmål") },
  followup: { icon: "bell-ring", title: (a) => (a.mail.followupNumber === 2 ? "Send sidste opfølgning på tilbuddet" : "Følg op på tilbuddet") },
  payment_reminder: { icon: "receipt", title: (a, kr) => `Send betalingspåmindelse${a.mail.invoice?.amount ? ` på ${kr(a.mail.invoice.amount)}` : ""}` },
};

// ---------- Badge i sidebaren ----------

const PENDING_URL = "/api/agent-actions?status=pending_approval";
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
    const res = await fetch(PENDING_URL);
    if (!res.ok) return;
    const data = await res.json();
    setAgentBadge(data.actions.length);
  } catch (err) {
    console.warn("Antal ventende agent-handlinger kunne ikke hentes:", err);
  }
}

refreshAgentBadge();
setInterval(() => {
  if (document.visibilityState === "visible") refreshAgentBadge();
}, BADGE_REFRESH_MS);

function initActions(section) {
  const { el, icon, skeletons, emptyState } = UiHelpers;

  section.classList.add("module-actions");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Agenter</h1>
    </header>
    <div class="module-scroll actions-page">
      <div class="actions-head">
        <h2 class="actions-title">Agenter</h2>
        <p class="actions-subtitle">Dine AI-agenter, deres status og hvad de har lavet</p>
      </div>
      <section class="agent-pending" aria-labelledby="agent-pending-title" hidden>
        <div class="agent-pending-head">
          <h3 id="agent-pending-title">Venter på godkendelse</h3>
          <span class="agent-pending-count"></span>
        </div>
        <p class="agent-pending-note">Agenten har forberedt disse mails. Intet sendes til kunden, før du godkender.</p>
        <div class="agent-pending-list" aria-live="polite"></div>
      </section>
      <div class="sales-agent" aria-live="polite"></div>
      <section class="agent-log" aria-labelledby="agent-log-title">
        <div class="agent-log-head">
          <h3 id="agent-log-title">Aktivitet</h3>
          <div class="agent-filters" role="group" aria-label="Vis aktivitet for"></div>
        </div>
        <div class="agent-log-body"></div>
      </section>
      <div class="estimate-agent"></div>
    </div>`;
  const salesBox = section.querySelector(".sales-agent");
  const estimateBox = section.querySelector(".estimate-agent");
  const filters = section.querySelector(".agent-filters");
  const logBody = section.querySelector(".agent-log-body");
  const logSection = section.querySelector(".agent-log");
  const pendingSection = section.querySelector(".agent-pending");
  const pendingList = section.querySelector(".agent-pending-list");
  const pendingCount = section.querySelector(".agent-pending-count");

  const state = { agents: null, activity: null, pending: [], error: null, filter: "all", running: false, runResult: null };

  // ---------- Tid ----------

  const timeFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
  // "i dag kl. 14.32", "i går kl. 09.10", ellers "3. nov kl. 11.00".
  function when(iso) {
    const date = new Date(iso);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
    const day = days === 0 ? "i dag" : days === 1 ? "i går" : dayFormat.format(date).replace(/([a-zæøå])\./, "$1");
    return `${day} kl. ${timeFormat.format(date)}`;
  }

  // ---------- Venter på godkendelse ----------

  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const kr = (amount) => `${money.format(amount)} kr.`;

  async function decide(action, verb, body) {
    const res = await fetch(`/api/agent-actions/${encodeURIComponent(action.id)}/${verb}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (res.status === 401) return void (window.location.href = "/login");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  function recipient(action) {
    const name = action.lead?.fromName;
    return name && action.lead.fromEmail === action.mail.to ? `${name} <${action.mail.to}>` : action.mail.to;
  }

  function pendingCard(action) {
    const isQuote = action.type === "quote_send";
    const type = PENDING_TYPES[action.type] || PENDING_TYPES.reply_draft;
    const card = el("article", "pending-card");
    const head = el("div", "pending-head");
    const tile = el("span", "agent-icon");
    tile.append(icon(type.icon));
    const heading = el("div", "pending-heading");
    heading.append(
      el("h4", "pending-title", type.title(action, kr)),
      el("p", "pending-meta", `Til ${recipient(action)} · forberedt ${when(action.createdAt)}`),
    );
    head.append(tile, heading);
    card.append(head);

    if (action.lead) {
      const origin = el("p", "pending-origin");
      origin.append(el("span", "pending-label", action.lead.classification === "quote_response" ? "Kundens svar" : "Henvendelse"), `${action.lead.fromName || action.lead.fromEmail || "Ukendt"}: ${action.lead.subject || "(intet emne)"}`);
      card.append(origin);
      if (action.type === "reply_to_question" && action.lead.preview) {
        const quoted = el("p", "pending-quoted", action.lead.preview.slice(0, 600));
        card.append(quoted);
      }
    }
    if (action.mail.invoice) {
      const inv = action.mail.invoice;
      const line = el("p", "pending-origin");
      line.append(el("span", "pending-label", "Faktura"), `${inv.number ? `Nr. ${inv.number} · ` : ""}${inv.amount !== null ? `${kr(inv.amount)} inkl. moms · ` : ""}${plural(inv.daysOverdue, "dag", "dage")} over forfald`);
      card.append(line);
    }
    // Opfølgning og svar på kundesvar: tilbuddet, de handler om, kort.
    if (!isQuote && action.quote) {
      const line = el("div", "pending-links");
      line.append(el("span", "", `Tilbud på ${kr(action.quote.totalExclVat)} ekskl. moms`));
      if (action.project) {
        const project = el("a", "agent-log-project");
        project.href = `#projects/${encodeURIComponent(action.project.id)}`;
        project.append(icon("clipboard-list"), action.project.title);
        line.append(project);
      }
      card.append(line);
    }
    if (!isQuote && action.mail.missing?.length) {
      const missing = el("ul", "pending-missing");
      missing.append(...action.mail.missing.map((m) => el("li", "", m)));
      const wrap = el("div");
      wrap.append(el("span", "pending-label", "Mangler"), missing);
      card.append(wrap);
    }
    if (isQuote && action.quote) {
      const table = el("table", "pending-lines");
      const tbody = el("tbody");
      for (const item of action.quote.items) {
        const tr = el("tr");
        tr.append(el("td", "", item.description), el("td", "num", kr(item.amount)));
        tbody.append(tr);
      }
      const total = el("tr", "total");
      total.append(el("td", "", "I alt ekskl. moms"), el("td", "num", kr(action.quote.totalExclVat)));
      tbody.append(total);
      table.append(tbody);
      card.append(table);
      const links = el("div", "pending-links");
      const pdf = el("a", "agent-log-project");
      pdf.href = `/api/quotes/${encodeURIComponent(action.quote.id)}/pdf`;
      pdf.target = "_blank";
      pdf.rel = "noopener";
      pdf.append(icon("paperclip"), action.mail.attachment || "Tilbud.pdf");
      links.append(pdf);
      if (action.project) {
        const project = el("a", "agent-log-project");
        project.href = `#projects/${encodeURIComponent(action.project.id)}`;
        project.append(icon("clipboard-list"), action.project.title);
        links.append(project);
      }
      card.append(links);
    }

    const mail = el("div", "pending-mail");
    mail.append(el("p", "pending-subject", action.mail.subject), el("p", "pending-body", action.mail.body));
    card.append(mail);

    const status = el("p", "pending-status");
    if (action.error) {
      status.classList.add("error");
      status.textContent = `Seneste forsøg fejlede: ${action.error}`;
    } else status.hidden = true;
    card.append(status);

    const buttons = el("div", "agent-actions");
    const approve = el("button", "button small");
    approve.type = "button";
    approve.append(icon("send"), "Godkend og send");
    const reject = el("button", "button secondary small");
    reject.type = "button";
    reject.append(icon("x"), "Afvis");
    buttons.append(approve, reject);

    const rejectForm = el("form", "pending-reject");
    rejectForm.hidden = true;
    const reason = el("input");
    reason.type = "text";
    reason.maxLength = 500;
    reason.placeholder = "Årsag (valgfri)";
    reason.setAttribute("aria-label", "Årsag til afvisning");
    const confirmReject = el("button", "button secondary small", "Bekræft afvisning");
    confirmReject.type = "submit";
    rejectForm.append(reason, confirmReject);
    card.append(buttons, rejectForm);

    const busy = (on, label) => {
      for (const b of [approve, reject, confirmReject]) b.disabled = on;
      if (on && label) {
        status.hidden = false;
        status.classList.remove("error");
        status.textContent = label;
      }
    };
    const fail = (err) => {
      busy(false);
      status.hidden = false;
      status.classList.add("error");
      status.textContent = err.message || "Handlingen kunne ikke udføres.";
    };

    approve.addEventListener("click", async () => {
      busy(true, `Sender til ${action.mail.to}…`);
      try {
        await decide(action, "approve");
        await load();
      } catch (err) {
        fail(err);
      }
    });
    reject.addEventListener("click", () => {
      rejectForm.hidden = !rejectForm.hidden;
      if (!rejectForm.hidden) reason.focus();
    });
    rejectForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      busy(true, "Afviser…");
      try {
        await decide(action, "reject", { reason: reason.value.trim() || undefined });
        await load();
      } catch (err) {
        fail(err);
      }
    });
    return card;
  }

  function renderPending() {
    setAgentBadge(state.pending.length);
    pendingSection.hidden = !state.pending.length;
    pendingCount.textContent = String(state.pending.length);
    pendingList.replaceChildren(...state.pending.map(pendingCard));
    renderIcons();
  }

  // ---------- Salgsagent og estimering ----------

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  function statusBadge(agent) {
    const badge = el("span", agent.active ? "agent-status on" : "agent-status");
    badge.append(el("span", "agent-status-dot"), agent.active ? "Aktiv" : "Inaktiv");
    if (agent.reason) badge.title = agent.reason;
    return badge;
  }

  function lastRunLine(agent) {
    const line = el("p", "agent-last");
    const result = state.runResult;
    if (result) {
      line.classList.toggle("error", Boolean(result.error));
      line.append(el("span", "agent-last-label", "Lige nu"), result.error || result.summary);
      return line;
    }
    if (!agent.lastRun) {
      line.append(el("span", "agent-last-label", "Seneste kørsel"), "Ikke kørt endnu");
      return line;
    }
    line.classList.toggle("error", !agent.lastRun.ok);
    line.append(el("span", "agent-last-label", `Seneste kørsel ${when(agent.lastRun.at)}`), agent.lastRun.summary);
    return line;
  }

  async function runSales(button) {
    state.running = true;
    state.runResult = null;
    button.disabled = true;
    button.replaceChildren(icon("loader-2", "spin"), "Kører…");
    renderIcons();
    try {
      const res = await fetch("/api/agents/sales/run", { method: "POST" });
      if (res.status === 401) return void (window.location.href = "/login");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Kørslen fejlede (${res.status}).`);
      state.runResult = { summary: data.summary };
    } catch (err) {
      state.runResult = { error: err.message || "Kørslen fejlede." };
    } finally {
      state.running = false;
    }
    await load({ keepRunResult: true });
  }

  function showHistory() {
    state.filter = "all";
    renderLog();
    logSection.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function pipelineStats(stats) {
    const list = el("ul", "pipeline-stats");
    const stat = (value, label) => {
      const li = el("li", value ? "pipeline-stat" : "pipeline-stat zero");
      li.append(el("strong", "", String(value)), label);
      return li;
    };
    list.append(
      stat(stats.leadsInProgress, stats.leadsInProgress === 1 ? "lead i behandling" : "leads i behandling"),
      stat(stats.quotesAwaitingReply, stats.quotesAwaitingReply === 1 ? "tilbud afventer svar" : "tilbud afventer svar"),
      stat(stats.followupsSentToday, stats.followupsSentToday === 1 ? "opfølgning sendt i dag" : "opfølgninger sendt i dag"),
    );
    return list;
  }

  function salesCard(agent) {
    const card = el("article", agent.active ? "agent-card sales-card" : "agent-card sales-card inactive");
    const head = el("div", "agent-card-head");
    const tile = el("span", "agent-icon");
    tile.append(icon("workflow"));
    head.append(tile, el("h4", "agent-name", AGENT_NAMES.sales), statusBadge(agent));
    card.append(
      head,
      el("p", "agent-desc", "Scanner indbakken kl. 6, 12 og 18, opretter tilbud fra nye leads, håndterer kundesvar og følger op på ubesvarede tilbud hver morgen. Alt til kunderne venter på din godkendelse."),
    );
    if (agent.reason) card.append(el("p", "agent-reason", agent.reason));
    if (agent.stats) card.append(pipelineStats(agent.stats));
    card.append(lastRunLine(agent));

    const actions = el("div", "agent-actions");
    const run = el("button", "button small agent-run");
    run.type = "button";
    if (state.running) {
      run.disabled = true;
      run.append(icon("loader-2", "spin"), "Kører…");
    } else run.append(icon("play"), "Kør nu");
    run.disabled ||= !agent.active;
    run.title = "Kører hele pipelinen nu, inkl. opfølgning";
    run.addEventListener("click", () => runSales(run));
    const history = el("button", "button secondary small", "Se historik");
    history.type = "button";
    history.addEventListener("click", showHistory);
    actions.append(run, history);
    if (!agent.active) {
      const connect = el("a", "button secondary small");
      connect.href = "/settings#connections";
      connect.append(icon("plug"), "Forbind Outlook");
      actions.append(connect);
    }
    card.append(actions);
    return card;
  }

  function estimateCard(agent) {
    const card = el("article", "agent-card estimate-card");
    const head = el("div", "agent-card-head");
    const tile = el("span", "agent-icon");
    tile.append(icon("calculator"));
    head.append(tile, el("h4", "agent-name", AGENT_NAMES.estimate));
    card.append(head, el("p", "agent-desc", `Brug chatten til at få prisestimater ud fra jeres prisregler og tidligere sager. Skriv fx "${ESTIMATE_EXAMPLE}"`));
    if (agent?.reason) card.append(el("p", "agent-reason", agent.reason));
    const actions = el("div", "agent-actions");
    const ask = el("button", "button secondary small");
    ask.type = "button";
    ask.append(icon("message-square"), "Prøv i chatten");
    ask.addEventListener("click", () => ChatApp.draftInChat(ESTIMATE_EXAMPLE));
    actions.append(ask);
    card.append(actions);
    return card;
  }

  function renderAgents() {
    if (state.error) {
      salesBox.replaceChildren(emptyState({ icon: "triangle-alert", title: "Agenterne kunne ikke hentes", text: state.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: () => load() } }));
      estimateBox.replaceChildren();
      return renderIcons();
    }
    if (!state.agents) {
      salesBox.setAttribute("aria-busy", "true");
      const card = el("div", "agent-card skeleton-card");
      card.setAttribute("aria-hidden", "true");
      card.append(el("span", "skeleton skeleton-circle"), el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line"), el("span", "skeleton skeleton-line short"));
      return salesBox.replaceChildren(card);
    }
    salesBox.removeAttribute("aria-busy");
    const byKey = Object.fromEntries(state.agents.map((a) => [a.key, a]));
    salesBox.replaceChildren(byKey.sales ? salesCard(byKey.sales) : "");
    estimateBox.replaceChildren(estimateCard(byKey.estimate));
    renderIcons();
  }

  // ---------- Aktivitetslog ----------

  function renderFilters() {
    // Kun de slags, der er aktivitet for, får en chip.
    const present = new Set((state.activity ?? []).map((e) => e.kind));
    const options = [["all", "Alle"], ...Object.entries(ACTIVITY_KINDS).filter(([key]) => present.has(key) || state.filter === key).map(([key, def]) => [key, def.label])];
    filters.replaceChildren(
      ...options.map(([key, label]) => {
        const chip = el("button", "agent-filter", label);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(state.filter === key));
        chip.addEventListener("click", () => {
          state.filter = key;
          renderLog();
        });
        return chip;
      }),
    );
  }

  function logRow(entry) {
    const kind = ACTIVITY_KINDS[entry.kind] || ACTIVITY_KINDS.scan;
    const row = el("li", entry.ok ? "agent-log-row" : "agent-log-row error");
    const marker = el("span", "agent-log-icon");
    marker.append(icon(kind.icon));
    const body = el("div", "agent-log-text");
    const title = el("p", "agent-log-title");
    title.append(el("span", "agent-log-agent", AGENT_NAMES[entry.agent] || ""), entry.title);
    body.append(title);
    const meta = el("p", "agent-log-meta");
    if (entry.detail) meta.append(el("span", "", entry.detail));
    if (entry.project) {
      const link = el("a", "agent-log-project");
      link.href = `#projects/${encodeURIComponent(entry.project.id)}`;
      link.append(icon("clipboard-list"), entry.project.title);
      meta.append(link);
    }
    if (meta.childNodes.length) body.append(meta);
    const time = el("time", "agent-log-time", when(entry.at));
    time.dateTime = entry.at;
    row.append(marker, body, time);
    return row;
  }

  function renderLog() {
    renderFilters();
    if (state.error) return logBody.replaceChildren();
    if (!state.activity) {
      const list = el("ul", "skeleton-list");
      list.append(...skeletons(4, "li"));
      return logBody.replaceChildren(list);
    }
    const entries = state.filter === "all" ? state.activity : state.activity.filter((e) => e.kind === state.filter);
    if (!entries.length) {
      logBody.replaceChildren(
        emptyState({
          compact: true,
          icon: "history",
          title: state.filter === "all" ? "Ingen aktivitet endnu" : `Ingen aktivitet under ${ACTIVITY_KINDS[state.filter].label.toLowerCase()}`,
          text: "Her ser du, hvad agenterne har lavet de seneste 90 dage: kørsler, tilbud, svar, opfølgninger, statusopdateringer og estimater.",
        }),
      );
      return renderIcons();
    }
    const list = el("ol", "agent-log-list");
    list.append(...entries.map(logRow));
    logBody.replaceChildren(list);
    renderIcons();
  }

  // ---------- Data ----------

  async function load({ keepRunResult = false } = {}) {
    if (!keepRunResult) state.runResult = null;
    state.error = null;
    // Ventende handlinger hentes for sig: fejler de, vises agenterne alligevel.
    const pending = fetch(PENDING_URL)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => (state.pending = data.actions))
      .catch((err) => console.warn("Ventende agent-handlinger kunne ikke hentes:", err));
    try {
      const res = await fetch("/api/agents");
      if (res.status === 401) return void (window.location.href = "/login");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Agenterne kunne ikke hentes (${res.status}).`);
      state.agents = data.agents;
      state.activity = data.activity;
    } catch (err) {
      console.warn("Agenterne kunne ikke hentes:", err);
      state.error = err.message || "Agenterne kunne ikke hentes.";
    }
    await pending;
    renderPending();
    renderAgents();
    renderLog();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "actions") return;
    document.title = `Agenter · ${APP_NAME}`;
    if (!state.running) load();
  });

  renderAgents();
  renderLog();
}
