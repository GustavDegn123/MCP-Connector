// Rapporter-modulet: liste over auto-genererede rapporter og en rapportvisning.
// Der er endnu ingen datakilde til rapporterne (sager, tilbud og fakturering kommer senere), så listen er tom.
// navigation.js kalder initReports(section) første gang modulet vises; en åben rapport ligger i hashen (#reports/<id>), så browserens tilbage-knap virker.

const REPORT_TYPES = { cases: "Sager", quotes: "Tilbud", finance: "Økonomi" };
const REPORT_ICONS = { cases: "clipboard-list", quotes: "file-text", finance: "bar-chart-3" };

function formatReportDate(iso) {
  return new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" }).format(new Date(`${iso}T12:00:00`)).replace(/([a-zæøå])\./, "$1");
}

function initReports(section) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = (name, className = "") => {
    const i = el("i", className);
    i.dataset.lucide = name;
    i.setAttribute("aria-hidden", "true");
    return i;
  };
  const brandName = () => document.getElementById("brand-name").textContent;

  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Rapporter</h1>
    </header>
    <div class="module-scroll reports" id="reports-scroll"></div>`;
  const scroll = section.querySelector("#reports-scroll");
  let filter = "all";
  // Rapporter fra en kommende datakilde; tom indtil da.
  const reports = [];

  // ---------- Liste ----------

  function renderList() {
    const head = el("div", "reports-head");
    head.append(el("h2", "reports-title", "Rapporter"), el("p", "reports-subtitle", "Automatisk genererede rapporter på tværs af dine sager"));

    const chips = el("div", "report-filters");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Filtrér rapporter");
    // Kun filtre for de typer, der findes rapporter af.
    const types = Object.entries(REPORT_TYPES).filter(([key]) => reports.some((r) => r.type === key));
    for (const [key, label] of [["all", "Alle"], ...types]) {
      const chip = el("button", "report-filter", label);
      chip.type = "button";
      chip.setAttribute("aria-pressed", String(key === filter));
      chip.addEventListener("click", () => {
        filter = key;
        renderList();
      });
      chips.append(chip);
    }

    const grid = el("ul", "report-grid");
    const visible = reports.filter((r) => filter === "all" || r.type === filter);
    for (const report of visible) grid.append(card(report));

    const empty = el("p", "reports-empty", reports.length ? "Ingen rapporter af denne type endnu." : "Rapporter for sager, tilbud og fakturering kommer snart.");
    empty.hidden = visible.length > 0;
    if (!reports.length) chips.hidden = true;
    scroll.replaceChildren(head, chips, grid, empty);
    renderIcons();
  }

  function card(report) {
    const ready = report.status === "ready";
    const li = el("li");
    const button = el(ready ? "a" : "div", `report-card${ready ? "" : " is-generating"}`);
    if (ready) button.href = `#reports/${report.id}`;
    else button.setAttribute("aria-disabled", "true");

    const top = el("div", "report-card-top");
    const iconTile = el("span", "report-card-icon");
    iconTile.append(icon(REPORT_ICONS[report.type]));
    top.append(iconTile, el("span", "report-badge", REPORT_TYPES[report.type]));

    const status = el("span", `report-status ${ready ? "ready" : "generating"}`);
    if (ready) status.append(el("span", "report-status-dot"), "Klar");
    else status.append(icon("loader-2", "spin"), "Genereres");

    const foot = el("div", "report-card-foot");
    foot.append(el("span", "report-date", `Genereret ${formatReportDate(report.date)}`), status);

    button.append(top, el("h3", "report-card-title", report.title), foot);
    li.append(button);
    return li;
  }

  // ---------- Rapportvisning ----------

  function kpiCard({ label, value, unit, note }) {
    const card = el("div", "kpi");
    const figure = el("p", "kpi-value");
    figure.append(value, el("span", "kpi-unit", unit === "%" || unit === "x" ? unit : ` ${unit}`));
    card.append(el("p", "kpi-label", label), figure, el("p", "kpi-note", note));
    return card;
  }

  function table({ title, columns, numeric, rows }) {
    const wrap = el("section", "report-section");
    wrap.append(el("h3", "report-h", title));
    const scrollWrap = el("div", "report-table-wrap");
    const t = el("table", "report-table");
    const thead = el("thead");
    const headRow = el("tr");
    columns.forEach((c, i) => headRow.append(el("th", numeric[i] ? "num" : "", c)));
    thead.append(headRow);
    const tbody = el("tbody");
    for (const row of rows) {
      const tr = el("tr");
      row.forEach((cell, i) => tr.append(el("td", numeric[i] ? "num" : "", cell)));
      tbody.append(tr);
    }
    t.append(thead, tbody);
    scrollWrap.append(t);
    wrap.append(scrollWrap);
    return wrap;
  }

  // Søjlediagram i HTML/CSS (teksten har fast størrelse uanset bredde). Én serie, så ingen legende;
  // værdien står på seneste kvartal, de øvrige vises ved hover eller fokus.
  function chart({ title, unit, points }) {
    const fmt = (v) => v.toLocaleString("da-DK", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const wrap = el("section", "report-section");
    wrap.append(el("h3", "report-h", `${title} (${unit})`));
    const max = Math.ceil(Math.max(...points.map(([, v]) => v)) / 2) * 2 || 1;

    const figure = el("figure", "report-chart");
    figure.setAttribute("role", "img");
    figure.setAttribute("aria-label", `${title}: ${points.map(([l, v]) => `${l} ${fmt(v)} ${unit}`).join(", ")}`);
    const plot = el("div", "chart-plot");
    for (const t of [max, max / 2, 0]) {
      const line = el("div", `chart-gridline${t === 0 ? " base" : ""}`);
      line.style.bottom = `${(t / max) * 100}%`;
      line.append(el("span", "chart-tick", fmt(t).replace(",0", "")));
      plot.append(line);
    }
    const tip = el("div", "chart-tip");
    tip.hidden = true;
    points.forEach(([label, v], i) => {
      const col = el("div", `chart-col${i === points.length - 1 ? " is-latest" : ""}`);
      col.tabIndex = 0;
      col.setAttribute("aria-label", `${label}: ${fmt(v)} ${unit}`);
      const bar = el("div", "chart-bar");
      bar.style.height = `${(v / max) * 100}%`;
      if (i === points.length - 1) bar.append(el("span", "chart-value", fmt(v)));
      col.append(bar);
      const show = () => {
        tip.replaceChildren(el("strong", "", `${fmt(v)} ${unit}`), el("span", "", label));
        tip.style.left = `${col.offsetLeft + col.offsetWidth / 2}px`;
        tip.style.bottom = `${(v / max) * 100}%`;
        tip.hidden = false;
      };
      col.addEventListener("pointerenter", show);
      col.addEventListener("focus", show);
      col.addEventListener("pointerleave", () => (tip.hidden = true));
      col.addEventListener("blur", () => (tip.hidden = true));
      plot.append(col);
    });
    plot.append(tip);
    const labels = el("div", "chart-labels");
    for (const [label] of points) labels.append(el("span", "", label));
    figure.append(plot, labels);
    wrap.append(figure);
    return wrap;
  }

  function renderReport(report) {
    const back = el("a", "report-back");
    back.href = "#reports";
    back.append(icon("arrow-left"), "Tilbage til rapporter");

    const paper = el("article", "report-paper");

    // Header: orgens logo på mørk bund (logoerne er lavet til mørk baggrund, som sidebaren).
    const header = el("header", "report-header");
    const brand = el("div", "report-brand");
    const logoUrl = window.__ORG_THEME__?.logoUrl?.trim();
    if (logoUrl) brand.append(Object.assign(document.createElement("img"), { src: logoUrl, alt: "" }));
    brand.append(el("span", "", companyName()));
    const meta = el("div", "report-header-meta");
    meta.append(el("span", "report-badge on-dark", REPORT_TYPES[report.type]), el("span", "", `Genereret ${formatReportDate(report.date)}`));
    const headTop = el("div", "report-header-top");
    headTop.append(brand, meta);
    header.append(headTop, el("h2", "report-title", report.title), el("p", "report-period", report.period));

    const summary = el("section", "report-section");
    summary.append(el("h3", "report-h", "Executive Summary"));
    for (const p of report.summary) summary.append(el("p", "report-text", p));

    const kpis = el("section", "report-section");
    kpis.append(el("h3", "report-h", "Nøgletal"));
    const kpiGrid = el("div", "kpi-grid");
    for (const k of report.kpis) kpiGrid.append(kpiCard(k));
    kpis.append(kpiGrid);

    const footer = el("footer", "report-footer");
    footer.append(el("span", "", `Genereret automatisk af ${brandName()}`), el("span", "", formatReportDate(report.date)));

    const body = el("div", "report-body");
    body.append(summary, kpis, chart(report.chart), table(report.table));
    paper.append(header, body, footer);
    scroll.replaceChildren(back, paper);
    renderIcons();
  }

  // ---------- Routing inden for modulet ----------

  function route() {
    const [module, id] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "reports") return;
    const report = id && reports.find((r) => r.id === decodeURIComponent(id) && r.status === "ready");
    if (report) {
      renderReport(report);
      document.title = `${report.title} · ${brandName()}`;
    } else {
      renderList();
      document.title = `Rapporter · ${brandName()}`;
    }
    scroll.scrollTop = 0;
  }

  window.addEventListener("hashchange", route);
  route();
}
