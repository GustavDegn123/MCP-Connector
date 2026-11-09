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
  const { el, icon, emptyState } = UiHelpers;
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
  // Afsluttet og Tabt er historik: kompakte kort og kun de nyeste, indtil man folder kolonnen ud.
  const BOARD = [
    { group: "ny", label: "Leads", tone: "lead", empty: "Ingen nye henvendelser.", limit: 20 },
    { group: "i_gang", label: "Igangværende", tone: "active", empty: "Ingen projekter i gang.", limit: 20 },
    { group: "afsluttet", label: "Afsluttet", tone: "done", empty: "Ingen afsluttede projekter endnu.", limit: 5, compact: true },
    { group: "annulleret", label: "Tabt", tone: "lost", empty: "Ingen tabte projekter.", limit: 5, compact: true },
  ];
  // Tone pr. statusgruppe, så status-badges har samme farve som kolonnen.
  const GROUP_TONES = Object.fromEntries(BOARD.map((def) => [def.group, def.tone]));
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

  // Samme tal som API'ets summary; bruges, hvis serveren er ældre end feltet (fx en dev-server, der ikke er genstartet).
  function summarize(projects) {
    const sum = (list, value) => list.reduce((total, p) => total + (value(p) ?? 0), 0);
    return {
      leads: projects.filter((p) => p.statusGroup === "ny").length,
      active: projects.filter((p) => p.statusGroup === "i_gang").length,
      estimatedTotal: sum(projects.filter((p) => p.statusGroup !== "annulleret"), (p) => p.quote?.amount),
      invoicedTotal: sum(projects, (p) => p.invoicing?.invoiced),
      outstandingTotal: sum(projects, (p) => p.invoicing?.outstanding),
    };
  }

  function renderSummary() {
    const s = state.summary;
    if (state.error) {
      listView.summary.removeAttribute("aria-busy");
      return listView.summary.replaceChildren();
    }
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

  // Én linje med navn og beløb, én med kunde og dato. Afsluttede viser det fakturerede, ellers tilbudsprisen.
  function compactCard(p, index) {
    const item = el("li", "project-card compact fade-in");
    item.style.setProperty("--delay", `${Math.min(index, 10) * 40}ms`);
    const link = el("a", "project-card-link");
    link.href = `#projects/${p.id}`;
    const amount = p.statusGroup === "afsluttet" && p.invoicing ? p.invoicing.invoiced : p.quote?.amount;
    const top = el("div", "project-card-top");
    top.append(el("span", "project-card-title", p.title), el("span", "project-card-amount", typeof amount === "number" ? dkk(amount) : "–"));
    const meta = el("p", "project-card-meta");
    meta.append(el("span", "", p.customer?.name || "Ingen kunde"), el("span", "project-card-date", date(p.completedAt ?? p.createdAt)));
    link.append(top, meta);
    item.append(link);
    return item;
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
    const visible = showAll ? projects : projects.slice(0, def.limit);
    // Udfoldet scroller kolonnen selv, så den ikke bliver længere end de andre.
    const list = el("ul", showAll ? "project-cards expanded" : "project-cards");
    list.append(...visible.map((p, i) => (def.compact ? compactCard(p, i) : projectCard(p, def.tone, i))));
    col.append(list);
    if (projects.length > def.limit) {
      const more = el("button", "project-column-more", showAll ? "Vis færre" : `Vis alle (${projects.length})`);
      more.setAttribute("aria-expanded", String(showAll));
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
    if (state.error) {
      board.classList.add("is-empty");
      board.replaceChildren(emptyState({ icon: "triangle-alert", title: "Projekterne kunne ikke hentes", text: state.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: loadProjects } }));
      return renderIcons();
    }
    if (!state.projects) {
      board.setAttribute("aria-busy", "true");
      return board.replaceChildren(...BOARD.map((def) => column(def, null)));
    }
    board.removeAttribute("aria-busy");
    if (!state.projects.length) {
      board.classList.add("is-empty");
      board.replaceChildren(
        emptyState({
          icon: "folder-plus",
          title: "Ingen projekter endnu",
          text: "Opret dit første projekt, eller importér dine historiske projekter fra Excel, så tilbud kan bygge på jeres egne priser.",
          action: { label: "Opret dit første projekt", icon: "plus", onClick: newProject },
        }),
      );
      return renderIcons();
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
      state.summary = data.summary ?? summarize(data.projects ?? []);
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

  const timeFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  // Tidsstempler med klokkeslæt ("20. okt 2026 kl. 14.05"); rene datoer som date().
  const dateTime = (value) =>
    !value ? "–" : /^\d{4}-\d{2}-\d{2}$/.test(value) ? date(value) : timeFormat.format(new Date(value)).replace(/([a-zæøå])\./, "$1").replace(", ", " kl. ");
  const SOURCE_TEXT = { manual: "Oprettet manuelt", inbox: "Oprettet fra en henvendelse i indbakken", import: "Importeret fra historiske projekter" };
  const INVOICE_TONES = { paid: "done", overdue: "danger", sent: "active", draft: "lost" };

  function backLink() {
    const back = el("a", "report-back");
    back.href = "#projects";
    back.append(icon("arrow-left"), "Tilbage til projekter");
    return back;
  }

  function detailSection(title, count, ...children) {
    const node = el("section", "detail-section");
    const head = el("h3", "detail-section-title", title);
    if (typeof count === "number") head.append(el("span", "detail-count", String(count)));
    node.append(head, ...children);
    return node;
  }

  // Række med ikon, label og værdi; tomme værdier udelades. href gør værdien til et link (mail, telefon).
  function infoRow(iconName, label, value, href) {
    if (value === null || value === undefined || value === "" || value === "–") return null;
    const row = el("div", "info-row");
    const text = el("div", "info-text");
    const valueNode = href ? el("a", "info-value", value) : el("span", "info-value", value);
    if (href) valueNode.href = href;
    text.append(el("span", "info-label", label), valueNode);
    row.append(el("span", "info-icon"), text);
    row.firstChild.append(icon(iconName));
    return row;
  }

  function infoCard(title, iconName, rows, emptyText) {
    const card = el("section", "detail-card info-card");
    const head = el("h3", "detail-card-title");
    head.append(icon(iconName), title);
    const filled = rows.filter(Boolean);
    card.append(head, ...(filled.length ? filled : [el("p", "detail-muted", emptyText)]));
    return card;
  }

  function stat(label, value, note, className = "") {
    const node = el("div", `detail-stat ${className}`.trim());
    node.append(el("span", "detail-stat-label", label), el("span", "detail-stat-value", value));
    if (note) node.append(el("span", "detail-stat-note", note));
    return node;
  }

  function economyStrip(project) {
    const strip = el("div", "detail-stats");
    const invoicing = project.invoicing;
    strip.append(
      stat("Tilbudspris", project.quote ? dkk(project.quote.amount) : "–", "Ekskl. moms"),
      stat("Faktureret", invoicing ? dkk(invoicing.invoiced) : "–", invoicing ? `${invoicing.invoiceCount} ${invoicing.invoiceCount === 1 ? "faktura" : "fakturaer"} · inkl. moms` : "Ingen fakturaer"),
      stat("Udestående", invoicing ? dkk(invoicing.outstanding) : "–", invoicing?.overdue ? `${dkk(invoicing.overdue)} forfaldent` : "Inkl. moms", invoicing?.overdue ? "danger" : ""),
    );
    const deviation = project.actuals?.deviationPct;
    const cls = deviationClass(deviation);
    strip.append(stat("Faktisk afvigelse", project.actuals ? percent(deviation) : "–", project.actuals ? `Kostpris ${dkk(project.actuals.actualCost)}` : "Ingen faktiske tal", cls ? `deviation-${cls}` : ""));
    return strip;
  }

  function pdfButton(quote, label = "Generér PDF") {
    const link = el("a", "button secondary small");
    link.href = `/api/quotes/${encodeURIComponent(quote.id)}/pdf`;
    link.setAttribute("download", "");
    link.append(icon("file-down"), label);
    return link;
  }

  function quoteBlock(quote) {
    const block = el("article", "detail-card quote-card");
    const head = el("div", "quote-head");
    const title = el("div", "quote-title");
    const name = el("h4", "", `Tilbud v${quote.version}`);
    title.append(name, el("span", "status-pill", ProjectUi.quoteStatusName(quote.status)));
    if (quote.isRepresentative && quote.status !== "accepteret") title.append(el("span", "quote-flag", "Gældende"));
    const meta = el("p", "quote-meta", quote.acceptedAt ? `Accepteret ${dateTime(quote.acceptedAt)}` : quote.sentAt ? `Sendt ${dateTime(quote.sentAt)}` : `Oprettet ${dateTime(quote.createdAt)}`);
    const titles = el("div");
    titles.append(title, meta);
    head.append(titles, pdfButton(quote, "PDF"));

    const wrap = el("div", "detail-table-wrap");
    const table = el("table", "detail-table");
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
      tr.append(
        el("td", "title-cell", item.description),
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
        el("td", "", `Faktiske tal for ${quote.actuals.basedOnItems} af ${quote.items.length} linjer`),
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
    if (!quote.items.length) wrap.replaceChildren(el("p", "detail-muted", "Tilbuddet har ingen linjeposter."));

    // Totalen står tydeligt under tabellen: timer og materialer som grundlag, tilbudsprisen fremhævet.
    const totals = el("div", "quote-totals");
    const basis = el("p", "quote-basis", `${number(quote.totals.estimatedHours)} timer · materialer ${dkk(quote.totals.materials)} · linjer ${dkk(quote.totals.lines)}`);
    const total = el("p", "quote-total");
    total.append(el("span", "", "Tilbudspris ekskl. moms"), el("strong", "", dkk(quote.amount)));
    totals.append(basis, total);

    block.append(head, wrap, totals);
    if (quote.notes) block.append(el("p", "quote-notes", quote.notes));
    return block;
  }

  function invoiceCard(invoice) {
    const card = el("article", "detail-card invoice-card");
    const top = el("div", "invoice-top");
    const title = el("span", "invoice-number");
    title.append(icon("receipt"), invoice.number ? `Faktura ${invoice.number}` : "Faktura uden nr.");
    top.append(title, el("span", `status-pill tone-${INVOICE_TONES[invoice.status] || "lost"}`, ProjectUi.invoiceStatusName(invoice.status)));
    const amount = el("p", "invoice-amount", invoice.currency && invoice.currency !== "DKK" ? `${number(invoice.amount)} ${invoice.currency}` : dkk(invoice.amount));
    const meta = el("p", "invoice-meta", [ProjectUi.sourceName(invoice.source), date(invoice.invoiceDate), invoice.paidDate ? `betalt ${date(invoice.paidDate)}` : invoice.dueDate ? `forfald ${date(invoice.dueDate)}` : null].filter((v) => v && v !== "–").join(" · "));
    card.append(top, amount, meta);
    return card;
  }

  function invoicesSection(project) {
    if (project.invoices.length) {
      const grid = el("div", "invoice-grid");
      grid.append(...project.invoices.map(invoiceCard));
      return detailSection("Koblede fakturaer", project.invoices.length, grid, el("p", "detail-hint", "Beløb inkl. moms"));
    }
    const empty = el("div", "detail-card detail-empty");
    const text = el("div");
    text.append(el("p", "detail-empty-title", "Ingen fakturaer koblet endnu"), el("p", "detail-muted", "Kobl en faktura fra Dinero eller e-conomic, så projektets økonomi bliver komplet."));
    const button = el("button", "button secondary small", "Kobl faktura i chatten");
    button.type = "button";
    button.addEventListener("click", () => ChatApp.draftInChat(`Find og kobl fakturaen til projektet "${project.title}", projekt-id ${project.id}. `));
    empty.append(el("span", "detail-empty-icon"), text, button);
    empty.firstChild.append(icon("receipt"));
    return detailSection("Koblede fakturaer", 0, empty);
  }

  // Noter er fritekst: én linje pr. afsnit, og ISO-datoer/-tidsstempler i teksten vises som danske datoer.
  function notesSection(project) {
    const box = el("div", "detail-card notes-card");
    const ISO = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
    for (const line of project.notes.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
      box.append(el("p", "note-line", line.replace(ISO, (match) => (Number.isNaN(new Date(match).getTime()) ? match : dateTime(match.length === 10 ? match : new Date(match).toISOString())))));
    }
    const meta = el("p", "notes-meta");
    meta.append(icon("clock"), `Projekt oprettet ${dateTime(project.createdAt)}`);
    box.append(meta);
    return detailSection("Noter", null, box);
  }

  const TIMELINE = {
    created: { icon: "folder-plus", text: (e) => SOURCE_TEXT[e.source] || "Projektet blev oprettet" },
    quote_created: { icon: "file-text", text: (e) => `Tilbud v${e.quoteVersion} oprettet` },
    quote_sent: { icon: "send", text: (e) => `Tilbud v${e.quoteVersion} sendt til kunden` },
    quote_accepted: { icon: "circle-check", text: (e) => `Tilbud v${e.quoteVersion} accepteret`, tone: "done" },
    followup: { icon: "bell", text: (e) => `Opfølgning nr. ${e.followupNumber} sendt${e.quoteVersion ? ` på tilbud v${e.quoteVersion}` : ""}` },
    invoice: { icon: "receipt", text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} udstedt${typeof e.amount === "number" ? ` (${dkk(e.amount)})` : ""}` },
    invoice_paid: { icon: "banknote", text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} betalt`, tone: "done" },
    completed: { icon: "flag", text: () => "Projektet blev afsluttet", tone: "done" },
  };

  // Mails om projektet (InboxUi i mail-ui.js): henvendelsen, det blev oprettet fra, og kundesvar på dets tilbud.
  function mailsSection(project) {
    const list = el("div");
    const node = detailSection("Mails", null, list);
    const title = node.querySelector(".detail-section-title");
    let items = null;
    const render = () => {
      title.querySelector(".detail-count")?.remove();
      if (items) title.append(el("span", "detail-count", String(items.length)));
      if (!items) {
        const skeleton = el("ul", "skeleton-list");
        skeleton.append(...UiHelpers.skeletons(2, "li"));
        return list.replaceChildren(skeleton);
      }
      if (!items.length) return list.replaceChildren(el("p", "detail-muted", "Ingen mails er koblet til projektet. Projekter, der er oprettet fra en henvendelse, viser mailen her sammen med kundens svar."));
      const ul = el("ul", "mail-list");
      ul.append(
        ...items.map((item) =>
          InboxUi.row(item, {
            showProject: false,
            onChanged: (updated) => {
              items = items.map((i) => (i.id === updated.id ? updated : i));
              render();
            },
          }),
        ),
      );
      list.replaceChildren(ul);
      renderIcons();
    };
    render();
    InboxUi.listForProject(project.id)
      .then((loaded) => {
        items = loaded;
        render();
      })
      .catch((err) => {
        console.warn("Projektets mails kunne ikke hentes:", err);
        list.replaceChildren(el("p", "detail-muted", err.message || "Mailene kunne ikke hentes."));
      });
    return node;
  }

  // Dokumenter koblet til projektet (DocumentUi i document-ui.js): hentes efter resten af siden, så detaljen ikke venter på dem.
  function documentsSection(project) {
    const body = el("div", "detail-documents");
    const node = detailSection("Dokumenter", null, body);
    const title = node.querySelector(".detail-section-title");
    let docs = null;

    const render = () => {
      title.querySelector(".detail-count")?.remove();
      if (docs) title.append(el("span", "detail-count", String(docs.length)));
      if (!docs) {
        const grid = el("ul", "doc-grid");
        for (let i = 0; i < 3; i++) {
          const tile = el("li", "doc-tile");
          tile.setAttribute("aria-hidden", "true");
          tile.append(el("span", "doc-thumb skeleton"));
          grid.append(tile);
        }
        return list.replaceChildren(grid);
      }
      if (!docs.length) return list.replaceChildren(el("p", "detail-muted", "Ingen dokumenter er koblet til projektet endnu."));
      const grid = el("ul", "doc-grid");
      grid.append(
        ...docs.map((doc) =>
          DocumentUi.card(doc, {
            onDeleted: (deleted) => {
              docs = docs.filter((d) => d.id !== deleted.id);
              render();
            },
          }),
        ),
      );
      list.replaceChildren(grid);
      renderIcons();
    };

    const list = el("div");
    const zone = DocumentUi.uploadZone({
      projectId: project.id,
      compact: true,
      onUploaded: (doc) => {
        docs = [doc, ...(docs || [])];
        render();
      },
    });
    body.append(list, zone.element);
    render();
    DocumentUi.list(`?projectId=${encodeURIComponent(project.id)}`)
      .then((loaded) => {
        docs = loaded;
        render();
      })
      .catch((err) => {
        console.warn("Projektets dokumenter kunne ikke hentes:", err);
        list.replaceChildren(el("p", "detail-muted", err.message || "Dokumenterne kunne ikke hentes."));
      });
    return node;
  }

  function timelineSection(project) {
    const list = el("ol", "timeline");
    for (const event of project.timeline || []) {
      const def = TIMELINE[event.kind];
      if (!def) continue;
      const item = el("li", `timeline-item${def.tone ? ` tone-${def.tone}` : ""}`);
      const marker = el("span", "timeline-marker");
      marker.append(icon(def.icon));
      const body = el("div", "timeline-body");
      const time = el("time", "timeline-time", dateTime(event.at));
      time.dateTime = event.at;
      body.append(el("p", "timeline-text", def.text(event)), time);
      item.append(marker, body);
      list.append(item);
    }
    return detailSection("Aktivitet", null, list.children.length ? list : el("p", "detail-muted", "Ingen historik endnu."));
  }

  function renderDetail(project) {
    const tone = GROUP_TONES[project.statusGroup] || "lead";
    const head = el("header", "detail-head");
    const titles = el("div", "detail-titles");
    const titleRow = el("div", "detail-title-row");
    titleRow.append(el("h2", "", project.title), el("span", `status-pill tone-${tone}`, ProjectUi.statusName(project.status)));
    const sub = [project.address, project.type, project.squareMeters ? number(project.squareMeters, " m²") : null].filter(Boolean).join(" · ");
    titles.append(titleRow);
    if (sub) titles.append(el("p", "detail-sub", sub));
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
    const cards = el("div", "detail-info");
    cards.append(
      infoCard(
        "Kunde",
        "user",
        customer
          ? [
              infoRow("building-2", "Navn", customer.name),
              infoRow("user", "Kontaktperson", customer.contactPerson),
              infoRow("mail", "E-mail", customer.email, customer.email ? `mailto:${customer.email}` : null),
              infoRow("phone", "Telefon", customer.phone, customer.phone ? `tel:${customer.phone.replace(/\s+/g, "")}` : null),
              infoRow("map-pin", "Adresse", customer.address),
            ]
          : [],
        "Projektet har ingen kunde tilknyttet.",
      ),
      infoCard(
        "Projekt",
        "clipboard-list",
        [
          infoRow("map-pin", "Adresse", project.address),
          infoRow("tag", "Type", project.type),
          infoRow("ruler", "Areal", project.squareMeters ? number(project.squareMeters, " m²") : null),
          infoRow("calendar", "Oprettet", date(project.createdAt)),
          infoRow("flag", "Deadline", project.deadline ? date(project.deadline) : null),
          infoRow("circle-check", "Afsluttet", project.completedAt ? date(project.completedAt) : null),
        ],
        "Ingen projektoplysninger.",
      ),
    );

    const quotes = project.quotes.length
      ? detailSection("Tilbud", project.quotes.length, ...project.quotes.map(quoteBlock))
      : detailSection(
          "Tilbud",
          0,
          emptyState({
            compact: true,
            icon: "file-text",
            title: "Ingen tilbud endnu",
            text: "Lad assistenten beregne et tilbud ud fra projektets oplysninger og jeres priser.",
            action: { label: "Lav et tilbud i chatten", icon: "message-square", onClick: () => ChatApp.draftInChat(`Lav et tilbud til projektet "${project.title}", projekt-id ${project.id}. `) },
          }),
        );

    const page = el("div", "project-detail fade-in");
    page.append(...[backLink(), head, economyStrip(project), cards, quotes, invoicesSection(project), project.notes ? notesSection(project) : null, mailsSection(project), documentsSection(project), timelineSection(project)].filter(Boolean));
    scroll.replaceChildren(page);
    renderIcons();
  }

  // Skelet i detaljevisningens form, mens projektet hentes.
  function renderDetailSkeleton() {
    const bar = (cls) => el("span", `skeleton ${cls}`);
    const page = el("div", "project-detail");
    page.setAttribute("aria-busy", "true");
    const head = el("div", "detail-head");
    const titles = el("div", "detail-titles skeleton-stack");
    titles.append(bar("skeleton-line title"), bar("skeleton-line short"));
    head.append(titles);
    const stats = el("div", "detail-stats");
    stats.append(...[1, 2, 3, 4].map(() => skeletonCard("detail-stat")));
    const cards = el("div", "detail-info");
    cards.append(...[1, 2].map(() => skeletonCard("detail-card")));
    const quote = el("div", "detail-card skeleton-stack");
    quote.append(bar("skeleton-line short"), ...[1, 2, 3, 4].map(() => bar("skeleton-line")));
    page.append(backLink(), head, stats, cards, quote);
    scroll.replaceChildren(page);
    renderIcons();
  }

  async function loadDetail(id) {
    renderDetailSkeleton();
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projektet kunne ikke hentes (${res.status}).`);
      if (currentId() !== id) return;
      renderDetail(data);
      document.title = `${data.title} · ${APP_NAME}`;
    } catch (err) {
      console.warn("Projektet kunne ikke hentes:", err);
      if (currentId() !== id) return;
      // Samme opbygning som detaljesiden, så tilbage-linket står samme sted.
      const page = el("div", "project-detail");
      page.append(
        backLink(),
        emptyState({ icon: "triangle-alert", title: "Projektet kunne ikke hentes", text: err.message, action: { label: "Prøv igen", icon: "rotate-cw", onClick: () => loadDetail(id) } }),
      );
      scroll.replaceChildren(page);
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
