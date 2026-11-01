// Rapporter-modulet: nøgletal for organisationens sager og en tabel over de seneste afsluttede sager med faktisk afvigelse.
// Data fra /api/projects, /api/projects/unbilled og /api/projects/stats; formatering og afvigelsesfarver fra ProjectUi (projects.js).
// navigation.js kalder initReports(section) første gang modulet vises; tallene hentes igen, hver gang modulet åbnes.

// Projekttypen, hvis m²-pris vises som nøgletal.
const REPORT_STATS_TYPE = "fraflytning";
const LATEST_COMPLETED = 10;

function initReports(section) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const brandName = () => document.getElementById("brand-name").textContent;
  const { dkk, percent, date, deviationClass } = ProjectUi;

  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Rapporter</h1>
    </header>
    <div class="module-scroll reports" id="reports-scroll"></div>`;
  const scroll = section.querySelector("#reports-scroll");

  function head() {
    const wrap = el("div", "reports-head");
    wrap.append(el("h2", "reports-title", "Rapporter"), el("p", "reports-subtitle", "Nøgletal på tværs af dine sager"));
    return wrap;
  }

  // href gør kortet til et link (fx til Sager-modulet).
  function kpi({ label, value, unit, note, href }) {
    const card = el(href ? "a" : "div", "kpi");
    if (href) card.href = href;
    const figure = el("p", "kpi-value", value);
    if (unit) figure.append(el("span", "kpi-unit", ` ${unit}`));
    card.append(el("p", "kpi-label", label), figure, el("p", "kpi-note", note));
    return card;
  }

  function latestTable(projects) {
    const section = el("section", "report-section");
    section.append(el("h3", "report-h", `Seneste ${LATEST_COMPLETED} afsluttede sager`));
    if (!projects.length) {
      section.append(el("p", "reports-empty", "Der er ingen afsluttede sager endnu."));
      return section;
    }
    const wrap = el("div", "report-table-wrap");
    const table = el("table", "report-table");
    const headRow = el("tr");
    [["Sag"], ["Kunde"], ["Afsluttet"], ["Tilbud", 1], ["Faktisk kostpris", 1], ["Afvigelse", 1]].forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const p of projects) {
      const tr = el("tr");
      const title = el("td");
      const link = el("a", "project-link", p.title);
      link.href = `#projects/${p.id}`;
      title.append(link);
      const deviation = el("td", "num");
      const cls = deviationClass(p.actuals?.deviationPct);
      deviation.append(cls ? el("span", `deviation ${cls}`, percent(p.actuals.deviationPct)) : el("span", "", "–"));
      tr.append(
        title,
        el("td", "", p.customer?.name || "–"),
        el("td", "", date(p.completedAt)),
        el("td", "num", p.quote ? dkk(p.quote.amount) : "–"),
        el("td", "num", p.actuals ? dkk(p.actuals.actualCost) : "–"),
        deviation,
      );
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    section.append(wrap);
    if (projects.some((p) => p.actuals)) {
      section.append(el("p", "reports-note", "Afvigelsen sammenligner faktisk kostpris med det estimerede for de linjer, der har faktiske tal."));
    }
    return section;
  }

  function onboarding() {
    const box = el("div", "reports-onboarding");
    const button = el("button", "button", "Importér historiske sager i chatten");
    button.type = "button";
    button.addEventListener("click", () => draftInChat("Jeg vil importere mine historiske sager fra en Excel-fil."));
    box.append(el("p", "", "Importér dine historiske sager for at se rapporter her."), button);
    return box;
  }

  async function getJson(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Data kunne ikke hentes (${res.status}).`);
    return data;
  }

  async function load() {
    scroll.replaceChildren(head(), el("p", "reports-empty", "Henter nøgletal…"));
    let projects, unbilled, stats;
    try {
      [{ projects }, unbilled, stats] = await Promise.all([
        getJson("/api/projects"),
        getJson("/api/projects/unbilled"),
        getJson(`/api/projects/stats?type=${encodeURIComponent(REPORT_STATS_TYPE)}`),
      ]);
    } catch (err) {
      console.warn("Nøgletal kunne ikke hentes:", err);
      scroll.replaceChildren(head(), el("p", "reports-empty", err.message || "Nøgletallene kunne ikke hentes."));
      return;
    }
    if (!projects.length) {
      scroll.replaceChildren(head(), onboarding());
      renderIcons();
      return;
    }

    const active = projects.filter((p) => p.statusGroup === "ny" || p.statusGroup === "i_gang");
    const activeValue = active.reduce((sum, p) => sum + (p.quote?.amount ?? 0), 0);
    const perM2 = stats.averages?.quotedPricePerSquareMeter;
    const kpis = el("section", "report-section");
    kpis.append(el("h3", "report-h", "Nøgletal"));
    const grid = el("div", "kpi-grid");
    grid.append(
      kpi({ label: "Aktive sager", value: String(active.length), note: "Nye, med tilbud og i gang", href: "#projects" }),
      kpi({ label: "Tilbudsværdi på aktive sager", value: dkk(activeValue), note: "Ekskl. moms" }),
      kpi({
        label: "Ufaktureret arbejde",
        value: dkk(unbilled.total),
        note: unbilled.count === 1 ? "1 sag uden faktura" : `${unbilled.count} sager uden faktura`,
      }),
      kpi({
        label: `Pris pr. m², ${REPORT_STATS_TYPE}`,
        value: perM2?.value != null ? dkk(perM2.value) : "–",
        note: perM2?.basedOnProjects ? `Gennemsnit af ${perM2.basedOnProjects} afsluttede sager` : "Ingen afsluttede sager af typen endnu",
      }),
    );
    kpis.append(grid);

    const completed = projects
      .filter((p) => p.status === "afsluttet")
      .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
      .slice(0, LATEST_COMPLETED);
    scroll.replaceChildren(head(), kpis, latestTable(completed));
    renderIcons();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "reports") return;
    document.title = `Rapporter · ${brandName()}`;
    load();
  });
}
