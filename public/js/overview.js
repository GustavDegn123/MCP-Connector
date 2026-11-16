// Overblik-modulet (#overview): økonomi og tilbud samlet ét sted for den valgte periode (Uge, Måned, Kvartal, 6 eller 12
// måneder), evt. filtreret på afdeling og leder (valgmulighederne fra GET /api/overview/filters; et filter uden
// valgmuligheder skjules). Økonomi-fanen viser indsigter (GET /api/overview/insights) og nøgletal, grafer og tabeller
// (GET /api/overview/economy); Tilbud-fanen nøgletal og pipelinen som tavle eller liste (GET /api/overview/quotes).
// Periode, afdeling og leder sendes som query-parametre til alle tre.
// Alle sektioner har en tom tilstand, når data mangler (fx intet tilkoblet regnskabssystem). Navne og tekster fra
// systemerne er upålidelig data og sættes kun som tekst.
// navigation.js kalder initOverview(section) første gang modulet vises; data hentes igen ved hvert besøg.

const OVERVIEW_PERIODS = [
  ["week", "Uge"],
  ["month", "Måned"],
  ["quarter", "Kvartal"],
  ["6m", "6 måneder"],
  ["12m", "12 måneder"],
];
const OVERVIEW_TABS = [
  ["economy", "Økonomi"],
  ["quotes", "Tilbud"],
];
const OVERVIEW_PERIOD_KEY = "overview:period";

function initOverview(section) {
  const { el, icon, emptyState, renderSourceIcon } = UiHelpers;

  async function request(url) {
    const res = await fetch(url);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Data kunne ikke hentes (${res.status}).`);
    return data;
  }

  section.classList.add("module-overview");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll approvals-page">
      <div class="approvals-band">
        <div class="approvals-head">
          <div class="approvals-head-text">
            <h1 class="approvals-title">Overblik</h1>
            <p class="approvals-subtitle">Dine tal og tilbud samlet ét sted</p>
          </div>
        </div>
        <div class="overview-filters">
          <div class="view-toggle" role="group" aria-label="Periode"></div>
          <div class="overview-selects"></div>
        </div>
        <div class="approvals-tabbar"><div class="approvals-tabs" role="tablist" aria-label="Overblik"></div></div>
      </div>
      <div class="approvals-body">
        <section class="overview-panel" id="overview-panel-economy" role="tabpanel" aria-labelledby="overview-tab-economy"></section>
        <section class="overview-panel" id="overview-panel-quotes" role="tabpanel" aria-labelledby="overview-tab-quotes" hidden></section>
      </div>
    </div>`;
  const periodsBox = section.querySelector(".overview-filters .view-toggle");
  const selectsBox = section.querySelector(".overview-selects");
  const tabsBox = section.querySelector(".approvals-tabs");
  const panels = { economy: section.querySelector("#overview-panel-economy"), quotes: section.querySelector("#overview-panel-quotes") };

  const storedPeriod = (() => {
    try {
      return localStorage.getItem(OVERVIEW_PERIOD_KEY);
    } catch {
      return null;
    }
  })();
  // data: svarene pr. periode, så et skift frem og tilbage ikke henter igen. quoteView: tavle eller liste.
  const state = {
    period: OVERVIEW_PERIODS.some(([key]) => key === storedPeriod) ? storedPeriod : "12m",
    tab: "economy",
    data: { economy: {}, insights: {}, quotes: {} },
    // Afdeling og leder (navne fra /api/overview/filters); options er null, til de er hentet.
    filter: { department: null, leader: null },
    options: null,
    quoteView: "board",
    quoteSearch: "",
    dueSoonOnly: false,
  };

  // ---------- Formatering ----------

  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat("da-DK", { notation: "compact", maximumFractionDigits: 1 });
  const decimal = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 1 });
  const monthFormat = new Intl.DateTimeFormat("da-DK", { month: "short" });
  const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
  const kr = (amount) => `${money.format(amount)} kr.`;
  const todayIso = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Copenhagen" }).format(new Date());
  const daysUntil = (day) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${todayIso()}T00:00:00Z`)) / 86_400_000);

  function button(label, className, iconName) {
    const b = el("button", className);
    b.type = "button";
    if (iconName) b.append(icon(iconName));
    if (label) b.append(label);
    return b;
  }

  function askInChat(prompt) {
    ChatApp.draftInChat(prompt);
  }

  // ---------- Periode og faner ----------

  for (const [key, label] of OVERVIEW_PERIODS) {
    const b = button(label, "view-toggle-button");
    b.dataset.period = key;
    b.addEventListener("click", () => {
      if (state.period === key) return;
      state.period = key;
      try {
        localStorage.setItem(OVERVIEW_PERIOD_KEY, key);
      } catch {
        // Kun en bekvemmelighed; perioden virker uden.
      }
      renderPeriods();
      load();
    });
    periodsBox.append(b);
  }

  function renderPeriods() {
    for (const b of periodsBox.children) b.setAttribute("aria-pressed", String(b.dataset.period === state.period));
  }

  // ---------- Afdeling og leder ----------
  // En pill-knap med chevron, der åbner en liste. Valgt: "Afdeling: Tag"; ellers "Alle afdelinger".

  const FILTERS = [
    { key: "department", all: "Alle afdelinger", prefix: "Afdeling", list: "departments" },
    { key: "leader", all: "Alle ledere", prefix: "Leder", list: "leaders" },
  ];
  let openMenu = null;

  function closeMenu({ focus = false } = {}) {
    if (!openMenu) return;
    const { trigger, menu } = openMenu;
    menu.remove();
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
    openMenu = null;
  }

  document.addEventListener("click", (event) => {
    if (openMenu && !openMenu.wrap.contains(event.target)) closeMenu();
  });

  function setFilter(key, value) {
    if (state.filter[key] === value) return;
    state.filter = { ...state.filter, [key]: value };
    renderSelects();
    load();
  }

  // Teksten i en tom menu: afdelinger og ledere findes kun på sagerne i Ordrestyring.dk og Minuba.
  const emptyMenuText = (key) =>
    `Ingen ${key === "department" ? "afdelinger" : "ledere"} i dine data endnu. De hentes fra sagerne i Ordrestyring.dk eller Minuba, når en af dem er tilkoblet.`;

  function filterSelect({ key, all, prefix, list }, options) {
    const wrap = el("div", "overview-select");
    const value = state.filter[key];
    const trigger = el("button", value ? "overview-select-button active" : "overview-select-button");
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.append(el("span", "overview-select-label", value ? `${prefix}: ${value}` : all), icon("chevron-down", "overview-select-chevron"));
    trigger.addEventListener("click", () => {
      if (openMenu?.wrap === wrap) return closeMenu();
      closeMenu();
      const menu = el("ul", "overview-menu");
      menu.setAttribute("role", "listbox");
      menu.setAttribute("aria-label", prefix);
      menu.tabIndex = -1;
      const choices = [{ value: null, label: all }, ...options.map((o) => ({ value: o.value, label: o.value, count: o.cases }))];
      const items = choices.map((choice) => {
        const item = el("li", "overview-menu-item");
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(choice.value === value));
        item.tabIndex = -1;
        item.append(el("span", "", choice.label));
        if (choice.count) item.append(el("span", "overview-menu-count", `${choice.count} ${choice.count === 1 ? "sag" : "sager"}`));
        if (choice.value === value) item.append(icon("check", "overview-menu-check"));
        item.addEventListener("click", () => {
          closeMenu({ focus: true });
          setFilter(key, choice.value);
        });
        menu.append(item);
        return item;
      });
      if (!options.length) {
        const empty = el("li", "overview-menu-empty", emptyMenuText(key));
        empty.setAttribute("role", "presentation");
        menu.append(empty);
      }
      // Pile flytter, Enter vælger, Escape og Tab lukker.
      menu.addEventListener("keydown", (event) => {
        const index = items.indexOf(document.activeElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          document.activeElement?.click();
        } else if (event.key === "Escape") {
          event.preventDefault();
          closeMenu({ focus: true });
        } else if (event.key === "Tab") closeMenu();
      });
      wrap.append(menu);
      trigger.setAttribute("aria-expanded", "true");
      openMenu = { wrap, trigger, menu };
      renderIcons();
      (items.find((i) => i.getAttribute("aria-selected") === "true") ?? items[0]).focus();
    });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" && !openMenu) {
        event.preventDefault();
        trigger.click();
      }
    });
    wrap.append(trigger);
    return wrap;
  }

  function renderSelects() {
    closeMenu();
    const nodes = [];
    for (const def of FILTERS) {
      const options = state.options?.[def.list] ?? [];
      // Filtrene vises altid; uden afdelinger eller ledere i data forklarer menuen hvorfor.
      nodes.push(filterSelect(def, options));
    }
    if (state.filter.department || state.filter.leader) {
      const reset = button("Nulstil filtre", "overview-reset", "x");
      reset.addEventListener("click", () => {
        state.filter = { department: null, leader: null };
        renderSelects();
        load();
      });
      nodes.push(reset);
    }
    selectsBox.replaceChildren(...nodes);
    selectsBox.hidden = !nodes.length;
    renderIcons();
  }

  async function loadFilters() {
    try {
      state.options = await request("/api/overview/filters");
    } catch (err) {
      console.warn("Overblikkets filtre kunne ikke hentes:", err);
      state.options = { departments: [], leaders: [] };
    }
    // Et valg, der ikke længere findes i data, nulstilles.
    let changed = false;
    for (const def of FILTERS) {
      const value = state.filter[def.key];
      if (value && !state.options[def.list].some((o) => o.value.toLocaleLowerCase("da") === value.toLocaleLowerCase("da"))) {
        state.filter = { ...state.filter, [def.key]: null };
        changed = true;
      }
    }
    renderSelects();
    return changed;
  }

  const filterActive = () => Boolean(state.filter.department || state.filter.leader);

  function noDataForFilter() {
    const box = emptyState({
      icon: "filter-x",
      title: "Ingen data for dette valg",
      text: "Prøv en anden afdeling eller leder, eller nulstil filtrene.",
      action: {
        label: "Nulstil filtre",
        icon: "rotate-ccw",
        onClick: () => {
          state.filter = { department: null, leader: null };
          renderSelects();
          load();
        },
      },
    });
    box.classList.add("overview-filter-empty");
    return box;
  }

  function filterNotice(note) {
    if (!note) return null;
    const p = el("p", "overview-notice");
    p.append(icon("filter"), note);
    return p;
  }

  const tabButtons = new Map(
    OVERVIEW_TABS.map(([key, label]) => {
      const tab = button(label, "approvals-tab");
      tab.id = `overview-tab-${key}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", `overview-panel-${key}`);
      tab.addEventListener("click", () => selectTab(key));
      tabsBox.append(tab);
      return [key, tab];
    }),
  );

  tabsBox.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const next = state.tab === "economy" ? "quotes" : "economy";
    selectTab(next);
    tabButtons.get(next).focus();
  });

  function selectTab(key) {
    state.tab = key;
    const url = new URL(window.location.href);
    url.hash = key === "economy" ? "overview" : "overview/tilbud";
    history.replaceState(null, "", url);
    renderTabs();
    load();
  }

  function renderTabs() {
    for (const [key, tab] of tabButtons) {
      const selected = key === state.tab;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[key].hidden = !selected;
    }
  }

  // ---------- Fælles byggeklodser ----------

  function sectionBox(title, className = "") {
    const box = el("section", `overview-section ${className}`.trim());
    if (title) box.append(el("h2", "overview-section-title", title));
    return box;
  }

  function placeholder(text, action) {
    const p = el("p", "overview-placeholder", text);
    if (action) {
      const link = el("a", "overview-link", action.label);
      link.href = action.href;
      p.append(" ", link);
    }
    return p;
  }

  // Udviklingen mod forrige periode: pil, tal og farve. better: "up" når højere er bedst, "down" når lavere er bedst.
  function trend(value, unit, better = "up") {
    if (value === null || value === undefined) return null;
    const node = el("span", "overview-trend");
    if (value === 0) {
      node.classList.add("flat");
      node.append("Uændret");
    } else {
      const up = value > 0;
      node.classList.add(up === (better === "up") ? "good" : "bad");
      node.append(icon(up ? "trending-up" : "trending-down"), `${up ? "+" : "−"}${decimal.format(Math.abs(value))}${unit}`);
    }
    node.title = "Mod forrige periode af samme længde";
    return node;
  }

  // spark: en sparkline (sparkline()), eller true for en tom plads af samme højde, så nøgletallene står på linje.
  function kpiCard({ label, value, trendNode, detail, source, note, spark }) {
    const card = el("article", "overview-kpi");
    card.append(el("p", "overview-kpi-label", label));
    const row = el("div", "overview-kpi-row");
    row.append(el("p", value === null ? "overview-kpi-value empty" : "overview-kpi-value", value ?? "—"));
    if (trendNode) row.append(trendNode);
    card.append(row);
    if (spark === true) {
      const empty = el("div", "overview-spark empty");
      empty.setAttribute("aria-hidden", "true");
      card.append(empty);
    } else if (spark) card.append(spark);
    if (detail) card.append(el("p", "overview-kpi-detail", detail));
    if (note) card.append(el("p", "overview-kpi-note", note));
    if (source) card.append(el("p", "overview-kpi-source", source));
    return card;
  }

  const sourceLine = (sources) => (sources?.length ? `Kilde: ${sources.join(", ")}` : null);

  function skeletonGrid(count = 4) {
    const grid = el("div", "overview-kpis");
    grid.setAttribute("aria-busy", "true");
    for (let i = 0; i < count; i += 1) {
      const card = el("div", "overview-kpi skeleton-card");
      card.setAttribute("aria-hidden", "true");
      card.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line"));
      grid.append(card);
    }
    return grid;
  }

  function errorLine(err) {
    return el("p", "overview-error", `Data kunne ikke hentes: ${err.message || err}`);
  }

  // ---------- Økonomi ----------

  const INSIGHT_ICONS = { warning: "triangle-alert", info: "info", positive: "trending-up" };

  function renderInsights(result) {
    const box = sectionBox(null, "overview-insights");
    const head = el("div", "overview-insights-head");
    head.append(icon("sparkles"), el("h2", "overview-section-title", "Indsigter"));
    box.append(head);
    if (result instanceof Error) {
      box.append(errorLine(result));
      return box;
    }
    if (!result) {
      box.append(el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line"));
      return box;
    }
    if (!result.insights.length) {
      box.append(
        result.filtered
          ? placeholder("Ingen indsigter for dette valg.")
          : result.connected
          ? placeholder("Ingen indsigter lige nu. Der er intet, der kræver din opmærksomhed.")
          : placeholder("Ingen indsigter endnu — tilslut dit ERP-system for at få anbefalinger.", { label: "Tilslut et system", href: "/settings#connections" }),
      );
      return box;
    }
    const list = el("ul", "overview-insight-list");
    for (const insight of result.insights) {
      const item = el("li", `overview-insight ${insight.tone}`);
      const mark = el("span", "overview-insight-icon");
      mark.append(icon(INSIGHT_ICONS[insight.tone] ?? "info"));
      const ask = button("Spørg i chat", "overview-insight-ask", "message-square");
      ask.addEventListener("click", () => askInChat(insight.prompt));
      item.append(mark, el("p", "overview-insight-text", insight.text), ask);
      list.append(item);
    }
    box.append(list);
    return box;
  }

  // Lille linjegraf uden akser (inline SVG, som de andre grafer på siden er bygget uden bibliotek). null under to punkter.
  const SVG_NS = "http://www.w3.org/2000/svg";
  function sparkline(values, label) {
    if (!values || values.length < 2) return null;
    const w = 120;
    const h = 32;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const points = values.map((v, i) => [(i / (values.length - 1)) * w, h - 2 - ((v - min) / span) * (h - 4)]);
    const path = points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "overview-spark");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
    const area = document.createElementNS(SVG_NS, "path");
    area.setAttribute("d", `${path} L${w} ${h} L0 ${h} Z`);
    area.setAttribute("class", "overview-spark-area");
    const line = document.createElementNS(SVG_NS, "path");
    line.setAttribute("d", path);
    line.setAttribute("class", "overview-spark-line");
    line.setAttribute("vector-effect", "non-scaling-stroke");
    const [lastX, lastY] = points.at(-1);
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", String(lastX));
    dot.setAttribute("cy", String(lastY));
    dot.setAttribute("r", "2.5");
    dot.setAttribute("class", "overview-spark-dot");
    svg.append(area, line, dot);
    return svg;
  }

  // Omsætningen har en månedsserie (economy.monthly); DB, DG og forfaldne fordringer har kun periodens og forrige periodes
  // tal, så de får en tom plads i stedet for en sparkline.
  function economyKpis(economy) {
    const grid = el("div", "overview-kpis");
    const { revenue, contribution, margin, overdue } = economy.kpis;
    const months = economy.monthly?.months ?? [];
    const revenueSpark = sparkline(
      months.map((m) => m.revenue),
      `Omsætning pr. måned: ${months.map((m) => `${monthFormat.format(new Date(`${m.month}-01T00:00:00Z`))} ${kr(m.revenue)}`).join(", ")}`,
    );
    grid.append(
      kpiCard({ label: "Omsætning", value: revenue.value === null ? null : kr(revenue.value), trendNode: trend(revenue.change, " %"), source: sourceLine(revenue.sources), note: revenue.note, spark: revenueSpark ?? true }),
      kpiCard({ label: "Dækningsbidrag (DB)", value: contribution.value === null ? null : kr(contribution.value), trendNode: trend(contribution.change, " %"), source: sourceLine(contribution.sources), note: contribution.note, spark: true }),
      kpiCard({ label: "Dækningsgrad (DG)", value: margin.value === null ? null : `${decimal.format(margin.value)} %`, trendNode: trend(margin.change, " pp"), source: sourceLine(margin.sources), note: margin.value === null ? null : margin.note, spark: true }),
      kpiCard({
        spark: true,
        label: "Forfaldne fordringer",
        value: overdue.value === null ? null : kr(overdue.value),
        detail: overdue.value === null ? null : overdue.count ? `${overdue.count} ${overdue.count === 1 ? "faktura" : "fakturaer"}${overdue.oldestDays ? `, ældste ${overdue.oldestDays} dage over forfald` : ""}` : "Ingen forfaldne fakturaer",
        source: sourceLine(overdue.sources),
        note: overdue.note,
      }),
    );
    return grid;
  }

  function monthlyChart(economy) {
    const box = sectionBox("Omsætning mod budget pr. måned", "overview-chart");
    const monthly = economy.monthly;
    if (!monthly) {
      box.append(placeholder("Ikke nok data til at vise denne graf endnu."));
      return box;
    }
    const max = Math.max(...monthly.months.map((m) => m.revenue), 1);
    const chart = el("div", "overview-bars");
    chart.setAttribute("role", "img");
    chart.setAttribute("aria-label", `Omsætning pr. måned: ${monthly.months.map((m) => `${m.month} ${kr(m.revenue)}`).join(", ")}`);
    for (const m of monthly.months) {
      const col = el("div", "overview-bar-col");
      const bar = el("div", "overview-bar");
      bar.style.height = `${Math.max((m.revenue / max) * 100, m.revenue ? 2 : 0)}%`;
      bar.title = `${monthFormat.format(new Date(`${m.month}-01T00:00:00Z`))}: ${kr(m.revenue)}`;
      const value = el("span", "overview-bar-value", m.revenue ? compact.format(m.revenue) : "");
      col.append(value, bar, el("span", "overview-bar-label", monthFormat.format(new Date(`${m.month}-01T00:00:00Z`)).replace(".", "")));
      chart.append(col);
    }
    box.append(chart);
    box.append(el("p", "overview-chart-note", `${monthly.basis === "net" ? "Ekskl. moms" : "Inkl. moms"}. Budget vises ikke: ingen af de tilkoblede systemer har et budget pr. måned.`));
    return box;
  }

  // Periodens tal mod forrige periode som to vandrette søjler. Der er hverken en månedsopdeling af DB/DG eller et budget i
  // data endnu; noten siger det. format: tal til tekst.
  function periodCompareChart(title, kpi, format, missingText) {
    const box = sectionBox(title, "overview-chart");
    if (kpi.value === null) {
      box.append(placeholder("Ikke nok data til at vise denne graf endnu."));
      box.append(el("p", "overview-chart-note", missingText));
      return box;
    }
    const rows = [
      ["Denne periode", kpi.value],
      ["Forrige periode", kpi.previous],
    ].filter(([, v]) => v !== null && v !== undefined);
    const max = Math.max(...rows.map(([, v]) => Math.abs(v)), 1);
    const list = el("div", "overview-hbars");
    for (const [label, value] of rows) {
      // Beløb er bredere end procenterne i de andre søjlegrafer; kolonnen følger værdien.
      const line = el("div", "overview-hbar-row wide-value");
      const track = el("div", "overview-hbar-track");
      const bar = el("div", value < 0 ? "overview-hbar negative" : label === "Denne periode" ? "overview-hbar current" : "overview-hbar previous");
      bar.style.width = `${(Math.abs(value) / max) * 100}%`;
      track.append(bar);
      line.append(el("span", "overview-hbar-label", label), track, el("span", "overview-hbar-value", format(value)));
      list.append(line);
    }
    box.append(list, el("p", "overview-chart-note", "Vist: perioden mod forrige periode af samme længde. Budget og en opdeling pr. måned findes ikke i de tilkoblede systemer endnu."));
    return box;
  }

  function contributionChart(economy) {
    return periodCompareChart("Dækningsbidrag (DB) mod budget pr. måned", economy.kpis.contribution, (v) => kr(v), economy.kpis.contribution.note || "Kræver omkostninger fra dit system.");
  }

  function marginBudgetChart(economy) {
    return periodCompareChart("Dækningsgrad (DG) mod budget", economy.kpis.margin, (v) => `${decimal.format(v)} %`, economy.kpis.margin.note || "Kræver omkostninger fra dit system.");
  }

  function marginChart(economy) {
    const box = sectionBox("Dækningsgrad pr. opgavetype", "overview-chart");
    const rows = economy.marginByType;
    if (!rows.length) {
      box.append(placeholder("Ikke nok data til at vise denne graf endnu."));
      box.append(el("p", "overview-chart-note", "Kræver omsætning og omkostninger pr. sag, i dag fra Minuba."));
      return box;
    }
    const list = el("div", "overview-hbars");
    const max = Math.max(...rows.map((r) => Math.abs(r.marginPct)), 1);
    for (const row of rows) {
      const line = el("div", "overview-hbar-row");
      const track = el("div", "overview-hbar-track");
      const bar = el("div", row.marginPct < 0 ? "overview-hbar negative" : "overview-hbar");
      bar.style.width = `${(Math.abs(row.marginPct) / max) * 100}%`;
      track.append(bar);
      line.title = `${row.type}: omsætning ${kr(row.revenue)}, omkostninger ${kr(row.cost)}, ${row.cases} ${row.cases === 1 ? "sag" : "sager"}`;
      line.append(el("span", "overview-hbar-label", row.type), track, el("span", "overview-hbar-value", `${decimal.format(row.marginPct)} %`));
      list.append(line);
    }
    box.append(list, el("p", "overview-chart-note", "Opgavetypen er udledt af sagens titel. Omkostninger er leverandørfakturaer; egen løn indgår ikke."));
    return box;
  }

  function table(headers, rows, { numeric = [] } = {}) {
    const wrap = el("div", "overview-table-wrap");
    const t = el("table", "overview-table");
    const head = el("tr");
    headers.forEach((h, i) => {
      const th = el("th", numeric.includes(i) ? "num" : "", h);
      th.scope = "col";
      head.append(th);
    });
    const thead = el("thead");
    thead.append(head);
    const tbody = el("tbody");
    for (const row of rows) {
      const tr = el("tr");
      row.forEach((cell, i) => {
        const td = el("td", numeric.includes(i) ? "num" : "");
        td.append(cell ?? "—");
        tr.append(td);
      });
      tbody.append(tr);
    }
    t.append(thead, tbody);
    wrap.append(t);
    return wrap;
  }

  function agingTable(economy) {
    const box = sectionBox("Fordringer efter alder");
    if (!economy.aging) {
      box.append(placeholder("Tilslut dit regnskabssystem for at se fordringer.", { label: "Tilslut", href: "/settings#connections" }));
      return box;
    }
    const total = economy.aging.reduce((sum, b) => sum + b.amount, 0);
    const rows = economy.aging.map((b) => [b.label, String(b.count), kr(b.amount)]);
    rows.push([el("strong", "", "I alt"), el("strong", "", String(economy.aging.reduce((s, b) => s + b.count, 0))), el("strong", "", kr(total))]);
    box.append(table(["Alder", "Antal", "Beløb inkl. moms"], rows, { numeric: [1, 2] }));
    return box;
  }

  const STATUS_LABELS = { i_gang: "I gang", afsluttet: "Afsluttet" };

  function unbilledTable(economy) {
    const box = sectionBox("Udført arbejde, endnu ikke faktureret");
    if (!economy.unbilled) {
      box.append(placeholder("Kræver fakturaer fra dit regnskabssystem (e-conomic eller Dinero), så sagerne kan kobles til dem.", { label: "Tilslut", href: "/settings#connections" }));
      return box;
    }
    if (!economy.unbilled.length) {
      box.append(placeholder("Alle afsluttede og igangværende sager er faktureret."));
      return box;
    }
    const rows = economy.unbilled.map((p) => {
      const link = el("a", "overview-link", p.title);
      link.href = `#projects/${encodeURIComponent(p.id)}`;
      return [link, p.customer, STATUS_LABELS[p.status] ?? p.status, p.amount === null ? null : kr(p.amount), p.daysSinceCompleted === null ? null : `${p.daysSinceCompleted} dage`];
    });
    box.append(table(["Sag", "Kunde", "Status", "Tilbudspris", "Siden afslutning"], rows, { numeric: [3, 4] }));
    return box;
  }

  function renderEconomy() {
    const panel = panels.economy;
    const economy = current("economy");
    const insights = current("insights");
    const nodes = [renderInsights(insights)];
    if (economy instanceof Error) nodes.push(errorLine(economy));
    else if (!economy) nodes.push(skeletonGrid());
    else {
      if (!economy.connected) {
        const note = el("p", "overview-notice");
        note.append(icon("plug"), "Tilslut dit regnskabssystem for at se økonomidata. ");
        const link = el("a", "overview-link", "Tilslut et system");
        link.href = "/settings#connections";
        note.append(link);
        nodes.push(note);
      }
      const failed = economy.sources.filter((s) => !s.ok);
      for (const s of failed) nodes.push(el("p", "overview-error", `${s.name} kunne ikke hentes: ${s.error}`));
      const note = filterNotice(economy.filter?.note);
      if (note) nodes.push(note);
      if (economy.filter?.empty) nodes.push(noDataForFilter());
      else {
        // Graferne i et 2×2-grid (én kolonne på mobil); tabellerne under som før.
        const charts = el("div", "overview-charts");
        charts.append(monthlyChart(economy), contributionChart(economy), marginBudgetChart(economy), marginChart(economy));
        const tables = el("div", "overview-two");
        tables.append(agingTable(economy), unbilledTable(economy));
        nodes.push(economyKpis(economy), charts, tables);
      }
    }
    panel.replaceChildren(...nodes);
    renderIcons();
  }

  // ---------- Tilbud ----------

  function quoteKpis(quotes) {
    const { pipelineValue, winRate, avgDaysToSend, dueSoon } = quotes.kpis;
    const grid = el("div", "overview-kpis");
    grid.append(
      kpiCard({ label: "Pipelineværdi", value: kr(pipelineValue.value), detail: `${pipelineValue.count} aktive tilbud, ekskl. moms` }),
      kpiCard({
        label: "Vinderrate",
        value: winRate.value === null ? null : `${decimal.format(winRate.value)} %`,
        trendNode: trend(winRate.change, " pp"),
        detail: winRate.decided ? `${winRate.won} vundet af ${winRate.decided} afgjorte tilbud sendt i perioden` : "Ingen afgjorte tilbud sendt i perioden",
      }),
      kpiCard({
        label: "Gns. tid pr. tilbud",
        value: avgDaysToSend.value === null ? null : `${decimal.format(avgDaysToSend.value)} ${avgDaysToSend.value === 1 ? "dag" : "dage"}`,
        trendNode: trend(avgDaysToSend.change, " d", "down"),
        detail: avgDaysToSend.count ? `Fra oprettelse til afsendelse, ${avgDaysToSend.count} tilbud` : "Ingen tilbud sendt i perioden",
      }),
      kpiCard({ label: "Frister inden for 7 dage", value: String(dueSoon.value), detail: dueSoon.overdue ? `${dueSoon.overdue} med overskredet frist` : "Ingen overskredne frister" }),
    );
    return grid;
  }

  function matches(card) {
    if (state.dueSoonOnly) {
      if (!card.deadline) return false;
      const days = daysUntil(card.deadline);
      if (days < 0 || days > 7) return false;
    }
    const q = state.quoteSearch.trim().toLowerCase();
    return !q || [card.title, card.customer, card.number].some((v) => v && v.toLowerCase().includes(q));
  }

  function deadlineEl(deadline) {
    if (!deadline) return null;
    const days = daysUntil(deadline);
    const text = days < 0 ? `Frist overskredet (${dateFormat.format(new Date(`${deadline}T00:00:00Z`))})` : days === 0 ? "Frist i dag" : `Frist ${dateFormat.format(new Date(`${deadline}T00:00:00Z`))}`;
    const node = el("span", days < 0 ? "overview-deadline overdue" : days <= 7 ? "overview-deadline soon" : "overview-deadline", text);
    node.prepend(icon("calendar"));
    return node;
  }

  const SOURCE_OF_CARD = { absalo: "construction", inbox: "outlook", ordrestyring: "ordrestyring" };

  const quotePageHref = (card) => (card.source === "absalo" || card.source === "inbox" ? `/quotes/${encodeURIComponent(card.id)}` : null);

  function quoteCard(card) {
    // Absalo-tilbud og henvendelser åbner tilbudssiden; sagssystemets tilbud har ingen.
    const page = quotePageHref(card);
    const item = el(page ? "a" : "div", "overview-quote");
    if (page) item.href = page;
    const top = el("div", "overview-quote-top");
    top.append(renderSourceIcon(SOURCE_OF_CARD[card.source] ?? "construction"));
    if (card.number) top.append(el("span", "overview-quote-number", card.number));
    if (card.byAgent) top.append(el("span", "overview-quote-agent", "Salgsagent"));
    // Vundet: handlen lever videre som projekt (kortet linker til det); sagen i sagssystemet står i titlen.
    if (card.convertedToProject) {
      const badge = el("span", "overview-quote-project", "→ Projekt");
      badge.title = card.erpCase ? `Konverteret til projekt, også oprettet i ${card.erpCase}` : "Konverteret til projekt";
      top.append(badge);
    }
    item.append(top, el("p", "overview-quote-title", card.title));
    if (card.customer) item.append(el("p", "overview-quote-customer", card.customer));
    const foot = el("div", "overview-quote-foot");
    foot.append(el("span", "overview-quote-amount", card.amount === null ? "Ingen pris endnu" : kr(card.amount)));
    const deadline = deadlineEl(card.deadline);
    if (deadline) foot.append(deadline);
    item.append(foot);
    return item;
  }

  function board(quotes) {
    const wrap = el("div", "overview-board");
    wrap.setAttribute("tabindex", "0");
    wrap.setAttribute("aria-label", "Tilbudspipeline, kan scrolles vandret");
    for (const phase of quotes.phases) {
      const cards = phase.cards.filter(matches);
      const col = el("section", `overview-column phase-${phase.key}`);
      const head = el("div", "overview-column-head");
      head.append(el("h3", "", phase.label), el("span", "overview-column-count", String(cards.length)));
      col.append(head);
      const sum = cards.reduce((s, c) => s + (c.amount ?? 0), 0);
      col.append(el("p", "overview-column-sum", sum ? kr(sum) : " "));
      const list = el("div", "overview-column-cards");
      if (cards.length) list.append(...cards.map(quoteCard));
      else list.append(el("p", "overview-column-empty", "Ingen"));
      col.append(list);
      wrap.append(col);
    }
    return wrap;
  }

  function quoteList(quotes) {
    const rows = [];
    for (const phase of quotes.phases) {
      for (const card of phase.cards.filter(matches)) {
        let title = card.title;
        const page = quotePageHref(card);
        if (page) {
          title = el("a", "overview-link", card.title);
          title.href = page;
        }
        rows.push([title, card.number, card.customer, card.convertedToProject ? `${phase.label} → Projekt` : phase.label, card.amount === null ? null : kr(card.amount), deadlineEl(card.deadline)]);
      }
    }
    if (!rows.length) return placeholder("Ingen tilbud matcher filteret.");
    return table(["Tilbud", "Nr.", "Kunde", "Fase", "Beløb", "Frist"], rows, { numeric: [4] });
  }

  let pipelineSlot = null;

  function renderPipeline() {
    const quotes = current("quotes");
    if (!pipelineSlot || !quotes || quotes instanceof Error) return;
    pipelineSlot.replaceChildren(state.quoteView === "board" ? board(quotes) : quoteList(quotes));
    renderIcons();
  }

  function toolbar() {
    const bar = el("div", "overview-toolbar");
    const search = el("label", "projects-search");
    search.append(icon("search"));
    const input = el("input");
    input.type = "search";
    input.placeholder = "Søg i tilbud";
    input.setAttribute("aria-label", "Søg i tilbud");
    input.value = state.quoteSearch;
    input.addEventListener("input", () => {
      state.quoteSearch = input.value;
      renderPipeline();
    });
    search.append(input);

    const due = button("Frist inden for 7 dage", "overview-filter", "calendar-clock");
    due.setAttribute("aria-pressed", String(state.dueSoonOnly));
    due.addEventListener("click", () => {
      state.dueSoonOnly = !state.dueSoonOnly;
      due.setAttribute("aria-pressed", String(state.dueSoonOnly));
      renderPipeline();
    });

    const views = el("div", "view-toggle");
    views.setAttribute("role", "group");
    views.setAttribute("aria-label", "Visning");
    for (const [key, label, iconName] of [["board", "Tavle", "columns-3"], ["list", "Liste", "list"]]) {
      const b = button(label, "view-toggle-button", iconName);
      b.setAttribute("aria-pressed", String(state.quoteView === key));
      b.addEventListener("click", () => {
        state.quoteView = key;
        for (const other of views.children) other.setAttribute("aria-pressed", String(other === b));
        renderPipeline();
      });
      views.append(b);
    }

    const create = button("Nyt tilbud", "button small", "plus");
    create.addEventListener("click", () => NewQuote.open());

    const spacer = el("span", "overview-spacer");
    bar.append(search, due, spacer, views, create);
    return bar;
  }

  function renderQuotes() {
    const panel = panels.quotes;
    const quotes = current("quotes");
    if (quotes instanceof Error) return void panel.replaceChildren(errorLine(quotes));
    if (!quotes) return void panel.replaceChildren(skeletonGrid());
    const nodes = [];
    for (const s of quotes.sources.filter((s) => !s.ok)) nodes.push(el("p", "overview-error", `${s.name} kunne ikke hentes: ${s.error}`));
    const note = filterNotice(quotes.filter?.note);
    if (note) nodes.push(note);
    if (quotes.filter?.empty) {
      nodes.push(noDataForFilter());
      panel.replaceChildren(...nodes);
      return void renderIcons();
    }
    nodes.push(quoteKpis(quotes));
    const box = sectionBox("Tilbuds-pipeline", "overview-pipeline");
    if (!quotes.total) {
      const empty = emptyState({ icon: "file-text", title: "Ingen tilbud endnu", text: "Opret et tilbud her, eller lad tilbudsagenten oprette dem fra indbakken.", action: { label: "Nyt tilbud", icon: "plus", onClick: () => NewQuote.open() } });
      box.append(empty);
    } else {
      pipelineSlot = el("div", "overview-pipeline-slot");
      box.append(toolbar(), pipelineSlot);
    }
    nodes.push(box);
    panel.replaceChildren(...nodes);
    renderPipeline();
    renderIcons();
  }

  // ---------- Data ----------

  // Svarene gemmes pr. periode og filtre, så et skift frem og tilbage ikke henter igen.
  const dataKey = () => JSON.stringify([state.period, state.filter.department, state.filter.leader]);
  const current = (kind) => state.data[kind][dataKey()];

  function queryString() {
    const params = new URLSearchParams({ period: state.period });
    if (state.filter.department) params.set("department", state.filter.department);
    if (state.filter.leader) params.set("leader", state.filter.leader);
    return params.toString();
  }

  async function fetchInto(kind, url) {
    const key = dataKey();
    if (state.data[kind][key] && !(state.data[kind][key] instanceof Error)) return;
    try {
      state.data[kind][key] = await request(`${url}?${queryString()}`);
    } catch (err) {
      console.warn(`Overblik (${kind}) kunne ikke hentes:`, err);
      state.data[kind][key] = err instanceof Error ? err : new Error(String(err));
    }
  }

  // Den aktive fane hentes; indsigter og økonomi samtidig.
  async function load({ fresh = false } = {}) {
    if (fresh) state.data = { economy: {}, insights: {}, quotes: {} };
    const key = dataKey();
    // Kun det seneste valg tegnes, hvis brugeren skifter, mens data hentes.
    const still = () => key === dataKey();
    if (state.tab === "economy") {
      renderEconomy();
      await Promise.all([fetchInto("insights", "/api/overview/insights").then(() => still() && state.tab === "economy" && renderEconomy()), fetchInto("economy", "/api/overview/economy")]);
      if (still() && state.tab === "economy") renderEconomy();
    } else {
      renderQuotes();
      await fetchInto("quotes", "/api/overview/quotes");
      if (still() && state.tab === "quotes") renderQuotes();
    }
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil; tallene hentes forfra ved hvert besøg.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "overview") return;
    document.title = `Overblik · ${APP_NAME}`;
    const tab = window.location.hash.replace(/^#/, "").split("/")[1] === "tilbud" ? "quotes" : "economy";
    state.tab = tab;
    renderTabs();
    // Filtrenes valgmuligheder og tallene hentes samtidig; et valg, der ikke længere findes, nulstilles og henter igen.
    load({ fresh: true });
    loadFilters().then((changed) => changed && load());
  });

  renderPeriods();
  renderSelects();
  renderTabs();
  renderIcons();
}
