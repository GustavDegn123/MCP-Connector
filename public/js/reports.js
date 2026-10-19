// Rapporter-modulet: liste over auto-genererede rapporter og en rapportvisning.
// Rapporterne bygges af orgens porteføljedata (/api/reports/portfolio). navigation.js kalder initReports(section) første gang
// modulet vises; en åben rapport ligger i hashen (#reports/<id>), så browserens tilbage-knap virker.

const REPORT_TYPES = { portfolio: "Portefølje", investor: "Investor", esg: "ESG", quarter: "Kvartal" };
const REPORT_ICONS = { portfolio: "bar-chart-3", investor: "trending-up", esg: "leaf", quarter: "calendar-range" };

// ---------- Rapporter bygget af porteføljedata (/api/reports/portfolio; alle beløb i DKK) ----------
// Samme tal som porteføljetools i chatten. Teksterne i executive summary skrives ud fra tallene, så de altid passer.

const COUNTRY_NAMES = { DK: "Danmark", SE: "Sverige", DE: "Tyskland" };
const TYPE_NAMES = { kontor: "Kontor", bolig: "Bolig", retail: "Retail", logistik: "Logistik" };
// Udlejningsgrad under denne nævnes som tomgang i teksten.
const LOW_OCCUPANCY = 0.9;
const QUARTER_PERIODS = { Q1: ["1. januar", "31. marts"], Q2: ["1. april", "30. juni"], Q3: ["1. juli", "30. september"], Q4: ["1. oktober", "31. december"] };

const oneDecimal = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const wholeNumber = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const mio = (amount) => oneDecimal.format(amount / 1e6);
const pct = (ratio) => (ratio == null ? "–" : oneDecimal.format(ratio * 100));
const dec = (value) => (value == null ? "–" : oneDecimal.format(value));
const sqm = (value) => `${wholeNumber.format(value)} m²`;
const signedPct = (ratio) => `${ratio >= 0 ? "+" : "−"}${oneDecimal.format(Math.abs(ratio) * 100)} %`;
// "2026-Q3" → "Q3 2026"
const quarterLabel = (quarter) => quarter.replace(/^(\d{4})-(Q\d)$/, "$2 $1");
const monthYear = (iso) => new Intl.DateTimeFormat("da-DK", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));
// "Danmark, Sverige og Tyskland"
const listText = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} og ${items.at(-1)}`);

function quarterPeriod(quarter) {
  const [, year, q] = quarter.match(/^(\d{4})-(Q\d)$/) || [];
  const range = QUARTER_PERIODS[q];
  return range ? `${range[0]} – ${range[1]} ${year}` : quarterLabel(quarter);
}

function quarterRange(quarters) {
  if (!quarters.length) return "";
  if (quarters.length === 1) return quarterLabel(quarters[0]);
  const first = quarterLabel(quarters[0]);
  const last = quarterLabel(quarters.at(-1));
  // "Q1–Q3 2026" inden for samme år, ellers "Q4 2025 – Q3 2026"
  return first.slice(3) === last.slice(3) ? `${first.slice(0, 2)}–${last}` : `${first} – ${last}`;
}

const noiChart = (title, quarterly) => ({ title, unit: "mio. DKK", points: quarterly.map((q) => [quarterLabel(q.quarter), q.noi / 1e6]) });

function portfolioKpiCards(k) {
  const vacant = k.area_sqm - k.leased_sqm;
  return [
    { label: "NOI", value: mio(k.noi), unit: "mio. DKK", note: `Annualiseret, ${quarterRange(k.noi_quarters)}` },
    { label: "Udlejningsgrad", value: pct(k.occupancy), unit: "%", note: vacant > 0 ? `${sqm(vacant)} ledigt` : "Fuldt udlejet" },
    { label: "WAULT", value: dec(k.wault), unit: "år", note: "Vægtet efter leje" },
    { label: "LTV", value: pct(k.ltv), unit: "%", note: `Gæld ${mio(k.debt)} mio. DKK` },
    { label: "ICR", value: dec(k.icr), unit: "x", note: `Renter ${mio(k.annual_interest)} mio. DKK/år` },
  ];
}

// Første tidsbegrænsede lejemål, der udløber efter opgørelsesdatoen.
function nextExpiry(properties, asOf) {
  return properties
    .flatMap((p) => p.leases.filter((l) => l.lease_end && l.lease_end >= asOf).map((l) => ({ ...l, property: p })))
    .sort((a, b) => a.lease_end.localeCompare(b.lease_end))[0];
}

function buildReports(data, company) {
  const k = data.kpis;
  const props = [...data.properties].sort((a, b) => b.noi - a.noi);
  const quarters = data.quarterly_noi;
  const last = quarters.at(-1);
  const prev = quarters.at(-2);
  const lastQuarter = last?.quarter ?? "";
  const lastLabel = quarterLabel(lastQuarter);
  const n = k.property_count;
  const countries = listText([...new Set(props.map((p) => p.country))].map((c) => COUNTRY_NAMES[c] ?? c));
  const low = props.filter((p) => p.occupancy < LOW_OCCUPANCY).sort((a, b) => a.occupancy - b.occupancy);
  const expiry = nextExpiry(props, data.as_of);
  const reports = [];

  // Porteføljeoversigt
  reports.push({
    id: `portefoljeoversigt-${lastQuarter.toLowerCase()}`,
    title: `Porteføljeoversigt ${lastLabel}`,
    type: "portfolio",
    date: data.as_of,
    period: quarterPeriod(lastQuarter),
    summary: [
      `Porteføljen består af ${n} ejendomme i ${countries} med en samlet markedsværdi på ${mio(k.market_value)} mio. DKK. ` +
        `Det annualiserede NOI er ${mio(k.noi)} mio. DKK baseret på ${quarterRange(k.noi_quarters)}` +
        (prev ? `, og NOI i ${lastLabel} var ${mio(last.noi)} mio. DKK (${signedPct(last.noi / prev.noi - 1)} mod ${quarterLabel(prev.quarter)}).` : "."),
      `Udlejningsgraden er ${pct(k.occupancy)} % (${sqm(k.leased_sqm)} af ${sqm(k.area_sqm)}). ` +
        (low.length
          ? `Tomgangen er koncentreret i ${listText(low.map((p) => `${p.name} (${pct(p.occupancy)} %)`))} med i alt ${sqm(k.area_sqm - k.leased_sqm)} ledigt.`
          : `Alle ejendomme har en udlejningsgrad på mindst ${pct(LOW_OCCUPANCY)} %.`),
      `Belåningsgraden (LTV) er ${pct(k.ltv)} %, og rentedækningen (ICR) er ${dec(k.icr)}x. WAULT er ${dec(k.wault)} år` +
        (expiry ? `; næste lejeudløb er ${expiry.tenant_name} i ${expiry.property.name} i ${monthYear(expiry.lease_end)}.` : "."),
    ],
    kpis: portfolioKpiCards(k),
    chart: noiChart("NOI pr. kvartal", quarters),
    table: {
      title: "Ejendomme efter NOI",
      columns: ["Ejendom", "Type", "Areal", "NOI", "Udlejning"],
      numeric: [false, false, true, true, true],
      rows: props.map((p) => [`${p.name}, ${p.city}`, TYPE_NAMES[p.property_type] ?? p.property_type, sqm(p.area_sqm), `${mio(p.noi)} mio.`, `${pct(p.occupancy)} %`]),
    },
  });

  // Investorrapport
  const byValue = [...props].sort((a, b) => b.market_value - a.market_value);
  const rate = k.debt > 0 ? k.annual_interest / k.debt : null;
  reports.push({
    id: `investorrapport-${lastQuarter.toLowerCase()}`,
    title: `Investorrapport — ${company}`,
    type: "investor",
    date: data.as_of,
    period: lastLabel,
    summary: [
      `${company} har ${n} ejendomme under forvaltning med en samlet markedsværdi på ${mio(k.market_value)} mio. DKK og et annualiseret NOI på ${mio(k.noi)} mio. DKK, ` +
        `svarende til et NOI-afkast på ${pct(k.noi / k.market_value)} % af markedsværdien.`,
      `Den samlede gæld er ${mio(k.debt)} mio. DKK fordelt på ${k.loan_count} lån` + (rate !== null ? ` med en vægtet rente på ${dec(rate * 100)} %` : "") +
        `. Det giver en LTV på ${pct(k.ltv)} % og en ICR på ${dec(k.icr)}x.`,
      `Den årlige leje fra aktive lejemål er ${mio(k.annual_rent)} mio. DKK, udlejningsgraden er ${pct(k.occupancy)} %, og lejemålenes vægtede restløbetid (WAULT) er ${dec(k.wault)} år.`,
    ],
    kpis: [
      { label: "Markedsværdi", value: mio(k.market_value), unit: "mio. DKK", note: `${n} ejendomme` },
      { label: "NOI", value: mio(k.noi), unit: "mio. DKK", note: `Annualiseret, ${quarterRange(k.noi_quarters)}` },
      { label: "NOI-afkast", value: pct(k.noi / k.market_value), unit: "%", note: "NOI / markedsværdi" },
      { label: "LTV", value: pct(k.ltv), unit: "%", note: `Gæld ${mio(k.debt)} mio. DKK` },
      { label: "ICR", value: dec(k.icr), unit: "x", note: `Renter ${mio(k.annual_interest)} mio. DKK/år` },
    ],
    chart: noiChart("NOI pr. kvartal", quarters),
    table: {
      title: "Ejendomme efter markedsværdi",
      columns: ["Ejendom", "Land", "Markedsværdi", "LTV", "ICR"],
      numeric: [false, false, true, true, true],
      rows: byValue.map((p) => [`${p.name}, ${p.city}`, COUNTRY_NAMES[p.country] ?? p.country, `${mio(p.market_value)} mio.`, `${pct(p.ltv)} %`, `${dec(p.icr)}x`]),
    },
  });

  // Kvartalsrapport: NOI-udviklingen pr. ejendom
  if (quarters.length > 1) {
    const first = quarters[0];
    const lastNoi = (p) => p.quarterly_noi.at(-1)?.noi ?? 0;
    const contributors = [...props].sort((a, b) => lastNoi(b) - lastNoi(a));
    reports.push({
      id: `kvartalsrapport-${lastQuarter.toLowerCase()}`,
      title: `Kvartalsrapport ${lastLabel}`,
      type: "quarter",
      date: data.as_of,
      period: quarterRange(quarters.map((q) => q.quarter)),
      summary: [
        `NOI gik fra ${mio(first.noi)} mio. DKK i ${quarterLabel(first.quarter)} til ${mio(last.noi)} mio. DKK i ${lastLabel} (${signedPct(last.noi / first.noi - 1)}).`,
        `${contributors[0].name} bidrog mest i ${lastLabel} med ${mio(lastNoi(contributors[0]))} mio. DKK` +
          (contributors[1] ? `, efterfulgt af ${contributors[1].name} med ${mio(lastNoi(contributors[1]))} mio. DKK.` : "."),
        `Tallene dækker alle ${n} ejendomme. Svenske og tyske beløb er omregnet til DKK.`,
      ],
      kpis: portfolioKpiCards(k),
      chart: noiChart("NOI pr. kvartal", quarters),
      table: {
        title: "NOI pr. ejendom og kvartal (mio. DKK)",
        columns: ["Ejendom", ...quarters.map((q) => quarterLabel(q.quarter))],
        numeric: [false, ...quarters.map(() => true)],
        rows: props.map((p) => [p.name, ...quarters.map((q) => mio(p.quarterly_noi.find((x) => x.quarter === q.quarter)?.noi ?? 0))]),
      },
    });
  }

  // Asset summary for ejendommen med størst NOI
  const top = props[0];
  if (top) {
    const vacant = top.area_sqm - top.leased_sqm;
    const type = (TYPE_NAMES[top.property_type] ?? top.property_type).toLowerCase();
    reports.push({
      id: `asset-summary-${top.id}`,
      title: `${top.name} — Asset Summary`,
      type: "portfolio",
      date: data.as_of,
      period: `Status pr. ${formatReportDate(data.as_of)}`,
      summary: [
        `${top.name} er porteføljens største ejendom målt på NOI: en ${type}ejendom i ${top.city} på ${sqm(top.area_sqm)} med ${top.leases.length} lejemål.`,
        `NOI udgør ${mio(top.noi)} mio. DKK annualiseret. Udlejningsgraden er ${pct(top.occupancy)} %` +
          (vacant > 0 ? `, og ${sqm(vacant)} er ledigt.` : ", og ejendommen er fuldt udlejet."),
        `LTV er ${pct(top.ltv)} % og ICR ${dec(top.icr)}x.` + (top.wault != null ? ` WAULT er ${dec(top.wault)} år.` : ""),
      ],
      kpis: [
        { label: "NOI", value: mio(top.noi), unit: "mio. DKK", note: "Annualiseret" },
        { label: "Udlejningsgrad", value: pct(top.occupancy), unit: "%", note: vacant > 0 ? `${sqm(vacant)} ledigt` : "Fuldt udlejet" },
        { label: "WAULT", value: dec(top.wault), unit: "år", note: "Vægtet efter leje" },
        { label: "LTV", value: pct(top.ltv), unit: "%", note: `Gæld ${mio(top.debt)} mio. DKK` },
        { label: "ICR", value: dec(top.icr), unit: "x", note: "NOI / renter" },
      ],
      chart: noiChart("NOI pr. kvartal", top.quarterly_noi),
      table: {
        title: "Lejemål efter årlig leje",
        columns: ["Lejer", "Areal", "Årlig leje", "Udløb"],
        numeric: [false, true, true, true],
        rows: [...top.leases].sort((a, b) => b.annual_rent - a.annual_rent)
          .map((l) => [l.tenant_name, sqm(l.leased_sqm), `${mio(l.annual_rent)} mio.`, l.lease_end ? l.lease_end.slice(0, 4) : "Løbende"]),
      },
    });
  }

  return reports.map((r) => ({ status: "ready", ...r }));
}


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
  const companyName = () => window.__ORG_THEME__?.companyName?.trim() || brandName();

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
  // null = henter endnu; [] = ingen porteføljedata (eller fejl, se loadError).
  let reports = null;
  let loadError = false;

  // ---------- Liste ----------

  function renderList() {
    const head = el("div", "reports-head");
    head.append(el("h2", "reports-title", "Rapporter"), el("p", "reports-subtitle", "Automatisk genererede rapporter på tværs af din portefølje"));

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

    const empty = el("p", "reports-empty", reports.length ? "Ingen rapporter af denne type endnu." : "Der er ingen porteføljedata for din organisation endnu.");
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
    footer.append(el("span", "", "Genereret automatisk af NAVAI"), el("span", "", formatReportDate(report.date)));

    const body = el("div", "report-body");
    body.append(summary, kpis, chart(report.chart), table(report.table));
    paper.append(header, body, footer);
    scroll.replaceChildren(back, paper);
    renderIcons();
  }

  // ---------- Routing inden for modulet ----------

  function renderStatus(text) {
    const head = el("div", "reports-head");
    head.append(el("h2", "reports-title", "Rapporter"), el("p", "reports-subtitle", "Automatisk genererede rapporter på tværs af din portefølje"));
    scroll.replaceChildren(head, el("p", "reports-empty", text));
  }

  function route() {
    const [module, id] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "reports") return;
    if (reports === null) {
      renderStatus(loadError ? "Rapporterne kunne ikke hentes. Prøv igen om lidt." : "Henter rapporter…");
      document.title = `Rapporter · ${brandName()}`;
      return;
    }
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

  async function load() {
    try {
      const res = await fetch("/api/reports/portfolio");
      if (res.status === 401) return void (window.location.href = "/login");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      reports = data.kpis ? buildReports(data, companyName()) : [];
    } catch (err) {
      console.error("Kunne ikke hente porteføljedata til rapporter:", err);
      loadError = true;
    }
    route();
  }

  window.addEventListener("hashchange", route);
  route();
  load();
}
