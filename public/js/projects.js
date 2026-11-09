// Projekter-modulet: tællerkort og organisationens projekter fra /api/projects i kolonner efter status, og en
// detaljevisning pr. projekt (#projects/<id>) med tilbud, linjeposter mod faktiske tal og koblede fakturaer.
// navigation.js kalder initProjects(section) første gang modulet vises. ProjectUi bruges også af reports.js og actions.js.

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
  const { el, icon } = UiHelpers;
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
      <h1 class="module-title">Projekter</h1>
    </header>
    <div class="module-scroll projects" id="projects-scroll"></div>`;
  const scroll = section.querySelector("#projects-scroll");

  // ---------- Oversigt: tællerkort og projekter i kolonner efter status ----------

  // Kolonnerne svarer til API'ets statusgrupper; "ny" dækker ny, tilbud sendt og accepteret.
  const BOARD = [
    { group: "ny", label: "Leads", tone: "lead", empty: "Ingen nye henvendelser." },
    { group: "i_gang", label: "Igangværende", tone: "active", empty: "Ingen projekter i gang." },
    { group: "afsluttet", label: "Afsluttet", tone: "done", empty: "Ingen afsluttede projekter endnu." },
    { group: "annulleret", label: "Tabt", tone: "lost", empty: "Ingen tabte projekter." },
  ];
  // Mange importerede projekter kan ligge i Afsluttet; kolonnerne viser de første og resten på klik.
  const COLUMN_LIMIT = 20;
  const state = { projects: null, summary: null, error: null, search: "", expanded: new Set() };
  let listView = null;

  const matches = (p, term) => [p.title, p.address, p.customer?.name, p.type].some((v) => v?.toLowerCase().includes(term));
  // Afsluttede efter afslutningsdato, resten som API'et leverer dem (nyeste først).
  const completedFirst = (a, b) => (b.completedAt ?? b.createdAt).localeCompare(a.completedAt ?? a.createdAt);

  function newProject() {
    ChatApp.draftInChat("Opret et nyt projekt: ");
  }

  // Overskrift og søgning bygges én gang, så søgefeltet beholder fokus; kun tællerkort og kolonner bygges om.
  function buildListView() {
    const head = el("div", "projects-head");
    const titles = el("div");
    titles.append(el("h2", "reports-title", "Projekter"), el("p", "reports-subtitle", "Leads, igangværende og afsluttede projekter med økonomi"));
    const create = el("button", "button");
    create.type = "button";
    create.title = "Åbner chatten med beskeden klar til at sende";
    create.append(icon("plus"), "Opret nyt projekt");
    create.addEventListener("click", newProject);
    head.append(titles, create);

    const summary = el("div", "kpi-grid projects-summary");
    summary.setAttribute("aria-live", "polite");

    const toolbar = el("div", "projects-toolbar");
    const search = el("label", "projects-search");
    const input = el("input");
    input.type = "search";
    input.placeholder = "Søg i navn, adresse, kunde eller type";
    input.setAttribute("aria-label", "Søg i projekter");
    input.autocomplete = "off";
    input.value = state.search;
    input.addEventListener("input", () => {
      state.search = input.value.trim();
      renderBoard();
    });
    search.append(icon("search"), input);
    toolbar.append(search);

    const board = el("div", "project-board");
    listView = { root: [head, summary, toolbar, board], summary, board };
  }

  // ----- Tællerkort -----

  function summaryCard(label, value, note) {
    const card = el("div", "kpi fade-in");
    card.append(el("p", "kpi-label", label), el("p", "kpi-value", value), el("p", "kpi-note", note));
    return card;
  }

  function skeletonCard(className) {
    const card = el("div", `${className} skeleton-card`);
    card.setAttribute("aria-hidden", "true");
    card.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line"));
    return card;
  }

  function renderSummary() {
    const s = state.summary;
    if (!s) {
      listView.summary.setAttribute("aria-busy", "true");
      return listView.summary.replaceChildren(...[1, 2, 3, 4].map(() => skeletonCard("kpi")));
    }
    listView.summary.removeAttribute("aria-busy");
    listView.summary.replaceChildren(
      summaryCard("Aktive projekter", String(s.active), "I gang lige nu"),
      summaryCard("Leads", String(s.leads), "Nye, med tilbud sendt eller accepteret"),
      summaryCard("Samlet estimeret værdi", dkk(s.estimatedTotal), "Tilbud ekskl. moms, uden tabte"),
      summaryCard("Samlet faktureret", dkk(s.invoicedTotal), s.outstandingTotal ? `Inkl. moms · ${dkk(s.outstandingTotal)} udestående` : "Inkl. moms · intet udestående"),
    );
  }

  // ----- Projektkort -----

  function cardDate(p) {
    if (p.statusGroup === "afsluttet" && p.completedAt) return `Afsluttet ${date(p.completedAt)}`;
    if (p.statusGroup === "i_gang" && p.deadline) return `Deadline ${date(p.deadline)}`;
    return `Oprettet ${date(p.createdAt)}`;
  }

  function moneyRow(label, value, className = "") {
    const row = el("div", `money-row ${className}`.trim());
    row.append(el("dt", "", label), el("dd", "", value));
    return row;
  }

  // Estimeret er tilbudsprisen ekskl. moms; faktureret og udestående er koblede fakturaer inkl. moms.
  function moneyList(p) {
    const invoicing = p.invoicing;
    if (!p.quote && !invoicing) return el("p", "money-empty", "Ingen økonomidata");
    const dl = el("dl", "money");
    dl.append(moneyRow("Estimeret", p.quote ? dkk(p.quote.amount) : "–"));
    dl.append(moneyRow("Faktureret", invoicing ? dkk(invoicing.invoiced) : "–"));
    if (invoicing) {
      const overdue = invoicing.overdue > 0;
      const row = moneyRow("Udestående", dkk(invoicing.outstanding), overdue ? "overdue" : "");
      if (overdue) row.title = `${dkk(invoicing.overdue)} er forfaldent`;
      dl.append(row);
    }
    return dl;
  }

  function projectCard(p, tone, index) {
    const item = el("li", "project-card fade-in");
    // Kortene toner ind efter hinanden, men højst et halvt sekund i alt.
    item.style.setProperty("--delay", `${Math.min(index, 10) * 40}ms`);
    const link = el("a", "project-card-link");
    link.href = `#projects/${p.id}`;
    const top = el("div", "project-card-top");
    top.append(el("span", "project-card-title", p.title), el("span", `status-pill tone-${tone}`, ProjectUi.statusName(p.status)));
    const meta = el("p", "project-card-meta");
    meta.append(el("span", "", p.customer?.name || "Ingen kunde"), el("span", "project-card-date", cardDate(p)));
    link.append(top, meta, moneyList(p));
    item.append(link);
    return item;
  }

  // ----- Kolonner -----

  function column(def, projects) {
    const col = el("section", `project-column tone-${def.tone}`);
    const headingId = `project-column-${def.group}`;
    col.setAttribute("aria-labelledby", headingId);
    const head = el("header", "project-column-head");
    const title = el("h3", "", def.label);
    title.id = headingId;
    head.append(el("span", "tone-dot"), title, el("span", "project-column-count", projects ? String(projects.length) : ""));
    col.append(head);

    if (!projects) {
      const list = el("div", "project-cards");
      list.append(...[1, 2, 3].map(() => skeletonCard("project-card")));
      col.append(list);
      return col;
    }
    if (!projects.length) {
      col.append(el("p", "project-column-empty", state.search ? "Ingen matcher søgningen." : def.empty));
      return col;
    }
    const showAll = state.expanded.has(def.group);
    const visible = showAll ? projects : projects.slice(0, COLUMN_LIMIT);
    const list = el("ul", "project-cards");
    list.append(...visible.map((p, i) => projectCard(p, def.tone, i)));
    col.append(list);
    if (projects.length > COLUMN_LIMIT) {
      const more = el("button", "project-column-more", showAll ? "Vis færre" : `Vis alle ${projects.length}`);
      more.type = "button";
      more.addEventListener("click", () => {
        if (showAll) state.expanded.delete(def.group);
        else state.expanded.add(def.group);
        renderBoard();
      });
      col.append(more);
    }
    return col;
  }

  function renderBoard() {
    const board = listView.board;
    board.classList.remove("is-empty");
    if (state.error) return board.replaceChildren(el("p", "projects-empty", state.error));
    if (!state.projects) {
      board.setAttribute("aria-busy", "true");
      return board.replaceChildren(...BOARD.map((def) => column(def, null)));
    }
    board.removeAttribute("aria-busy");
    if (!state.projects.length) {
      const empty = el("div", "projects-empty");
      const button = el("button", "button secondary small", "Importér historiske projekter i chatten");
      button.type = "button";
      button.addEventListener("click", () => ChatApp.draftInChat("Jeg vil importere mine historiske projekter fra en Excel-fil."));
      empty.append(el("p", "", "Der er ingen projekter endnu. Opret et projekt eller importér dine historiske projekter."), button);
      board.classList.add("is-empty");
      return board.replaceChildren(empty);
    }
    const term = state.search.toLowerCase();
    const visible = term ? state.projects.filter((p) => matches(p, term)) : state.projects;
    board.replaceChildren(
      ...BOARD.map((def) => {
        const projects = visible.filter((p) => p.statusGroup === def.group);
        if (def.group === "afsluttet") projects.sort(completedFirst);
        return column(def, projects);
      }),
    );
  }

  async function loadProjects() {
    try {
      const res = await fetch("/api/projects");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projekterne kunne ikke hentes (${res.status}).`);
      state.projects = data.projects;
      state.summary = data.summary;
      state.error = null;
    } catch (err) {
      console.warn("Projekter kunne ikke hentes:", err);
      state.error = err.message || "Projekterne kunne ikke hentes.";
    }
    if (currentId() === null) {
      renderSummary();
      renderBoard();
    }
  }

  function renderList() {
    if (!listView) buildListView();
    scroll.replaceChildren(...listView.root);
    renderSummary();
    renderBoard();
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
    if (!invoices.length) return el("p", "projects-empty", "Ingen fakturaer er koblet til projektet. Bed chatten om at koble en faktura, eller kør automatisk kobling.");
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
    back.append(icon("arrow-left"), "Tilbage til projekter");

    const head = el("div", "project-detail-head");
    const titles = el("div");
    titles.append(el("h2", "", project.title), el("span", "status-pill", ProjectUi.statusName(project.status)));
    const actions = el("div", "project-actions");
    const chat = el("button", "button");
    chat.type = "button";
    chat.append(icon("message-square"), "Åbn i chat");
    chat.addEventListener("click", () =>
      ChatApp.draftInChat(`Jeg vil arbejde videre med projektet "${project.title}"${project.address ? ` (${project.address})` : ""}, projekt-id ${project.id}. `),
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
    else quotes.append(el("p", "projects-empty", "Projektet har ingen tilbud endnu."));

    const invoices = el("section", "project-section");
    invoices.append(el("h3", "report-h", `Koblede fakturaer (${project.invoices.length})`), invoicesTable(project.invoices));

    const notes = project.notes ? el("section", "project-section") : null;
    if (notes) notes.append(el("h3", "report-h", "Noter"), el("p", "report-text", project.notes));

    scroll.replaceChildren(...[back, head, factList, quotes, invoices, notes].filter(Boolean));
    renderIcons();
  }

  async function loadDetail(id) {
    scroll.replaceChildren(el("p", "projects-empty", "Henter projektet…"));
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projektet kunne ikke hentes (${res.status}).`);
      if (currentId() !== id) return;
      renderDetail(data);
      document.title = `${data.title} · ${brandName()}`;
    } catch (err) {
      console.warn("Projektet kunne ikke hentes:", err);
      if (currentId() !== id) return;
      const back = el("a", "report-back");
      back.href = "#projects";
      back.append(icon("arrow-left"), "Tilbage til projekter");
      scroll.replaceChildren(back, el("p", "projects-empty", err.message || "Projektet kunne ikke hentes."));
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
      document.title = `Projekter · ${brandName()}`;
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
