// Rapporter-modulet: liste over auto-genererede rapporter og en rapportvisning.
// Indtil videre mock-data til demoen (ingen backend). navigation.js kalder initReports(section) første gang
// modulet vises; en åben rapport ligger i hashen (#reports/<id>), så browserens tilbage-knap virker.

const REPORT_TYPES = { portfolio: "Portefølje", investor: "Investor", esg: "ESG", quarter: "Kvartal" };
const REPORT_ICONS = { portfolio: "bar-chart-3", investor: "trending-up", esg: "leaf", quarter: "calendar-range" };

// Fælles nøgletal og ejendomme for porteføljen; de enkelte rapporter vinkler dem forskelligt.
const PORTFOLIO_KPIS = [
  { label: "NOI", value: "42,3", unit: "mio. DKK", note: "Løbende 12 mdr." },
  { label: "Udlejningsgrad", value: "94,2", unit: "%", note: "+1,1 pp. år/år" },
  { label: "WAULT", value: "4,7", unit: "år", note: "Vægtet efter leje" },
  { label: "LTV", value: "62,1", unit: "%", note: "Mål: under 65 %" },
  { label: "ICR", value: "2,8", unit: "x", note: "Covenant: 1,8x" },
];
const TOP_PROPERTIES = {
  title: "Top 5 ejendomme efter NOI",
  columns: ["Ejendom", "Type", "Areal", "NOI", "Udlejning"],
  numeric: [false, false, true, true, true],
  rows: [
    ["Nørrebrogade 42, København N", "Bolig", "8.420 m²", "6,8 mio.", "97,1 %"],
    ["Strandvejen 118, Hellerup", "Kontor", "6.150 m²", "5,9 mio.", "92,4 %"],
    ["Åboulevarden 23, Aarhus C", "Kombineret", "7.300 m²", "5,1 mio.", "95,8 %"],
    ["Vesterbrogade 76, København V", "Bolig", "5.640 m²", "4,6 mio.", "98,3 %"],
    ["Havnegade 9, Odense C", "Kontor", "4.980 m²", "3,7 mio.", "89,6 %"],
  ],
};
const QUARTERLY_NOI = {
  title: "NOI pr. kvartal",
  unit: "mio. DKK",
  points: [["Q4 2025", 10.2], ["Q1 2026", 10.4], ["Q2 2026", 10.7], ["Q3 2026", 11.0]],
};

const REPORTS = [
  {
    id: "portefoljeoversigt-q3-2026",
    title: "Porteføljeoversigt Q3 2026",
    type: "portfolio",
    status: "ready",
    date: "2026-10-14",
    period: "1. juli – 30. september 2026",
    summary: [
      "Porteføljen leverede et NOI på 42,3 mio. DKK over de seneste 12 måneder, en stigning på 6,8 % år/år, drevet af genudlejning til højere lejeniveauer i København og færre tomgangsmåneder.",
      "Udlejningsgraden steg til 94,2 %. Tomgangen er koncentreret i to kontorejendomme i Odense og Hellerup, hvor der er indgået to nye lejeaftaler med indflytning i Q1 2027.",
      "Belåningsgraden (LTV) er 62,1 % og ligger inden for målet på under 65 %. Rentedækningen (ICR) på 2,8x giver god afstand til bankernes covenant på 1,8x.",
    ],
    kpis: PORTFOLIO_KPIS,
    table: TOP_PROPERTIES,
    chart: QUARTERLY_NOI,
  },
  {
    id: "investorrapport-kartago-fund-i",
    title: "Investorrapport — Kartago Fund I",
    type: "investor",
    status: "ready",
    date: "2026-10-10",
    period: "Q3 2026",
    summary: [
      "Kartago Fund I har 18 ejendomme under forvaltning med en samlet markedsværdi på 1,24 mia. DKK. Fonden leverede et NOI på 42,3 mio. DKK over de seneste 12 måneder.",
      "Kvartalets afkast til investorerne var 2,1 % (8,6 % annualiseret), over budgettet på 7,5 %. Udlodningen for Q3 er fastsat til 1,4 mio. DKK.",
      "Der er ingen covenant-brud. Refinansieringen af Strandvejen 118 er afsluttet med fast rente frem til 2031.",
    ],
    kpis: PORTFOLIO_KPIS,
    table: TOP_PROPERTIES,
    chart: QUARTERLY_NOI,
  },
  {
    id: "esg-rapport-2026",
    title: "ESG Rapport 2026",
    type: "esg",
    status: "generating",
    date: "2026-10-14",
  },
  {
    id: "maanedlig-performance-september-2026",
    title: "Månedlig Performance — September 2026",
    type: "quarter",
    status: "ready",
    date: "2026-10-01",
    period: "September 2026",
    summary: [
      "September lukkede med en lejeindtægt på 4,1 mio. DKK, 2,3 % over budget. Driftsomkostningerne lå på budget efter lavere energiudgifter i boligejendommene.",
      "Der blev indgået tre nye lejeaftaler (1.240 m²) og opsagt én (310 m²), hvilket løfter udlejningsgraden med 0,4 pp. til 94,2 %.",
      "Restancer over 30 dage udgør 0,8 % af den årlige leje. To lejere er i dialog om afdragsordninger.",
    ],
    kpis: PORTFOLIO_KPIS,
    table: TOP_PROPERTIES,
    chart: QUARTERLY_NOI,
  },
  {
    id: "norrebrogade-42-asset-summary",
    title: "Nørrebrogade 42 — Asset Summary",
    type: "portfolio",
    status: "ready",
    date: "2026-10-12",
    period: "Status pr. 30. september 2026",
    summary: [
      "Nørrebrogade 42 er porteføljens største ejendom målt på NOI: 64 boliglejemål og 3 erhvervslejemål i stueetagen på i alt 8.420 m².",
      "NOI udgjorde 6,8 mio. DKK over de seneste 12 måneder. Udlejningsgraden er 97,1 % med to ledige boliger, som er genudlejet med indflytning 1. november.",
      "Facaderenoveringen afsluttes i Q4 2026 inden for budgettet på 3,2 mio. DKK. Energimærket forventes forbedret fra D til C.",
    ],
    kpis: [
      { label: "NOI", value: "6,8", unit: "mio. DKK", note: "Løbende 12 mdr." },
      { label: "Udlejningsgrad", value: "97,1", unit: "%", note: "2 ledige lejemål" },
      { label: "WAULT", value: "3,9", unit: "år", note: "Erhvervslejemål" },
      { label: "LTV", value: "58,4", unit: "%", note: "Realkredit, fast rente" },
      { label: "ICR", value: "3,1", unit: "x", note: "Covenant: 1,8x" },
    ],
    table: {
      title: "Største lejemål efter årlig leje",
      columns: ["Lejer", "Type", "Areal", "Årlig leje", "Udløb"],
      numeric: [false, false, true, true, true],
      rows: [
        ["Netto (Salling Group)", "Detail", "620 m²", "1,1 mio.", "2031"],
        ["Apotek Nørrebro", "Detail", "180 m²", "0,4 mio.", "2029"],
        ["Café Ravnsborg", "Restauration", "140 m²", "0,3 mio.", "2028"],
        ["Bolig 4. th.", "Bolig", "112 m²", "0,2 mio.", "Løbende"],
        ["Bolig 5. tv.", "Bolig", "108 m²", "0,2 mio.", "Løbende"],
      ],
    },
    chart: { title: "NOI pr. kvartal", unit: "mio. DKK", points: [["Q4 2025", 1.6], ["Q1 2026", 1.7], ["Q2 2026", 1.7], ["Q3 2026", 1.8]] },
  },
];

const FILTERS = [["all", "Alle"], ...Object.entries(REPORT_TYPES)];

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
  const companyName = () => window.__ORG_THEME__?.companyName?.trim() || "Kartago Capital";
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

  // ---------- Liste ----------

  function renderList() {
    const head = el("div", "reports-head");
    head.append(el("h2", "reports-title", "Rapporter"), el("p", "reports-subtitle", "Automatisk genererede rapporter på tværs af din portefølje"));

    const chips = el("div", "report-filters");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Filtrér rapporter");
    for (const [key, label] of FILTERS) {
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
    const visible = REPORTS.filter((r) => filter === "all" || r.type === filter);
    for (const report of visible) grid.append(card(report));

    const empty = el("p", "reports-empty", "Ingen rapporter af denne type endnu.");
    empty.hidden = visible.length > 0;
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
    footer.append(el("span", "", "Genereret automatisk af G&A Consulting platformen"), el("span", "", formatReportDate(report.date)));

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
    const report = id && REPORTS.find((r) => r.id === decodeURIComponent(id) && r.status === "ready");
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
