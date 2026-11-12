// Projekter-modulet: organisationens aktive projekter fra /api/projects-page/list i faserne Ordre → Udførelse → Aflevering →
// Garantiperiode som kort eller liste. Detaljesiden (#projects/<id>/<fane>) ligger i project-detail.js.
// navigation.js kalder initProjects(section) første gang modulet vises. ProjectUi bruges også af reports.js.

const ProjectUi = (() => {
  const STATUS_NAMES = { ny: "Ny", tilbud_sendt: "Tilbud sendt", accepteret: "Accepteret", i_gang: "I gang", afsluttet: "Afsluttet", annulleret: "Tabt" };
  const GROUP_NAMES = { ny: "Ny", i_gang: "Igangværende", afsluttet: "Afsluttet", annulleret: "Tabt" };
  const QUOTE_STATUS_NAMES = { udkast: "Udkast", sendt: "Sendt", accepteret: "Accepteret", afvist: "Afvist" };
  const INVOICE_STATUS_NAMES = { paid: "Betalt", overdue: "Forfalden", sent: "Sendt", draft: "Kladde" };
  const SOURCE_NAMES = { dinero: "Dinero", economic: "e-conomic" };

  const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const numberFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
  const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });

  const dkk = (value) => (typeof value === "number" ? `${amountFormat.format(value)} kr.` : "–");
  const number = (value, unit = "") => (typeof value === "number" ? `${numberFormat.format(value)}${unit}` : "–");
  // YYYY-MM-DD (deadline) som lokal dato; ISO-tidsstempler som de er.
  const date = (value) => (value ? dateFormat.format(new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value)).replace(/([a-zæøå])\./, "$1") : "–");
  const percent = (value) => (typeof value === "number" ? `${value > 0 ? "+" : ""}${numberFormat.format(value)} %` : "–");

  // Faktisk mod estimeret: over 10 % rød, op til 10 % gul, på eller under estimatet grøn; uden faktiske tal neutral.
  function deviationClass(pct) {
    if (typeof pct !== "number") return "";
    if (pct > 10) return "over";
    if (pct > 0) return "near";
    return "under";
  }

  return {
    STATUS_NAMES,
    GROUP_NAMES,
    statusName: (s) => STATUS_NAMES[s] || s || "",
    quoteStatusName: (s) => QUOTE_STATUS_NAMES[s] || s || "",
    invoiceStatusName: (s) => INVOICE_STATUS_NAMES[s] || s || "",
    sourceName: (s) => SOURCE_NAMES[s] || s || "",
    dkk,
    number,
    date,
    percent,
    deviationClass,
  };
})();

function initProjects(section) {
  const { el, icon, emptyState } = UiHelpers;

  // Topbaren har kun menuknappen (mobil) som på Godkendelser; oversigtens overskrift står i det hvide bånd øverst.
  section.classList.add("module-projects");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll" id="projects-scroll"></div>`;
  const scroll = section.querySelector("#projects-scroll");


  // ---------- Oversigt: aktive projekter i faserne Ordre → Udførelse → Aflevering → Garantiperiode ----------
  // Data fra /api/projects-page/list (api/projects-page.ts), som filtrerer og sorterer; fanerne følger Godkendelser.

  const PHASE_TABS = [
    { key: "all", label: "Alle" },
    { key: "ordre", label: "Ordre" },
    { key: "udforelse", label: "Udførelse" },
    { key: "aflevering", label: "Aflevering" },
    { key: "garantiperiode", label: "Garantiperiode" },
  ];
  const PHASE_NAMES = Object.fromEntries(PHASE_TABS.slice(1).map((t) => [t.key, t.label]));
  const PHASE_STATUS = {
    on_track: { label: "På sporet", tone: "done" },
    watch: { label: "Hold øje", tone: "active" },
    at_risk: { label: "I risiko", tone: "danger" },
  };
  const SORTS = [
    ["name", "Navn"],
    ["phase", "Fase"],
    ["budget", "Budgetforbrug"],
    ["progress", "Fremdrift"],
  ];
  const LAYOUT_KEY = "projects:layout";
  const savedLayout = (() => {
    try {
      return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "cards";
    } catch {
      return "cards";
    }
  })();
  const state = { projects: null, counts: null, error: null, phase: "all", sort: "name", direction: "asc", layout: savedLayout };
  let listView = null;
  let requestId = 0;

  // ----- Formatering -----

  const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const millionFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 1 });
  const monthFormat = new Intl.DateTimeFormat("da-DK", { month: "short", year: "numeric" });
  // 3.000.000 → "3 mio.", 186.400 → "186.400".
  const compactAmount = (value) => (Math.abs(value) >= 1_000_000 ? `${millionFormat.format(value / 1_000_000)} mio.` : amountFormat.format(value));
  // "2026-03" → "Mar 2026".
  const monthName = (value) => {
    if (!value) return "";
    const text = monthFormat.format(new Date(`${value.slice(0, 7)}-15T12:00:00`)).replace(".", "");
    return text.charAt(0).toUpperCase() + text.slice(1);
  };
  const budgetText = (p) => (p.budgetTotal ? `kr ${compactAmount(p.budgetSpent)} / ${compactAmount(p.budgetTotal)}` : "Intet budget");
  const budgetRatio = (p) => (p.budgetTotal ? p.budgetSpent / p.budgetTotal : null);
  // Grøn under 80 %, gul 80–100 %, rød over budgettet.
  const budgetTone = (ratio) => (ratio === null ? "" : ratio > 1 ? "danger" : ratio >= 0.8 ? "active" : "done");
  const nameLine = (p) => [p.name, p.type].filter(Boolean).join(" · ");
  const clientLine = (p) => [p.client || "Ingen kunde", PHASE_NAMES[p.phase]].join(" · ");
  function periodText(p) {
    if (p.phase === "garantiperiode" && p.warrantyEndDate) return `Garanti til ${monthName(p.warrantyEndDate)}`;
    return p.endDate ? `${monthName(p.startDate)} – ${monthName(p.endDate)}` : `Fra ${monthName(p.startDate)}`;
  }
  const projectHref = (p) => `#projects/${encodeURIComponent(p.slug)}`;

  // ----- Byggesten -----

  function statusBadge(status) {
    const def = PHASE_STATUS[status] || PHASE_STATUS.on_track;
    const pill = el("span", `status-pill phase-status tone-${def.tone}`);
    pill.append(el("span", "status-dot"), def.label);
    return pill;
  }

  // Afrundet bjælke med baggrundsspor; bredden højst 100 %.
  function bar(ratio, tone, label) {
    const track = el("span", `progress-track${tone ? ` tone-${tone}` : ""}`);
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", label);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    if (ratio !== null) track.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    const fill = el("span", "progress-fill");
    fill.style.width = `${Math.max(0, Math.min(1, ratio ?? 0)) * 100}%`;
    track.append(fill);
    return track;
  }

  function metric(label, value, ratio, tone) {
    const box = el("div", "phase-metric");
    const head = el("div", "phase-metric-head");
    head.append(el("span", "phase-metric-label", label), el("span", "phase-metric-value", value));
    box.append(head, bar(ratio, tone, label));
    return box;
  }

  function manager(p) {
    const box = el("span", "phase-manager");
    if (p.manager) {
      box.append(el("span", "avatar", p.manager.initials), el("span", "phase-manager-name", p.manager.name));
    } else {
      const avatar = el("span", "avatar empty");
      avatar.append(icon("user"));
      box.append(avatar, el("span", "phase-manager-name muted", "Ingen projektleder"));
    }
    return box;
  }

  // ----- Kort -----

  function phaseCard(p, index) {
    const item = el("li", "project-card phase-card fade-in");
    // Kortene toner ind efter hinanden, men højst et halvt sekund i alt.
    item.style.setProperty("--delay", `${Math.min(index, 10) * 40}ms`);
    const link = el("a", "project-card-link");
    link.href = projectHref(p);
    const top = el("div", "phase-card-top");
    top.append(el("span", "phase-card-number", p.number || ""), statusBadge(p.status));
    const titles = el("div", "phase-card-titles");
    titles.append(el("p", "phase-card-name", nameLine(p)), el("p", "phase-card-client", clientLine(p)));
    const ratio = budgetRatio(p);
    const progress = metric("Fremdrift", p.progress === null ? "–" : `${p.progress} %`, p.progress === null ? null : p.progress / 100, "lead");
    const budget = metric("Budget brugt", budgetText(p), ratio, budgetTone(ratio));
    const foot = el("div", "phase-card-foot");
    foot.append(manager(p), el("span", "phase-card-period", periodText(p)));
    link.append(top, titles, progress, budget, foot);
    item.append(link);
    return item;
  }

  // ----- Liste -----

  function listTable(projects) {
    const wrap = el("div", "project-table-wrap");
    const table = el("table", "project-table phase-table");
    const headRow = el("tr");
    ["Projekt", "Kunde", "Fase", "Fremdrift", "Budget", "Status", "Leder", "Periode"].forEach((label) => headRow.append(el("th", "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const p of projects) {
      const tr = el("tr");
      const name = el("td", "title-cell");
      const link = el("a", "", nameLine(p));
      link.href = projectHref(p);
      name.append(link);
      if (p.number) name.append(el("span", "phase-table-number", p.number));
      const progress = el("td", "phase-table-metric");
      progress.append(el("span", "", p.progress === null ? "–" : `${p.progress} %`), bar(p.progress === null ? null : p.progress / 100, "lead", "Fremdrift"));
      const ratio = budgetRatio(p);
      const budget = el("td", "phase-table-metric");
      budget.append(el("span", "", budgetText(p)), bar(ratio, budgetTone(ratio), "Budget brugt"));
      const status = el("td");
      status.append(statusBadge(p.status));
      const lead = el("td");
      lead.append(manager(p));
      tr.append(name, el("td", "", p.client || "–"), el("td", "", PHASE_NAMES[p.phase]), progress, budget, status, lead, el("td", "", periodText(p)));
      // Hele rækken kan klikkes; linket i første celle er det, tastatur og skærmlæsere bruger.
      tr.addEventListener("click", (event) => {
        if (!event.target.closest("a")) window.location.hash = projectHref(p);
      });
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  // ----- Overskrift, faner og værktøjslinje (bygges én gang) -----

  function buildListView() {
    const page = el("section", "approvals-list-view");
    page.innerHTML = `
      <div class="approvals-band">
        <div class="approvals-head">
          <div class="approvals-head-text">
            <h1 class="approvals-title">Projekter</h1>
            <p class="approvals-subtitle" id="projects-subtitle">&nbsp;</p>
          </div>
        </div>
        <div class="approvals-tabbar"><div class="approvals-tabs" role="tablist" aria-label="Faser"></div></div>
      </div>
      <div class="approvals-body">
        <div class="projects-toolbar phase-toolbar"></div>
        <div class="approvals-panel" role="tabpanel" id="projects-panel"></div>
      </div>`;
    const head = page.querySelector(".approvals-head");
    const create = el("button", "button");
    create.type = "button";
    create.disabled = true;
    create.title = "Kommer snart";
    create.append(icon("plus"), "Nyt projekt");
    head.append(create);

    // Fanerne opdateres på stedet, så understregningen og badget kan glide over i den nye fane (som på Godkendelser).
    const tabsBox = page.querySelector(".approvals-tabs");
    const tabs = new Map(
      PHASE_TABS.map(({ key, label }) => {
        const tab = el("button", "approvals-tab");
        tab.type = "button";
        tab.id = `projects-tab-${key}`;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", "projects-panel");
        const badge = el("span", "approvals-tab-count");
        tab.append(label, badge);
        tab.addEventListener("click", () => selectPhase(key));
        tabsBox.append(tab);
        return [key, { tab, badge }];
      }),
    );
    // Piletasterne flytter mellem fanerne.
    tabsBox.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const index = PHASE_TABS.findIndex((t) => t.key === state.phase);
      const next = PHASE_TABS[(index + (event.key === "ArrowRight" ? 1 : -1) + PHASE_TABS.length) % PHASE_TABS.length];
      selectPhase(next.key);
      tabs.get(next.key)?.tab.focus();
    });

    const toolbar = page.querySelector(".phase-toolbar");
    const sorting = el("div", "phase-sort");
    const select = el("select", "phase-sort-select");
    select.setAttribute("aria-label", "Sortér efter");
    for (const [value, label] of SORTS) {
      const option = el("option", "", label);
      option.value = value;
      select.append(option);
    }
    select.value = state.sort;
    select.addEventListener("change", () => {
      state.sort = select.value;
      loadProjects();
    });
    const direction = el("button", "icon-button phase-sort-direction");
    direction.type = "button";
    direction.addEventListener("click", () => {
      state.direction = state.direction === "asc" ? "desc" : "asc";
      syncDirection();
      loadProjects();
    });
    const syncDirection = () => {
      const asc = state.direction === "asc";
      direction.replaceChildren(icon(asc ? "arrow-up" : "arrow-down"));
      direction.setAttribute("aria-label", asc ? "Stigende, skift til faldende" : "Faldende, skift til stigende");
      direction.title = asc ? "Stigende" : "Faldende";
      renderIcons();
    };
    syncDirection();
    sorting.append(select, direction);

    const toggle = el("div", "view-toggle");
    toggle.setAttribute("role", "group");
    toggle.setAttribute("aria-label", "Visning");
    const buttons = [
      ["cards", "layout-grid", "Kort"],
      ["list", "list", "Liste"],
    ].map(([layout, iconName, label]) => {
      const button = el("button", "view-toggle-button");
      button.type = "button";
      button.dataset.layout = layout;
      button.append(icon(iconName), label);
      button.addEventListener("click", () => {
        state.layout = layout;
        try {
          localStorage.setItem(LAYOUT_KEY, layout);
        } catch {
          // Uden storage huskes valget bare ikke.
        }
        syncToggle();
        renderPanel();
      });
      return button;
    });
    const syncToggle = () => buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.layout === state.layout)));
    syncToggle();
    toggle.append(...buttons);
    toolbar.append(sorting, toggle);

    listView = { page, tabs, toolbar, subtitle: page.querySelector("#projects-subtitle"), panel: page.querySelector("#projects-panel") };
  }

  function selectPhase(key) {
    if (key === state.phase) return;
    state.phase = key;
    renderTabs();
    loadProjects();
  }

  function renderTabs() {
    for (const [key, { tab, badge }] of listView.tabs) {
      const selected = state.phase === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const count = state.counts?.[key];
      badge.textContent = typeof count === "number" ? String(count) : "";
      badge.hidden = typeof count !== "number";
      badge.setAttribute("aria-label", `${count ?? 0} projekter`);
    }
    listView.panel.setAttribute("aria-labelledby", `projects-tab-${state.phase}`);
    const total = state.counts?.all;
    listView.subtitle.textContent =
      typeof total === "number" ? `${total} ${total === 1 ? "projekt" : "projekter"} · status ud fra budget, tid og risiko` : "Status ud fra budget, tid og risiko";
  }

  // Pladsholder, mens data hentes; detaljevisningen bruger den med sine egne klasser.
  function skeletonCard(className, tag = "div") {
    const card = el(tag, `${className} skeleton-card`);
    card.setAttribute("aria-hidden", "true");
    card.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line"));
    return card;
  }

  function renderPanel() {
    const panel = listView.panel;
    listView.toolbar.hidden = false;
    if (state.error) {
      panel.removeAttribute("aria-busy");
      panel.replaceChildren(emptyState({ icon: "triangle-alert", title: "Projekterne kunne ikke hentes", text: state.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: loadProjects } }));
      return renderIcons();
    }
    if (!state.projects) {
      panel.setAttribute("aria-busy", "true");
      const grid = el("ul", "phase-grid");
      grid.append(...[1, 2, 3].map(() => skeletonCard("project-card phase-card", "li")));
      return panel.replaceChildren(grid);
    }
    panel.removeAttribute("aria-busy");
    if (!state.counts?.all) {
      // Ingen aktive projekter: forklaring og vej til Integrationer.
      listView.toolbar.hidden = true;
      const empty = emptyState({ icon: "folder-kanban", title: "Ingen projekter endnu", text: "Projekter oprettes automatisk, når et tilbud vindes og synkroniseres fra ordrestyringssystemet." });
      const link = el("a", "link phase-empty-link", "Tilslut dit ordrestyringssystem under Integrationer →");
      link.href = "#integrations";
      empty.append(link);
      panel.replaceChildren(empty);
      return renderIcons();
    }
    if (!state.projects.length) {
      panel.replaceChildren(el("p", "project-column-empty", `Ingen projekter i fasen ${PHASE_NAMES[state.phase] ?? ""}.`));
      return;
    }
    if (state.layout === "list") {
      panel.replaceChildren(listTable(state.projects));
    } else {
      const grid = el("ul", "phase-grid");
      grid.append(...state.projects.map((p, i) => phaseCard(p, i)));
      panel.replaceChildren(grid);
    }
    renderIcons();
  }

  async function loadProjects() {
    // Kun det seneste svar vises, hvis man skifter fane eller sortering hurtigt.
    const id = ++requestId;
    const params = new URLSearchParams({ phase: state.phase, sort: state.sort, direction: state.direction });
    try {
      const res = await fetch(`/api/projects-page/list?${params}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projekterne kunne ikke hentes (${res.status}).`);
      if (id !== requestId) return;
      state.projects = data.projects ?? [];
      state.counts = data.counts ?? null;
      state.error = null;
    } catch (err) {
      if (id !== requestId) return;
      console.warn("Projekter kunne ikke hentes:", err);
      state.error = err.message || "Projekterne kunne ikke hentes.";
    }
    if (currentId() === null && listView) {
      renderTabs();
      renderPanel();
    }
  }

  function renderList() {
    if (!listView) buildListView();
    scroll.className = "module-scroll approvals-page";
    scroll.replaceChildren(listView.page);
    renderTabs();
    renderPanel();
    renderIcons();
  }

  // ---------- Routing inden for modulet: #projects, #projects/<id> eller #projects/<id>/<fane> ----------

  // Detaljesiden ligger i project-detail.js.
  let detail = null;

  function currentId() {
    const [module, id] = window.location.hash.replace(/^#/, "").split("/");
    return module === "projects" && id ? decodeURIComponent(id) : null;
  }

  function route() {
    const [module, , tab] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "projects") return;
    const id = currentId();
    if (id) {
      scroll.className = "module-scroll projects";
      detail ??= initProjectDetail(scroll);
      // Et fanebyt på samme projekt beholder scrollpositionen; et nyt projekt starter øverst.
      if (!detail.show(id, tab ? decodeURIComponent(tab) : "overblik")) return;
    } else {
      renderList();
      document.title = `Projekter · ${APP_NAME}`;
      // Tallene opdateres, når man vender tilbage fra et projekt eller fra chatten.
      loadProjects();
    }
    scroll.scrollTop = 0;
  }

  // Modulet nås altid via et hash-link (#projects, #projects/<id>), så hashchange dækker både skift hertil og inden for modulet.
  // Lytteren tilføjes under navigationens egen hashchange-håndtering og fyrer derfor ikke for det første skift; det klarer route() her.
  window.addEventListener("hashchange", route);
  route();
}
