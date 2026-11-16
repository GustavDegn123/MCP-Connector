// Agenter-modulet (#agents): oversigten (#agents) med et kort pr. agent og kommende agenter, og én agent (#agents/<slug>) med
// fanerne Opgaver, Aktivitetslog og Indstillinger (#agents/<slug>/<fane>). /agents og /agents/:slug sender hertil. Samme
// hvide bånd med overskrift og faner som Overblik og Godkendelser (approvals.css). Agenterne er defineret i src/config/agents.ts og
// kommer fra GET /api/agents og GET /api/agents/:slug; aktiviteten fra agent_actions og sync-kørsler. "Kør nu" kalder
// POST /api/agents/:slug/run, indstillinger gemmes med PUT /api/agents/:slug/settings. Interesse for kommende agenter gemmes
// kun i browseren (localStorage). Mailtekst, navne og emner er upålidelig brugerdata og sættes kun som tekst.

// navigation.js kalder initAgents(section) første gang modulet vises; data hentes igen ved hvert besøg.
function initAgents(section) {
  const { el, icon, emptyState } = UiHelpers;

  // Topbaren har kun menuknappen (mobil); overskriften står i det hvide bånd øverst, som på Godkendelser og Overblik.
  section.classList.add("module-agents");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll approvals-page agents-page">
      <div class="approvals-band agents-band"></div>
      <div class="approvals-body agents-body" aria-live="polite"></div>
    </div>`;
  const scroller = section.querySelector(".agents-page");
  const band = section.querySelector(".agents-band");
  const body = section.querySelector(".agents-body");
  // Den viste agent (#agents/<slug>); tom på oversigten.
  let slug = "";

  // #agents, #agents/sales eller #agents/sales/settings.
  function parseHash() {
    const [module, agent, tab] = window.location.hash.replace(/^#/, "").split("/").map((part) => decodeURIComponent(part || ""));
    if (module !== "agents") return null;
    return { slug: agent || "", tab: TABS.some(([k]) => k === tab) ? tab : "tasks" };
  }
  const agentHash = (agentSlug, tab) => `#agents/${encodeURIComponent(agentSlug)}${tab && tab !== "tasks" ? `/${tab}` : ""}`;

  // Overskriften i båndet: titel, undertekst og evt. handlinger til højre.
  function bandHead(title, subtitle, ...extra) {
    const head = el("div", "approvals-head");
    const text = el("div", "approvals-head-text");
    text.append(el("h1", "approvals-title", title));
    if (subtitle) text.append(el("p", "approvals-subtitle", subtitle));
    head.append(text, ...extra.filter(Boolean));
    return head;
  }

  function showLoading(title) {
    band.replaceChildren(bandHead(title, null));
    body.replaceChildren(...UiHelpers.skeletons(3));
  }

  const STATUS = {
    active: ["Aktiv", "agent-badge-active"],
    paused: ["Pauset", "agent-badge-paused"],
    not_configured: ["Ikke sat op", "agent-badge-off"],
  };
  const TABS = [
    ["tasks", "Opgaver"],
    ["activity", "Aktivitetslog"],
    ["settings", "Indstillinger"],
  ];
  const ENTRY_STATES = {
    pending: ["Venter på dig", "tone-active"],
    approved: ["Godkendt", "tone-done"],
    rejected: ["Afvist", "tone-lost"],
    done: ["Udført", "tone-done"],
    failed: ["Fejlede", "tone-danger"],
    running: ["Kører", "tone-lead"],
  };
  // AGENT_TASKS, AGENT_SCHEDULES og SYNC_INTERVALS i src/db/agent-settings.ts.
  const SALES_TASKS = [
    ["leads", "Nye henvendelser", "Laver tilbud, eller beder kunden om de oplysninger, der mangler"],
    ["replies", "Kundesvar", "Skriver svar, når en kunde spørger til eller vil forhandle om et tilbud"],
    ["followups", "Opfølgning", "Følger op på tilbud, kunden ikke har svaret på (Tilbudsagenten)"],
    ["reminders", "Betalingspåmindelser", "Skriver rykkere for forfaldne fakturaer (Faktureringsagenten)"],
  ];
  const SCHEDULES = [
    ["three_daily", "Tre gange dagligt", "Kl. 6, 12 og 18. Opfølgning og påmindelser kl. 6"],
    ["morning", "Hver morgen", "Kl. 6, med opfølgning og påmindelser"],
    ["manual", "Kun manuelt", "Agenten kører kun, når du trykker Kør nu"],
  ];
  const SYNC_INTERVALS = [
    ["quarter_hour", "Hvert 15. min"],
    ["hourly", "Hver time"],
    ["six_hours", "Hver 6. time"],
    ["three_daily", "Kl. 6, 12 og 18 (standard)"],
    ["daily", "Dagligt"],
    ["manual", "Manuelt"],
  ];
  const ACTIVITY_STEP = 20;
  const INTEREST_KEY = "absalo:agent-interest";

  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const clock = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  const dayMonth = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });

  function renderIcons() {
    try { window.lucide?.createIcons({ icons: window.lucide.icons }); } catch (err) { console.warn("Ikoner kunne ikke vises:", err); }
  }

  async function request(url, options = {}) {
    const res = await fetch(url, options.body ? { ...options, headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) } : options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`), { status: res.status });
    return data;
  }

  // ---------- Tid ----------

  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  function dayLabel(date) {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(date, now)) return "I dag";
    if (sameDay(date, yesterday)) return "I går";
    return dayMonth.format(date);
  }
  // "I dag 08:12", "I går 16:40", "3. nov. 09:05".
  const stamp = (iso) => `${dayLabel(new Date(iso))} ${clock.format(new Date(iso))}`;
  // "i dag kl. 14:32".
  const atClock = (iso) => `${dayLabel(new Date(iso)).toLowerCase()} kl. ${clock.format(new Date(iso))}`;
  // "5 min siden", "3 timer siden", ellers som stamp.
  function relative(iso) {
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
    if (minutes < 1) return "lige nu";
    if (minutes < 60) return `${minutes} min siden`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${hours === 1 ? "time" : "timer"} siden`;
    return stamp(iso).toLowerCase();
  }

  // ---------- Fælles dele ----------

  function avatar(agent, large = false) {
    const node = el("span", `agent-avatar tone-${agent.tone}${large ? " large" : ""}`, agent.name.charAt(0));
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function statusBadge(agent) {
    const [label, cls] = STATUS[agent.status] ?? STATUS.not_configured;
    const badge = el("span", `agent-badge ${cls}`);
    badge.append(el("span", "agent-badge-dot"), label);
    return badge;
  }

  function chips(agent) {
    const box = el("div", "agent-chips");
    box.append(el("span", "agent-chips-label", "Aktiv på"));
    for (const link of agent.activeOn) {
      const chip = el("a", "agent-chip", link.label);
      chip.href = link.href;
      box.append(chip);
    }
    return box;
  }

  function pendingLink(agent) {
    if (!agent.pendingCount || !agent.approvalsHref) return null;
    const link = el("a", "agent-pending", `${agent.pendingCount} til godkendelse →`);
    link.href = agent.approvalsHref;
    return link;
  }

  function lastActivityLine(agent) {
    const line = el("p", "agent-last");
    if (agent.lastActivity) {
      line.append(el("span", "agent-last-label", `Sidst aktiv: ${relative(agent.lastActivity.at)}`), ` — ${agent.lastActivity.text}`);
    } else line.textContent = "Ingen aktivitet endnu";
    return line;
  }

  function syncLine(lastSync) {
    if (!lastSync) return null;
    return el("p", "agent-last", lastSync.at ? `Sidst synkroniseret: ${atClock(lastSync.at)}${lastSync.status === "failed" ? " (fejlede)" : ""}` : "Ikke synkroniseret endnu");
  }

  // Kørsler, der er i gang eller lige er færdige, pr. agent; overlever, at siden tegnes om.
  const runs = {};

  function runningText(agent) {
    if (agent.slug === "sync") return agent.connectedSystems.length ? `Synkroniserer med ${agent.connectedSystems.join(" og ")}…` : "Synkroniserer…";
    return "Kører…";
  }

  function runButton(agent, onDone) {
    const run = runs[agent.slug];
    const button = el("button", "button secondary small");
    button.type = "button";
    button.disabled = Boolean(run?.running) || agent.status !== "active";
    if (agent.status === "paused") button.title = "Agenten er pauset. Genoptag den for at køre den.";
    else if (agent.status === "not_configured") button.title = agent.reason ?? "Agenten er ikke sat op endnu.";
    button.append(icon(run?.running ? "loader-2" : "play", run?.running ? "spin" : ""), run?.running ? "Kører…" : "Kør nu");
    button.addEventListener("click", async () => {
      runs[agent.slug] = { running: true };
      onDone();
      try {
        const data = await request(agent.runEndpoint, { method: "POST" });
        runs[agent.slug] = { result: agent.slug === "sales" ? salesResult(data) : `Færdig — ${data.summary}` };
      } catch (err) {
        runs[agent.slug] = { error: err.message || "Kørslen fejlede." };
      }
      onDone(true);
    });
    return button;
  }

  // "Færdig — 3 nye henvendelser fundet" eller "Ingen nye henvendelser", og hvad agenten ellers nåede.
  function salesResult(data) {
    const leads = data.leads ?? 0;
    const head = leads ? `Færdig — ${leads} ${leads === 1 ? "ny henvendelse" : "nye henvendelser"} fundet` : "Færdig — ingen nye henvendelser";
    return data.summary && !/^Ingen nye mails/.test(data.summary) ? `${head}. ${data.summary}` : head;
  }

  function runStatus(agent) {
    const run = runs[agent.slug];
    if (!run) return null;
    const line = el("p", `agent-run-status${run.error ? " error" : ""}`);
    line.setAttribute("role", "status");
    if (run.running) line.append(icon("loader-2", "spin"), runningText(agent));
    else line.textContent = run.error || run.result;
    return line;
  }

  async function setActive(agent, active) {
    return request(`/api/agents/${encodeURIComponent(agent.slug)}/settings`, { method: "PUT", body: { active } });
  }

  // Tre-prik-menuen på et kort.
  function moreMenu(agent, canEdit, reload) {
    const wrap = el("div", "agent-menu");
    const toggle = el("button", "icon-button agent-menu-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-label", `Flere handlinger for ${agent.name}`);
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.setAttribute("aria-expanded", "false");
    toggle.append(icon("more-horizontal"));
    const menu = el("div", "agent-menu-list");
    menu.setAttribute("role", "menu");
    menu.hidden = true;

    const item = (label, iconName, onClick, disabled = false, title = "") => {
      const button = el("button", "agent-menu-item");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.disabled = disabled;
      if (title) button.title = title;
      button.append(icon(iconName), label);
      button.addEventListener("click", () => {
        close();
        onClick();
      });
      menu.append(button);
    };
    item("Se detaljer", "arrow-right", () => (window.location.hash = agentHash(agent.slug)));
    item("Indstillinger", "settings", () => (window.location.hash = agentHash(agent.slug, "settings")));
    if (agent.configurable && agent.status !== "not_configured") {
      const paused = agent.status === "paused";
      item(
        paused ? "Genoptag" : "Pausér",
        paused ? "play" : "pause",
        async () => {
          try {
            await setActive(agent, paused);
            reload();
          } catch (err) {
            runs[agent.slug] = { error: err.message };
            reload();
          }
        },
        !canEdit,
        canEdit ? "" : "Kun administratorer kan pause agenter",
      );
    }

    function close() {
      menu.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", onKey);
    }
    function outside(event) {
      if (!wrap.contains(event.target)) close();
    }
    function onKey(event) {
      if (event.key === "Escape") {
        close();
        toggle.focus();
      }
    }
    toggle.addEventListener("click", () => {
      if (!menu.hidden) return close();
      menu.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      menu.querySelector("button:not(:disabled)")?.focus();
      setTimeout(() => {
        document.addEventListener("click", outside);
        document.addEventListener("keydown", onKey);
      });
    });
    wrap.append(toggle, menu);
    return wrap;
  }

  function pageError(message, retry) {
    body.replaceChildren(
      emptyState({ icon: "triangle-alert", title: "Siden kunne ikke hentes", text: message, action: retry ? { label: "Prøv igen", icon: "rotate-cw", onClick: retry } : undefined }),
    );
    renderIcons();
  }

  // ---------- Oversigt ----------

  const overview = { data: null };

  function agentCard(agent, data) {
    const card = el("li", "agent-card");
    const main = el("div", "agent-card-main");
    const head = el("div", "agent-card-head");
    const title = el("a", "agent-name", agent.name);
    title.href = agentHash(agent.slug);
    head.append(title, statusBadge(agent));
    main.append(head, el("p", "agent-description", agent.description));
    if (agent.reason) main.append(el("p", "agent-reason", agent.reason));
    main.append(chips(agent));

    const meta = el("div", "agent-card-meta");
    meta.append(lastActivityLine(agent));
    if (agent.slug === "sync") {
      const sync = syncLine(data.lastSync);
      if (sync) meta.append(sync);
    }
    const pending = pendingLink(agent);
    if (pending) meta.append(pending);
    main.append(meta);
    const status = runStatus(agent);
    if (status) main.append(status);

    const actions = el("div", "agent-card-actions");
    if (agent.runnable && agent.status !== "not_configured") actions.append(runButton(agent, (done) => (done ? loadOverview() : renderOverview())));
    if (agent.status === "not_configured") {
      const setup = el("a", "button secondary small", "Sæt op");
      setup.href = agent.setupHref;
      actions.append(setup);
    }
    actions.append(moreMenu(agent, data.canEdit, loadOverview));

    card.append(avatar(agent), main, actions);
    return card;
  }

  function readInterest() {
    try {
      const parsed = JSON.parse(localStorage.getItem(INTEREST_KEY) || "[]");
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      return new Set();
    }
  }
  function writeInterest(set) {
    try {
      localStorage.setItem(INTEREST_KEY, JSON.stringify([...set]));
      return true;
    } catch {
      return false;
    }
  }

  function upcomingSection(upcoming) {
    const section = el("section", "agents-upcoming");
    section.setAttribute("aria-labelledby", "agents-upcoming-title");
    const heading = el("h2", "agents-section-title", "Der kommer flere agenter snart");
    heading.id = "agents-upcoming-title";
    section.append(heading, el("p", "agents-section-sub", "Vælg dem du helst vil have først."));
    const grid = el("ul", "agents-upcoming-grid");
    const interest = readInterest();
    for (const agent of upcoming) {
      const card = el("li", "upcoming-card");
      const head = el("div", "upcoming-head");
      head.append(el("strong", "", agent.name), el("span", "status-pill", "Snart"));
      const button = el("button", "button secondary small upcoming-notify");
      button.type = "button";
      const render = () => {
        const on = interest.has(agent.key);
        button.classList.toggle("is-on", on);
        button.setAttribute("aria-pressed", String(on));
        button.replaceChildren(icon(on ? "bell-ring" : "bell"), on ? "Du får besked" : "Giv mig besked");
        renderIcons();
      };
      button.addEventListener("click", () => {
        if (interest.has(agent.key)) interest.delete(agent.key);
        else interest.add(agent.key);
        writeInterest(interest);
        render();
      });
      render();
      card.append(head, el("p", "upcoming-description", agent.description), button);
      grid.append(card);
    }
    section.append(grid);
    return section;
  }

  function renderOverview() {
    const data = overview.data;
    document.title = `Agenter · ${APP_NAME}`;
    band.replaceChildren(bandHead("Agenter", "Agenterne tager det tunge administrative arbejde. Du godkender alt, de laver."));
    const list = el("ul", "agent-list");
    list.setAttribute("aria-label", "Agenter");
    for (const agent of data.agents) list.append(agentCard(agent, data));
    body.replaceChildren(list, upcomingSection(data.upcoming));
    renderIcons();
  }

  async function loadOverview() {
    if (!overview.data) showLoading("Agenter");
    try {
      overview.data = await request("/api/agents");
      if (slug) return;
      renderOverview();
    } catch (err) {
      pageError(err.message, loadOverview);
    }
  }

  // ---------- Detalje ----------

  // data: serverens agent; activity: hentede linjer; shown: hvor mange der vises; form: ugemte indstillinger.
  const detail = { data: null, activity: [], hasMore: false, shown: ACTIVITY_STEP, loadingMore: false, moreError: null, tab: "tasks", saveStatus: null, saving: false };


  function taskList(title, items, emptyText) {
    const section = el("section", "agent-task-group");
    section.append(el("h3", "agent-task-title", title));
    if (!items.length) {
      section.append(el("p", "agent-muted", emptyText));
      return section;
    }
    const list = el("ul", "agent-task-list");
    for (const text of items) list.append(el("li", "", text));
    section.append(list);
    return section;
  }

  function tasksPanel(agent) {
    const panel = el("div", "agent-panel-body");
    panel.append(
      taskList("Opgaver fra dag 1", agent.tasks.day1, "Ingen opgaver beskrevet."),
      taskList("Tilføjelser", agent.tasks.additions, "Ingen tilføjelser planlagt."),
      taskList("Senere", agent.tasks.later, "Intet planlagt endnu."),
    );
    return panel;
  }

  function activityEntry(entry) {
    const item = el("li", "activity-entry");
    const time = el("time", "activity-time", stamp(entry.at));
    time.dateTime = entry.at;
    const body = el("div", "activity-body");
    const head = el("div", "activity-head");
    const title = entry.href ? el("a", "activity-title", entry.title) : el("strong", "activity-title", entry.title);
    if (entry.href) title.href = entry.href;
    const [label, tone] = ENTRY_STATES[entry.state] ?? ENTRY_STATES.done;
    head.append(title, el("span", `status-pill ${tone}`, label));
    body.append(head);
    const facts = el("dl", "activity-facts");
    for (const [term, value] of [["Input", entry.input], ["Output", entry.output], ["Hvorfor", entry.why]]) {
      if (!value) continue;
      facts.append(el("dt", "", term), el("dd", "", value));
    }
    if (facts.childElementCount) body.append(facts);
    item.append(time, body);
    return item;
  }

  async function loadMoreActivity() {
    // Først det, der allerede er hentet; derefter næste side fra serveren.
    if (detail.shown < detail.activity.length) {
      detail.shown += ACTIVITY_STEP;
      return renderDetail();
    }
    if (!detail.hasMore || detail.loadingMore) return;
    detail.loadingMore = true;
    detail.moreError = null;
    renderDetail();
    try {
      const last = detail.activity.at(-1);
      const page = await request(`/api/agents/${encodeURIComponent(detail.data.slug)}/activity?before=${encodeURIComponent(last.at)}`);
      detail.activity.push(...page.entries);
      detail.hasMore = page.hasMore;
      detail.shown += ACTIVITY_STEP;
    } catch (err) {
      detail.moreError = err.message;
    }
    detail.loadingMore = false;
    renderDetail();
  }

  function activityPanel(agent) {
    const panel = el("div", "agent-panel-body");
    if (!detail.activity.length) {
      panel.append(
        emptyState({
          icon: "history",
          title: agent.runnable ? "Ingen aktivitet endnu. Kør agenten for at komme i gang." : "Ingen aktivitet endnu.",
          text: agent.runnable ? null : agent.status === "not_configured" ? agent.reason : "Handlinger vises her, når agenten har lavet noget.",
        }),
      );
      return panel;
    }
    const list = el("ol", "activity-list");
    for (const entry of detail.activity.slice(0, detail.shown)) list.append(activityEntry(entry));
    panel.append(list);
    if (detail.shown < detail.activity.length || detail.hasMore) {
      const more = el("button", "button secondary small activity-more");
      more.type = "button";
      more.disabled = detail.loadingMore;
      more.append(icon(detail.loadingMore ? "loader-2" : "chevrons-down", detail.loadingMore ? "spin" : ""), detail.loadingMore ? "Henter…" : "Indlæs flere");
      more.addEventListener("click", loadMoreActivity);
      panel.append(more);
    }
    if (detail.moreError) panel.append(el("p", "agent-run-status error", detail.moreError));
    return panel;
  }

  function settingsGroup(title, ...children) {
    const group = el("section", "agent-settings-group");
    group.append(el("h3", "agent-task-title", title), ...children.filter(Boolean));
    return group;
  }

  function switchRow(name, label, description, checked, disabled) {
    const row = el("label", "agent-switch-row");
    const input = el("input");
    input.type = "checkbox";
    input.name = name;
    input.checked = checked;
    input.disabled = disabled;
    input.setAttribute("role", "switch");
    const text = el("span", "agent-switch-text");
    text.append(el("strong", "", label));
    if (description) text.append(el("small", "", description));
    row.append(text, input);
    return row;
  }

  function radioRow(name, value, label, description, checked, disabled, note) {
    const row = el("label", `agent-choice${disabled ? " disabled" : ""}`);
    const input = el("input");
    input.type = "radio";
    input.name = name;
    input.value = value;
    input.checked = checked;
    input.disabled = disabled;
    const text = el("span", "agent-switch-text");
    const strong = el("strong", "", label);
    if (note) strong.append(" ", el("span", "status-pill", note));
    text.append(strong);
    if (description) text.append(el("small", "", description));
    row.append(input, text);
    return row;
  }

  function systemsBox(agent) {
    const box = el("div", "agent-systems");
    for (const group of agent.systems) {
      const row = el("div", "agent-system-group");
      for (const system of group.systems) {
        const chip = el("span", `agent-system ${system.connected ? "connected" : ""}`);
        chip.append(icon(system.connected ? "circle-check" : "circle-dashed"), system.name, el("small", "", system.connected ? "Tilsluttet" : "Ikke tilsluttet"));
        row.append(chip);
      }
      if (group.systems.length > 1) row.append(el("small", "agent-muted", "Ét af systemerne er nok."));
      box.append(row);
    }
    if (!agent.systems.length) box.append(el("p", "agent-muted", "Agenten bruger ingen eksterne systemer."));
    const link = el("a", "link agent-systems-link", "Administrér integrationer →");
    link.href = "#integrations";
    box.append(link);
    return box;
  }

  function settingsPanel(agent) {
    const s = agent.settings;
    const editable = agent.canEdit;
    const form = el("form", "agent-panel-body agent-settings-form");

    // Aktiv/Pauset
    form.append(
      settingsGroup(
        "Status",
        switchRow("active", s.active ? "Aktiv" : "Pauset", s.pauseNote, s.active, !editable || !s.canPause),
      ),
    );

    // Autonomi
    const autonomy = el("div", "agent-choices");
    autonomy.append(
      radioRow("autonomy", "approval", "Handler med godkendelse", "Alt, agenten laver, skal godkendes, før det sendes.", true, !editable),
      radioRow("autonomy", "low_risk", "Automatisk for lavrisiko", "Agenten sender selv, når risikoen er lav.", false, true, "Kommer snart"),
    );
    autonomy.lastChild.title = "Kommer snart";
    form.append(settingsGroup("Autonomi", autonomy));

    // Godkendelsesgrænse
    if (s.approvalThreshold) {
      const t = s.approvalThreshold;
      const field = el("label", "agent-field");
      field.append(el("span", "agent-field-label", "Kræv ledergodkendelse over"));
      const wrap = el("span", "agent-input-unit");
      const input = el("input");
      input.type = "number";
      input.name = "approvalThreshold";
      input.min = "1";
      input.step = "1000";
      input.inputMode = "numeric";
      input.value = t.value ?? "";
      input.placeholder = t.default ? money.format(t.default) : "Ingen grænse";
      input.disabled = !editable;
      wrap.append(input, el("span", "", "kr. ekskl. moms"));
      field.append(wrap);
      const help =
        agent.slug === "quotes"
          ? `Tom: ${money.format(t.default)} kr. (platformens standard). Grænsen vises på tilbudssiden under Godkend og send; platformen har i dag ét godkendelsestrin, så ledelsens godkendelse håndhæves ikke automatisk.`
          : "Faktureringsagenten opretter ikke fakturakladder endnu. Grænsen gemmes og bruges, når den gør.";
      form.append(settingsGroup("Godkendelsesgrænse", field, el("p", "agent-help", help)));
    }

    // Synkronisering
    if (s.syncInterval) {
      const field = el("label", "agent-field");
      field.append(el("span", "agent-field-label", "Interval"));
      const select = el("select", "agent-select");
      select.name = "syncInterval";
      select.disabled = !editable;
      for (const [value, label] of SYNC_INTERVALS) {
        const option = el("option", "", label);
        option.value = value;
        option.selected = s.syncInterval === value;
        select.append(option);
      }
      field.append(select);
      const row = el("div", "agent-sync-row");
      row.append(syncLine(agent.lastSync) ?? el("p", "agent-last", "Ikke synkroniseret endnu"));
      if (agent.runnable && agent.status !== "not_configured") row.append(runButton(agent, (done) => (done ? loadDetail({ keepActivity: false }) : renderDetail())));
      const status = runStatus(agent);
      form.append(settingsGroup("Synkronisering", field, row, status, el("p", "agent-help", "Henter kontakter, fakturaer og produkter fra Dinero og e-conomic.")));
    }

    // Salgsagentens trin, kørselsplan og signatur (tidligere under Indstillinger på Godkendelser).
    if (s.sales) {
      const tasks = el("div", "agent-choices");
      for (const [key, label, description] of SALES_TASKS) tasks.append(switchRow(`task-${key}`, label, description, s.sales.tasks[key], !editable));
      const schedule = el("div", "agent-choices");
      for (const [value, label, description] of SCHEDULES) schedule.append(radioRow("schedule", value, label, description, s.sales.schedule === value, !editable));
      const signature = el("textarea", "agent-signature");
      signature.name = "signature";
      signature.maxLength = 500;
      signature.rows = 4;
      signature.value = s.sales.signature ?? "";
      signature.placeholder = "Med venlig hilsen\nJeres navn\nFirma · telefon";
      signature.disabled = !editable;
      signature.setAttribute("aria-label", "Signatur");
      form.append(
        settingsGroup("Det må agenten forberede", tasks),
        settingsGroup("Hvornår agenten kører", schedule),
        settingsGroup("Signatur", signature, el("p", "agent-help", 'Erstatter "Med venlig hilsen" og firmanavnet nederst i agenternes mails. Tom: firmanavnet bruges.')),
      );
    }

    form.append(settingsGroup("Tilsluttede systemer", systemsBox(agent)));

    const footer = el("div", "agent-settings-footer");
    const status = el("p", `agent-save-status${detail.saveStatus?.error ? " error" : ""}`, detail.saveStatus?.text ?? "");
    status.setAttribute("role", "status");
    const save = el("button", "button small", detail.saving ? "Gemmer…" : "Gem indstillinger");
    save.type = "submit";
    save.disabled = !editable || detail.saving;
    footer.append(editable ? status : el("p", "agent-help", "Kun administratorer kan ændre agenternes indstillinger."), save);
    form.append(footer);

    // Teksten ved kontakten følger dens tilstand, før der gemmes.
    const activeInput = form.querySelector('input[name="active"]');
    activeInput?.addEventListener("change", () => {
      activeInput.parentElement.querySelector("strong").textContent = activeInput.checked ? "Aktiv" : "Pauset";
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const body = {};
      if (s.canPause) body.active = Boolean(activeInput?.checked);
      if (s.approvalThreshold) {
        const raw = String(values.get("approvalThreshold") ?? "").trim();
        const amount = raw ? Math.round(Number(raw)) : null;
        if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
          detail.saveStatus = { error: true, text: "Grænsen skal være et positivt beløb, eller tom." };
          return renderDetail();
        }
        body.approvalThreshold = amount;
      }
      if (s.syncInterval) body.syncInterval = values.get("syncInterval");
      if (s.sales) {
        body.tasks = Object.fromEntries(SALES_TASKS.map(([key]) => [key, values.get(`task-${key}`) === "on"]));
        body.schedule = values.get("schedule");
        body.signature = String(values.get("signature") || "").trim() || null;
      }
      detail.saving = true;
      detail.saveStatus = { text: "Gemmer…" };
      renderDetail();
      try {
        const data = await request(`/api/agents/${encodeURIComponent(agent.slug)}/settings`, { method: "PUT", body });
        detail.data = data;
        detail.saveStatus = { text: "Gemt" };
      } catch (err) {
        detail.saveStatus = { error: true, text: err.message };
      }
      detail.saving = false;
      renderDetail();
    });
    return form;
  }

  function renderDetail() {
    const agent = detail.data;
    document.title = `${agent.name} · Agenter · ${APP_NAME}`;
    // "← Agenter" er sekundær navigation tilbage til oversigten, som "← Tilbage" på tilbudssiden; sidebaren er den primære.
    const back = el("a", "detail-back agents-back");
    back.href = "#agents";
    back.append(icon("arrow-left"), "Agenter");

    const header = el("div", "agent-detail-head");
    const titleRow = el("div", "approvals-head agent-detail-title-row");
    const titleText = el("div", "approvals-head-text agent-detail-title-text");
    titleText.append(el("h1", "approvals-title", agent.name), el("p", "approvals-subtitle", agent.description));
    titleRow.append(avatar(agent, true), titleText);
    const actions = el("div", "agent-detail-actions");
    if (agent.runnable && agent.status !== "not_configured") actions.append(runButton(agent, (done) => (done ? loadDetail({ keepActivity: false }) : renderDetail())));
    if (agent.status === "not_configured") {
      const setup = el("a", "button secondary small", "Sæt op");
      setup.href = agent.setupHref;
      actions.append(setup);
    }
    if (actions.childElementCount) titleRow.append(actions);
    const meta = el("div", "agent-detail-meta");
    meta.append(statusBadge(agent));
    const pending = pendingLink(agent);
    if (pending) meta.append(pending);
    header.append(titleRow, meta);
    if (agent.reason) header.append(el("p", "agent-reason", agent.reason));
    header.append(chips(agent));
    const status = runStatus(agent);
    if (status) header.append(status);

    const tabbar = el("div", "approvals-tabbar");
    const tabs = el("div", "approvals-tabs");
    tabbar.append(tabs);
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Agentens sider");
    for (const [key, label] of TABS) {
      const tab = el("a", "approvals-tab", label);
      tab.href = agentHash(agent.slug, key);
      tab.id = `agent-tab-${key}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", "agent-panel");
      tab.setAttribute("aria-selected", String(detail.tab === key));
      if (key === "activity" && agent.pendingCount) tab.append(el("span", "approvals-tab-count", String(agent.pendingCount)));
      tabs.append(tab);
    }
    const panel = el("section", "agent-panel");
    panel.id = "agent-panel";
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `agent-tab-${detail.tab}`);
    panel.append(detail.tab === "activity" ? activityPanel(agent) : detail.tab === "settings" ? settingsPanel(agent) : tasksPanel(agent));

    band.replaceChildren(back, header, tabbar);
    body.replaceChildren(panel);
    renderIcons();
  }

  async function loadDetail({ keepActivity = true } = {}) {
    const wanted = slug;
    if (detail.data?.slug !== wanted) showLoading("Agenter");
    try {
      const data = await request(`/api/agents/${encodeURIComponent(wanted)}`);
      // Brugeren er gået videre, mens der blev hentet.
      if (slug !== wanted) return;
      detail.data = data;
      if (!keepActivity || !detail.activity.length) {
        detail.activity = data.activity;
        detail.hasMore = data.activityHasMore;
        detail.shown = ACTIVITY_STEP;
      }
      renderDetail();
    } catch (err) {
      if (err.status === 404) {
        band.replaceChildren(bandHead("Agenter", null));
        body.replaceChildren(emptyState({ icon: "bot", title: "Agenten findes ikke", text: "Gå tilbage til Agenter og vælg en agent derfra.", action: { label: "Til Agenter", icon: "arrow-left", onClick: () => (window.location.hash = "agents") } }));
        return renderIcons();
      }
      pageError(err.message, () => loadDetail());
    }
  }

  // ---------- Routing ----------

  // Oversigten eller én agent ud fra hashen. Skift af fane i samme agent tegner kun om; en ny agent hentes.
  function route({ reload = false } = {}) {
    const target = parseHash() ?? { slug: "", tab: "tasks" };
    const changed = target.slug !== slug;
    slug = target.slug;
    detail.tab = target.tab;
    if (changed) scroller.scrollTop = 0;
    if (!slug) {
      if (reload || changed || !overview.data) return loadOverview();
      return renderOverview();
    }
    if (changed) {
      detail.data = null;
      detail.activity = [];
      detail.saveStatus = null;
    }
    if (reload || changed || !detail.data) return loadDetail({ keepActivity: false });
    renderDetail();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "agents") return;
    route({ reload: true });
  });
  // Links i modulet og browserens frem/tilbage: #agents/<slug>/<fane>.
  window.addEventListener("hashchange", () => {
    if (platformNav.current() === "agents") route();
  });
}
