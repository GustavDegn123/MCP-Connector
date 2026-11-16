// Integrationer-modulet (#integrations, /integrations sender hertil): organisationens systemer som kort, grupperet i kategorier,
// med filtrene Alle, Aktive og Planlagt (#integrations, #integrations/active, #integrations/planned). Integrationerne er defineret
// i src/config/connectors.ts og kommer fra GET /api/integrations med organisationens rigtige status. "Tilslut" starter de
// eksisterende flows (OAuth, e-conomic-dialogen i chat-core.js, dialogerne under Indstillinger), "Synkronisér nu" kalder
// POST /api/integrations/:id/sync, og "Administrér" viser detaljerne fra GET /api/integrations/:id i en dialog.
// Samme hvide bånd og topbar som Agenter, Overblik og Godkendelser (approvals.css). Firmanavne o.l. sættes kun som tekst.

// navigation.js kalder initIntegrations(section) første gang modulet vises; data hentes igen ved hvert besøg.
function initIntegrations(section) {
  const { el, icon, emptyState } = UiHelpers;

  const FILTERS = [
    ["all", "Alle"],
    ["active", "Aktive"],
    ["planned", "Planlagt"],
  ];
  const BADGES = { active: ["Aktiv", "integration-badge-active"], planlagt: ["Planlagt", "integration-badge-planned"], forslag: ["Forslag", "integration-badge-suggested"] };
  // Kort, der har et rigtigt logo i connectors.js; resten får de to første bogstaver.
  const LOGOS = { outlook: "outlook", sharepoint: "outlook", onedrive: "outlook", calendar: "outlook", gmail: "google", "google-drive": "google", slack: "slack", economic: "economic", dinero: "dinero", sql: "sql" };
  const ENTITY_NAMES = { contacts: "Kontakter", invoices: "Fakturaer", products: "Produkter", "inbox-scan": "Indbakken" };
  const JOB_STATES = { completed: ["Gennemført", "tone-done"], failed: ["Fejlede", "tone-danger"], running: ["Kører", "tone-lead"], pending: ["Venter", "tone-lead"] };

  section.classList.add("module-integrations");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll approvals-page integrations-page">
      <div class="approvals-band integrations-band">
        <div class="approvals-head">
          <div class="approvals-head-text">
            <h1 class="approvals-title">Integrationer</h1>
            <p class="approvals-subtitle integrations-subtitle">ABSALO bruger de værktøjer, I allerede har.</p>
          </div>
          <div class="integrations-filters" role="tablist" aria-label="Filtrér integrationer"></div>
        </div>
      </div>
      <div class="approvals-body integrations-body" aria-live="polite"></div>
    </div>
    <dialog class="integration-dialog" aria-labelledby="integration-dialog-title"></dialog>`;
  const subtitle = section.querySelector(".integrations-subtitle");
  const filtersBox = section.querySelector(".integrations-filters");
  const body = section.querySelector(".integrations-body");
  const dialog = section.querySelector(".integration-dialog");

  // data: serverens svar. filter: den valgte fane. runs: "Synkronisér nu" pr. integration ({ running } / { result } / { error }).
  const state = { data: null, filter: "all", runs: {}, loading: false };

  const number = new Intl.NumberFormat("da-DK");
  const clock = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  const dayMonth = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });

  async function request(url, options = {}) {
    const res = await fetch(url, options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  // "lige nu", "14 min siden", "3 timer siden", "i går", ellers datoen.
  function relative(iso) {
    const date = new Date(iso);
    const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
    if (minutes < 1) return "lige nu";
    if (minutes < 60) return `${minutes} min siden`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${hours === 1 ? "time" : "timer"} siden`;
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return "i går";
    return dayMonth.format(date);
  }
  const stamp = (iso) => `${dayMonth.format(new Date(iso))} ${clock.format(new Date(iso))}`;

  // ---------- Kort ----------

  function logo(connector) {
    const tile = el("span", "integration-logo");
    tile.setAttribute("aria-hidden", "true");
    const key = LOGOS[connector.id];
    if (key && typeof connectorIcon === "function") tile.append(connectorIcon(key, 22));
    else {
      tile.classList.add("initials");
      tile.textContent = connector.name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2);
    }
    return tile;
  }

  function badge(connector) {
    const [label, cls] = BADGES[connector.status === "active" ? "active" : connector.badge] ?? BADGES.forslag;
    return el("span", `integration-badge ${cls}`, label);
  }

  function statusLine(connector) {
    if (connector.status !== "active") return null;
    const line = el("p", `integration-status${connector.lastSyncFailed ? " warning" : ""}`);
    line.append(el("span", "integration-dot"));
    const parts = [];
    if (connector.sync) {
      parts.push(connector.lastSync ? `Synkroniseret ${relative(connector.lastSync)}` : "Ikke synkroniseret endnu");
      if (connector.recordCount !== null) parts.push(`${number.format(connector.recordCount)} ${connector.recordCount === 1 ? "post" : "poster"}`);
      if (connector.lastSyncFailed) parts.push("seneste kørsel fejlede");
    } else if (connector.id === "bbr") parts.push("Offentligt register · kræver ingen opsætning");
    else parts.push("Tilsluttet · læses direkte, når agenterne bruger det");
    line.append(parts.join(" · "));
    return line;
  }

  // Den eksisterende opsætning: OAuth-adressen, e-conomic-dialogen eller Indstillinger → Forbindelser.
  function startConnect(connector, status) {
    const flow = connector.connect;
    if (!flow) {
      status.textContent = `Opsætning af ${connector.name} kommer snart.`;
      status.hidden = false;
      return;
    }
    if (flow.kind === "url") window.location.href = flow.href;
    else if (flow.kind === "economic-dialog" && typeof window.openEconomicDialog === "function") window.openEconomicDialog();
    else window.location.href = "/settings#connections";
  }

  async function syncNow(connector) {
    state.runs[connector.id] = { running: true };
    render();
    try {
      const data = await request(`/api/integrations/${encodeURIComponent(connector.id)}/sync`, { method: "POST" });
      state.runs[connector.id] = { result: `Færdig — ${data.summary}` };
    } catch (err) {
      state.runs[connector.id] = { error: err.message || "Synkroniseringen fejlede." };
    }
    await load();
  }

  function syncButton(connector) {
    const run = state.runs[connector.id];
    const button = el("button", "button secondary small");
    button.type = "button";
    button.disabled = Boolean(run?.running);
    button.append(icon(run?.running ? "loader-2" : "refresh-cw", run?.running ? "spin" : ""), run?.running ? "Synkroniserer…" : "Synkronisér nu");
    button.addEventListener("click", () => syncNow(connector));
    return button;
  }

  function card(connector) {
    const item = el("li", `integration-card${connector.status === "active" ? " active" : ""}`);
    item.dataset.id = connector.id;
    const head = el("div", "integration-head");
    const title = el("div", "integration-title");
    title.append(el("strong", "integration-name", connector.name));
    if (connector.account && connector.status === "active") title.append(el("span", "integration-account", connector.account));
    head.append(logo(connector), title, badge(connector));

    item.append(head, el("p", "integration-description", connector.description));
    if (connector.usedByNames.length) item.append(el("p", "integration-used", `Bruges af ${connector.usedByNames.join(", ")}`));
    const status = statusLine(connector);
    if (status) item.append(status);

    const run = state.runs[connector.id];
    const note = el("p", `integration-note${run?.error ? " error" : ""}`);
    note.setAttribute("role", "status");
    note.hidden = !run || run.running;
    if (run && !run.running) note.textContent = run.error || run.result;

    const actions = el("div", "integration-actions");
    if (connector.status === "active") {
      const manage = el("button", "button secondary small", "Administrér");
      manage.type = "button";
      manage.addEventListener("click", () => openDetail(connector));
      actions.append(manage);
      if (connector.sync) actions.append(syncButton(connector));
    } else {
      const connect = el("button", "button small integration-connect", "Tilslut");
      connect.type = "button";
      // Forslag kan trykkes på og siger, at opsætningen kommer; systemer, organisationen ikke har slået til, kan ikke.
      const blocked = connector.badge === "planlagt" && !connector.canConnect;
      connect.disabled = blocked;
      if (blocked && connector.unavailableReason) connect.title = connector.unavailableReason;
      connect.addEventListener("click", () => startConnect(connector, note));
      actions.append(connect);
      if (blocked && connector.unavailableReason) actions.append(el("span", "integration-muted", connector.unavailableReason));
    }
    item.append(actions, note);
    return item;
  }

  // ---------- Administrér ----------

  async function openDetail(connector) {
    dialog.replaceChildren(dialogHead(connector.name), el("div", "integration-dialog-body", ""));
    dialog.querySelector(".integration-dialog-body").append(...UiHelpers.skeletons(2));
    if (!dialog.open) dialog.showModal();
    renderIcons();
    try {
      renderDetail(await request(`/api/integrations/${encodeURIComponent(connector.id)}`));
    } catch (err) {
      dialog.querySelector(".integration-dialog-body").replaceChildren(el("p", "integration-note error", err.message));
    }
  }

  function dialogHead(title) {
    const head = el("div", "integration-dialog-head");
    const h = el("h2", "", title);
    h.id = "integration-dialog-title";
    const close = el("button", "icon-button");
    close.type = "button";
    close.setAttribute("aria-label", "Luk");
    close.append(icon("x"));
    close.addEventListener("click", () => dialog.close());
    head.append(h, close);
    return head;
  }

  function renderDetail(detail) {
    const content = el("div", "integration-dialog-body");
    const facts = el("dl", "integration-facts");
    const fact = (term, value) => {
      if (!value) return;
      facts.append(el("dt", "", term), el("dd", "", value));
    };
    fact("Konto", detail.account);
    fact("Forbundet af", detail.connectedBy.length ? detail.connectedBy.join(", ") : null);
    fact("Seneste synkronisering", detail.lastSync ? `${stamp(detail.lastSync)}${detail.lastSyncFailed ? " (seneste kørsel fejlede)" : ""}` : detail.sync ? "Ikke synkroniseret endnu" : "Læses direkte; synkroniseres ikke");
    if (detail.recordCount !== null) fact("Poster i ABSALO", number.format(detail.recordCount));
    content.append(facts);

    const agents = el("section", "integration-dialog-section");
    agents.append(el("h3", "", "Agenter, der bruger den"));
    if (detail.usedBy.length) {
      const list = el("div", "integration-agent-links");
      detail.usedBy.forEach((slug, i) => {
        const link = el("a", "agent-chip", detail.usedByNames[i]);
        link.href = `#agents/${encodeURIComponent(slug)}`;
        link.addEventListener("click", () => dialog.close());
        list.append(link);
      });
      agents.append(list);
    } else agents.append(el("p", "integration-muted", "Ingen agenter endnu. Chat kan bruge den, når du spørger."));
    content.append(agents);

    if (detail.sync) {
      const history = el("section", "integration-dialog-section");
      history.append(el("h3", "", "Synkroniseringer"));
      if (detail.history.length) {
        const list = el("ul", "integration-history");
        for (const job of detail.history) {
          const row = el("li");
          const [label, tone] = JOB_STATES[job.status] ?? JOB_STATES.completed;
          row.append(el("time", "", stamp(job.at)), el("span", "", ENTITY_NAMES[job.entity] ?? job.entity), el("span", "integration-muted", job.status === "completed" ? `${number.format(job.records)} poster` : job.error || ""), el("span", `status-pill ${tone}`, label));
          list.append(row);
        }
        history.append(list);
      } else history.append(el("p", "integration-muted", "Ingen synkroniseringer endnu."));
      content.append(history);
    }

    const foot = el("div", "integration-dialog-foot");
    const settings = el("a", "link", "Afbryd eller skift konto under Indstillinger →");
    settings.href = "/settings#connections";
    foot.append(settings);
    if (detail.sync) {
      const button = syncButton(detail);
      button.addEventListener("click", () => dialog.close());
      foot.append(button);
    }
    content.append(foot);
    dialog.replaceChildren(dialogHead(detail.name), content);
    renderIcons();
  }

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  // ---------- Siden ----------

  function filtered(connectors) {
    if (state.filter === "active") return connectors.filter((c) => c.status === "active");
    if (state.filter === "planned") return connectors.filter((c) => c.badge === "planlagt");
    return connectors;
  }

  function renderFilters() {
    const summary = state.data?.summary;
    filtersBox.replaceChildren(
      ...FILTERS.map(([key, label]) => {
        const tab = el("a", "integrations-filter", key === "active" && summary ? `${label} (${summary.active})` : label);
        tab.href = key === "all" ? "#integrations" : `#integrations/${key}`;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", String(state.filter === key));
        return tab;
      }),
    );
  }

  function render() {
    renderFilters();
    const data = state.data;
    if (!data) return;
    const active = data.summary.active;
    subtitle.textContent = `${active} ${active === 1 ? "tilsluttet system" : "tilsluttede systemer"}. ABSALO bruger de værktøjer, I allerede har.`;

    const parts = [];
    if (active === 0) {
      parts.push(
        emptyState({
          icon: "plug",
          title: "Ingen integrationer er tilsluttet endnu",
          text: "Tilslut jeres første system for at komme i gang.",
          action: {
            label: "Tilslut et system",
            icon: "arrow-down",
            onClick: () => {
              // Tilslut-knapperne står under Alle.
              if (state.filter !== "all") {
                state.filter = "all";
                history.replaceState(null, "", "#integrations");
                render();
              }
              const first = body.querySelector(".integration-connect:not(:disabled)");
              first?.scrollIntoView({ behavior: "smooth", block: "center" });
              first?.focus({ preventScroll: true });
            },
          },
        }),
      );
    }
    let shown = 0;
    for (const category of data.categories) {
      const connectors = filtered(category.connectors);
      if (!connectors.length) continue;
      shown += connectors.length;
      const group = el("section", "integration-category");
      const heading = el("h2", "integration-category-title", category.name);
      heading.id = `integrations-${category.slug}`;
      group.setAttribute("aria-labelledby", heading.id);
      const list = el("ul", "integration-grid");
      for (const connector of connectors) list.append(card(connector));
      group.append(heading, list);
      parts.push(group);
    }
    if (!shown && state.filter !== "all" && !(state.filter === "active" && active === 0)) {
      parts.push(emptyState({ compact: true, icon: "filter", title: "Ingen integrationer i dette filter", text: "Vælg Alle for at se alle integrationer." }));
    }
    body.replaceChildren(...parts);
    renderIcons();
  }

  function renderError(message) {
    body.replaceChildren(emptyState({ icon: "triangle-alert", title: "Integrationerne kunne ikke hentes", text: message, action: { label: "Prøv igen", icon: "rotate-cw", onClick: load } }));
    renderIcons();
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    if (!state.data) body.replaceChildren(...UiHelpers.skeletons(4));
    try {
      state.data = await request("/api/integrations");
      render();
    } catch (err) {
      if (state.data) render();
      else renderError(err.message);
    } finally {
      state.loading = false;
    }
  }

  function parseFilter() {
    const [module, filter] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "integrations") return null;
    return FILTERS.some(([key]) => key === filter) ? filter : "all";
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "integrations") return;
    document.title = `Integrationer · ${APP_NAME}`;
    state.filter = parseFilter() ?? "all";
    load();
  });
  window.addEventListener("hashchange", () => {
    if (platformNav.current() !== "integrations") return;
    state.filter = parseFilter() ?? "all";
    render();
  });
  // En ny forbindelse (e-conomic-dialogen i chat-core.js) opdaterer kortene.
  document.addEventListener("connectionschange", () => {
    if (state.data) load();
  });

  renderFilters();
}
