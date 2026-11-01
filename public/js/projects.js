// Sager-modulet: organisationens sager fra /api/projects med statusfiltre, søgning og sortérbar tabel, og en
// detaljevisning pr. sag (#projects/<id>) med tilbud, linjeposter mod faktiske tal og koblede fakturaer.
// navigation.js kalder initProjects(section) første gang modulet vises. ProjectUi bruges også af reports.js og actions.js.

const ProjectUi = (() => {
  const STATUS_NAMES = { ny: "Ny", tilbud_sendt: "Tilbud sendt", accepteret: "Accepteret", i_gang: "I gang", afsluttet: "Afsluttet", annulleret: "Annulleret" };
  const GROUP_NAMES = { ny: "Ny", i_gang: "Igangværende", afsluttet: "Afsluttet", annulleret: "Annulleret" };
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
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const icon = (name, className = "") => {
    const i = el("i", className);
    i.dataset.lucide = name;
    i.setAttribute("aria-hidden", "true");
    return i;
  };
  const brandName = () => document.getElementById("brand-name").textContent;
  const { dkk, number, date, percent, deviationClass } = ProjectUi;

  function deviationBadge(pct) {
    const cls = deviationClass(pct);
    return cls ? el("span", `deviation ${cls}`, percent(pct)) : el("span", "", "–");
  }

  section.classList.add("module-projects");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Sager</h1>
    </header>
    <div class="module-scroll projects" id="projects-scroll"></div>`;
  const scroll = section.querySelector("#projects-scroll");

  // ---------- Oversigt ----------

  const COLUMNS = [
    { key: "title", label: "Sag" },
    { key: "customer", label: "Kunde" },
    { key: "type", label: "Type" },
    { key: "squareMeters", label: "m²", numeric: true },
    { key: "amount", label: "Tilbud", numeric: true },
    { key: "deadline", label: "Deadline" },
    { key: "status", label: "Status" },
  ];
  const state = { projects: null, counts: {}, error: null, group: "all", search: "", sort: "createdAt", order: "desc" };
  let listView = null;

  const sortValue = (p, key) => {
    if (key === "customer") return p.customer?.name.toLowerCase() ?? null;
    if (key === "amount") return p.quote?.amount ?? null;
    const value = p[key];
    return typeof value === "string" ? value.toLowerCase() : (value ?? null);
  };
  function compare(a, b) {
    const [x, y] = [sortValue(a, state.sort), sortValue(b, state.sort)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const result = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "da");
    return state.order === "asc" ? result : -result;
  }
  const matches = (p, term) => [p.title, p.address, p.customer?.name, p.type].some((v) => v?.toLowerCase().includes(term));

  function newProject() {
    draftInChat("Opret en ny sag: ");
  }

  // Overskrift, filtre og søgning bygges én gang, så søgefeltet beholder fokus; kun tællere og tabel bygges om.
  function buildListView() {
    const head = el("div", "projects-head");
    const titles = el("div");
    titles.append(el("h2", "reports-title", "Sager"), el("p", "reports-subtitle", "Organisationens sager, tilbud og faktiske tal"));
    const create = el("button", "button");
    create.type = "button";
    create.title = "Åbner chatten med beskeden klar til at sende";
    create.append(icon("plus"), "Opret ny sag");
    create.addEventListener("click", newProject);
    head.append(titles, create);

    const toolbar = el("div", "projects-toolbar");
    const chips = el("div", "report-filters");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Filtrér på status");
    const search = el("label", "projects-search");
    const input = el("input");
    input.type = "search";
    input.placeholder = "Søg i adresse, kunde eller type";
    input.setAttribute("aria-label", "Søg i sager");
    input.autocomplete = "off";
    input.value = state.search;
    input.addEventListener("input", () => {
      state.search = input.value.trim();
      renderTable();
    });
    search.append(icon("search"), input);
    toolbar.append(chips, search);

    const body = el("div");
    listView = { root: [head, toolbar, body], chips, body };
  }

  function renderChips() {
    const total = Object.values(state.counts).reduce((sum, n) => sum + n, 0);
    const groups = [["all", "Alle", total], ...Object.entries(ProjectUi.GROUP_NAMES).map(([key, label]) => [key, label, state.counts[key] || 0])];
    listView.chips.replaceChildren(
      ...groups.map(([key, label, count]) => {
        const chip = el("button", "report-filter", label);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(state.group === key));
        chip.append(el("span", "filter-count", String(count)));
        chip.addEventListener("click", () => {
          state.group = key;
          renderChips();
          renderTable();
        });
        return chip;
      }),
    );
  }

  function headerCell(column) {
    const th = el("th", `sortable${column.numeric ? " num" : ""}`);
    if (state.sort === column.key) th.setAttribute("aria-sort", state.order === "asc" ? "ascending" : "descending");
    const button = el("button", "sort-button", column.label);
    button.type = "button";
    button.append(icon(state.sort !== column.key ? "chevrons-up-down" : state.order === "asc" ? "chevron-up" : "chevron-down"));
    button.addEventListener("click", () => {
      // Første klik: tal og datoer størst/nyest først, tekst alfabetisk.
      if (state.sort === column.key) state.order = state.order === "asc" ? "desc" : "asc";
      else state.order = column.numeric || column.key === "deadline" ? "desc" : "asc";
      state.sort = column.key;
      renderTable();
    });
    th.append(button);
    return th;
  }

  function amountCell(p) {
    const td = el("td", "num");
    if (!p.quote) {
      td.textContent = "–";
      return td;
    }
    const cls = deviationClass(p.actuals?.deviationPct);
    const amount = el("span", cls ? `deviation ${cls}` : "", dkk(p.quote.amount));
    if (cls) amount.title = `Faktisk kostpris ${dkk(p.actuals.actualCost)} mod estimeret ${dkk(p.actuals.estimatedCost)} (${percent(p.actuals.deviationPct)})`;
    td.append(amount);
    if (p.actuals) td.append(el("span", "amount-note", `faktisk ${percent(p.actuals.deviationPct)}`));
    return td;
  }

  function row(p) {
    const tr = el("tr");
    const titleCell = el("td", "title-cell");
    const link = el("a", "project-link", p.title);
    link.href = `#projects/${p.id}`;
    titleCell.append(link);
    if (p.address && !p.title.includes(p.address.split(",")[0])) titleCell.append(el("span", "project-sub", p.address));
    tr.append(
      titleCell,
      el("td", "", p.customer?.name || "–"),
      el("td", "", p.type || "–"),
      el("td", "num", number(p.squareMeters)),
      amountCell(p),
      el("td", "", date(p.deadline)),
    );
    const statusCell = el("td");
    statusCell.append(el("span", "status-pill", ProjectUi.statusName(p.status)));
    tr.append(statusCell);
    // Hele rækken er klikbar; linket i titlen er det tilgængelige mål.
    tr.addEventListener("click", (event) => {
      if (!event.target.closest("a")) window.location.hash = `projects/${p.id}`;
    });
    return tr;
  }

  function renderTable() {
    if (state.error) return listView.body.replaceChildren(el("p", "projects-empty", state.error));
    if (!state.projects) return listView.body.replaceChildren(el("p", "projects-empty", "Henter sager…"));
    if (!state.projects.length) {
      const empty = el("div", "projects-empty");
      const button = el("button", "button secondary small", "Importér historiske sager i chatten");
      button.type = "button";
      button.addEventListener("click", () => draftInChat("Jeg vil importere mine historiske sager fra en Excel-fil."));
      empty.append(el("p", "", "Der er ingen sager endnu. Opret en sag eller importér dine historiske sager."), button);
      return listView.body.replaceChildren(empty);
    }
    const term = state.search.toLowerCase();
    const visible = state.projects
      .filter((p) => (state.group === "all" || p.statusGroup === state.group) && (!term || matches(p, term)))
      .sort(compare);

    const wrap = el("div", "report-table-wrap");
    const table = el("table", "report-table projects-table");
    const headRow = el("tr");
    headRow.append(...COLUMNS.map(headerCell));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    tbody.append(...visible.map(row));
    table.append(thead, tbody);
    wrap.append(table);
    listView.body.replaceChildren(visible.length ? wrap : el("p", "projects-empty", "Ingen sager matcher filteret."));
    renderIcons();
  }

  async function loadProjects() {
    try {
      const res = await fetch("/api/projects");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Sagerne kunne ikke hentes (${res.status}).`);
      state.projects = data.projects;
      state.counts = data.counts;
      state.error = null;
    } catch (err) {
      console.warn("Sager kunne ikke hentes:", err);
      state.error = err.message || "Sagerne kunne ikke hentes.";
    }
    if (currentId() === null) {
      renderChips();
      renderTable();
    }
  }

  function renderList() {
    if (!listView) buildListView();
    scroll.replaceChildren(...listView.root);
    renderChips();
    renderTable();
    renderIcons();
  }

  // ---------- Detaljevisning ----------

  function facts(entries) {
    const dl = el("dl", "project-facts");
    for (const [label, value] of entries) {
      if (value === null || value === undefined || value === "" || value === "–") continue;
      const item = el("div");
      item.append(el("dt", "", label), el("dd", "", value));
      dl.append(item);
    }
    return dl;
  }

  function pdfButton(quote, label = "Generér PDF") {
    const link = el("a", "button secondary small");
    link.href = `/api/quotes/${encodeURIComponent(quote.id)}/pdf`;
    link.setAttribute("download", "");
    link.append(icon("file-down"), label);
    return link;
  }

  function quoteBlock(quote) {
    const block = el("section", "quote-block");
    const head = el("div", "quote-head");
    const title = el("h4");
    title.append(`Tilbud v${quote.version}`, el("span", "status-pill", ProjectUi.quoteStatusName(quote.status)), el("span", "", dkk(quote.amount)));
    head.append(title, pdfButton(quote, "PDF"));

    const wrap = el("div", "report-table-wrap");
    const table = el("table", "report-table");
    const headRow = el("tr");
    [["Linjepost"], ["Fag"], ["Timer est.", 1], ["Timer fakt.", 1], ["Kostpris est.", 1], ["Kostpris fakt.", 1], ["Afvigelse", 1]].forEach(([label, numeric]) =>
      headRow.append(el("th", numeric ? "num" : "", label)),
    );
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const item of quote.items) {
      const tr = el("tr");
      const deviation = el("td", "num");
      deviation.append(deviationBadge(item.deviationPct));
      const description = el("td", "title-cell", item.description);
      tr.append(
        description,
        el("td", "", item.trade || "–"),
        el("td", "num", number(item.estimatedHours)),
        el("td", "num", number(item.actualHours)),
        el("td", "num", dkk(item.estimatedCost)),
        el("td", "num", item.actualCost === null ? "–" : dkk(item.actualCost)),
        deviation,
      );
      tbody.append(tr);
    }
    table.append(thead, tbody);
    if (quote.actuals) {
      const foot = el("tfoot");
      const tr = el("tr");
      const deviation = el("td", "num");
      deviation.append(deviationBadge(quote.actuals.deviationPct));
      tr.append(
        el("td", "", `I alt (${quote.actuals.basedOnItems} af ${quote.items.length} linjer med faktiske tal)`),
        el("td"),
        el("td", "num", number(quote.totals.estimatedHours)),
        el("td", "num", number(quote.actuals.hours)),
        el("td", "num", dkk(quote.actuals.estimatedCost)),
        el("td", "num", dkk(quote.actuals.actualCost)),
        deviation,
      );
      foot.append(tr);
      table.append(foot);
    }
    wrap.append(table);
    block.append(head, wrap);
    if (quote.notes) block.append(el("p", "quote-notes", quote.notes));
    return block;
  }

  function invoicesTable(invoices) {
    if (!invoices.length) return el("p", "projects-empty", "Ingen fakturaer er koblet til sagen. Bed chatten om at koble en faktura, eller kør automatisk kobling.");
    const wrap = el("div", "report-table-wrap");
    const table = el("table", "report-table");
    const headRow = el("tr");
    [["Faktura"], ["Kilde"], ["Dato"], ["Beløb inkl. moms", 1], ["Status"]].forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const invoice of invoices) {
      const tr = el("tr");
      const status = el("td");
      status.append(el("span", "status-pill", ProjectUi.invoiceStatusName(invoice.status)));
      tr.append(
        el("td", "", invoice.number ? `Nr. ${invoice.number}` : "Uden nr."),
        el("td", "", ProjectUi.sourceName(invoice.source)),
        el("td", "", date(invoice.invoiceDate)),
        el("td", "num", invoice.currency && invoice.currency !== "DKK" ? `${number(invoice.amount)} ${invoice.currency}` : dkk(invoice.amount)),
        status,
      );
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  function renderDetail(project) {
    const back = el("a", "report-back");
    back.href = "#projects";
    back.append(icon("arrow-left"), "Tilbage til sager");

    const head = el("div", "project-detail-head");
    const titles = el("div");
    titles.append(el("h2", "", project.title), el("span", "status-pill", ProjectUi.statusName(project.status)));
    const actions = el("div", "project-actions");
    const chat = el("button", "button");
    chat.type = "button";
    chat.append(icon("message-square"), "Åbn i chat");
    chat.addEventListener("click", () =>
      draftInChat(`Jeg vil arbejde videre med sagen "${project.title}"${project.address ? ` (${project.address})` : ""}, sags-id ${project.id}. `),
    );
    actions.append(chat);
    const representative = project.quotes.find((q) => q.isRepresentative);
    if (representative) actions.append(pdfButton(representative));
    head.append(titles, actions);

    const customer = project.customer;
    const factList = facts([
      ["Kunde", customer ? [customer.name, customer.contactPerson].filter(Boolean).join(", ") : "–"],
      ["Adresse", project.address],
      ["Type", project.type],
      ["Areal", project.squareMeters ? number(project.squareMeters, " m²") : null],
      ["Deadline", date(project.deadline)],
      ["Oprettet", date(project.createdAt)],
      ["Afsluttet", project.completedAt ? date(project.completedAt) : null],
      ["Tilbudspris", project.quote ? dkk(project.quote.amount) : null],
      ["Faktisk afvigelse", project.actuals ? percent(project.actuals.deviationPct) : null],
    ]);

    const quotes = el("section", "project-section");
    quotes.append(el("h3", "report-h", `Tilbud (${project.quotes.length})`));
    if (project.quotes.length) quotes.append(...project.quotes.map(quoteBlock));
    else quotes.append(el("p", "projects-empty", "Sagen har ingen tilbud endnu."));

    const invoices = el("section", "project-section");
    invoices.append(el("h3", "report-h", `Koblede fakturaer (${project.invoices.length})`), invoicesTable(project.invoices));

    const notes = project.notes ? el("section", "project-section") : null;
    if (notes) notes.append(el("h3", "report-h", "Noter"), el("p", "report-text", project.notes));

    scroll.replaceChildren(...[back, head, factList, quotes, invoices, notes].filter(Boolean));
    renderIcons();
  }

  async function loadDetail(id) {
    scroll.replaceChildren(el("p", "projects-empty", "Henter sagen…"));
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Sagen kunne ikke hentes (${res.status}).`);
      if (currentId() !== id) return;
      renderDetail(data);
      document.title = `${data.title} · ${brandName()}`;
    } catch (err) {
      console.warn("Sagen kunne ikke hentes:", err);
      if (currentId() !== id) return;
      const back = el("a", "report-back");
      back.href = "#projects";
      back.append(icon("arrow-left"), "Tilbage til sager");
      scroll.replaceChildren(back, el("p", "projects-empty", err.message || "Sagen kunne ikke hentes."));
      renderIcons();
    }
  }

  // ---------- Routing inden for modulet: #projects eller #projects/<id> ----------

  function currentId() {
    const [module, id] = window.location.hash.replace(/^#/, "").split("/");
    return module === "projects" && id ? decodeURIComponent(id) : null;
  }

  function route() {
    if (window.location.hash.replace(/^#/, "").split("/")[0] !== "projects") return;
    const id = currentId();
    if (id) {
      loadDetail(id);
    } else {
      renderList();
      document.title = `Sager · ${brandName()}`;
      // Tallene opdateres, når man vender tilbage fra en sag eller fra chatten.
      loadProjects();
    }
    scroll.scrollTop = 0;
  }

  // Modulet nås altid via et hash-link (#projects, #projects/<id>), så hashchange dækker både skift hertil og inden for modulet.
  // Lytteren tilføjes under navigationens egen hashchange-håndtering og fyrer derfor ikke for det første skift; det klarer route() her.
  window.addEventListener("hashchange", route);
  route();
}
