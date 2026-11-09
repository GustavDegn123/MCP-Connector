// Dokumenter-modulet: organisationens uploadede dokumenter (/api/documents, DocumentUi i document-ui.js) med upload,
// filtre og projekt-kobling, og under dem en søgning på tværs af de forbundne systemer via /api/search (samme søgning
// som search_everywhere-toolet i chatten). navigation.js kalder initDocuments(section) første gang modulet vises.

const DOCUMENT_ICONS = {
  file: "file-text",
  mail: "mail",
  event: "calendar",
  contact: "user",
  customer: "receipt",
  invoice: "receipt",
  slack: "message-square-text",
};

// De systemer search_everywhere søger i, som de vises under søgefeltet (connector-nøgle → tjenester).
const SEARCHABLE_SOURCES = [
  ["outlook", ["Outlook", "OneDrive"]],
  ["google", ["Gmail", "Google Drive"]],
  ["economic", ["e-conomic"]],
  ["dinero", ["Dinero"]],
  ["slack", ["Slack"]],
];

const MIN_QUERY = 3;

function initDocuments(section) {
  const { el, icon, emptyState } = UiHelpers;
  const sourceBadge = (connector, name) => {
    const badge = el("span", "doc-source");
    badge.append(connectorIcon(connector, 13), name);
    return badge;
  };

  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Dokumenter</h1>
    </header>
    <div class="module-scroll documents-page">
      <div class="doc-hero">
        <h2 class="doc-title">Dokumenter</h2>
        <p class="doc-subtitle">Upload billeder fra opgaver, kontrakter og andet projektmateriale</p>
        <div class="doc-upload"></div>
      </div>
      <section class="doc-library" aria-labelledby="doc-library-title">
        <div class="doc-section-head">
          <h3 class="doc-section-title" id="doc-library-title">Dine dokumenter</h3>
          <div class="doc-filters">
            <select class="doc-filter-kind" aria-label="Filtrér på filtype"><option value="">Alle typer</option></select>
            <select class="doc-filter-project" aria-label="Filtrér på projekt"><option value="">Alle projekter</option><option value="none">Uden projekt</option></select>
          </div>
        </div>
        <div class="doc-library-body" aria-live="polite"></div>
      </section>
      <section class="doc-search-section" aria-labelledby="doc-search-title">
        <h3 class="doc-section-title" id="doc-search-title">Søg i forbundne systemer</h3>
        <p class="doc-search-hint">Find filer, mails, kunder og fakturaer i Outlook, Google, e-conomic, Dinero og Slack.</p>
        <form class="doc-search" role="search">
          <i data-lucide="search" class="doc-search-icon" aria-hidden="true"></i>
          <input type="search" name="q" placeholder="Søg i alle systemer..." aria-label="Søg i alle systemer" autocomplete="off" enterkeyhint="search" maxlength="200">
          <button type="button" class="doc-search-clear" aria-label="Ryd søgning" hidden><i data-lucide="x" aria-hidden="true"></i></button>
          <button type="submit" class="doc-search-submit">Søg</button>
        </form>
        <div class="doc-sources" aria-label="Systemer der søges i"></div>
        <div class="doc-results" aria-live="polite"></div>
      </section>
    </div>`;

  const form = section.querySelector(".doc-search");
  const field = form.elements.q;
  const clear = section.querySelector(".doc-search-clear");
  const results = section.querySelector(".doc-results");
  const sourcesEl = section.querySelector(".doc-sources");
  let searchController = null;
  let searchedNames = [];

  // ---------- Uploadede dokumenter ----------

  const libraryBody = section.querySelector(".doc-library-body");
  const kindFilter = section.querySelector(".doc-filter-kind");
  const projectFilter = section.querySelector(".doc-filter-project");
  kindFilter.append(...Object.entries(DocumentUi.KINDS).map(([key, kind]) => new Option(kind.label, key)));
  const library = { docs: null, projects: [], error: null };

  const zone = DocumentUi.uploadZone({
    onUploaded: (doc) => {
      library.docs = [doc, ...(library.docs || [])];
      renderLibrary();
    },
  });
  section.querySelector(".doc-upload").append(zone.element);

  function visibleDocs() {
    return library.docs.filter(
      (d) =>
        (!kindFilter.value || d.kind === kindFilter.value) &&
        (!projectFilter.value || (projectFilter.value === "none" ? !d.project : d.project?.id === projectFilter.value)),
    );
  }

  function renderLibrary() {
    if (library.error) {
      libraryBody.replaceChildren(emptyState({ icon: "triangle-alert", title: "Dokumenterne kunne ikke hentes", text: library.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: loadLibrary } }));
      return renderIcons();
    }
    if (!library.docs) {
      const grid = el("ul", "doc-grid");
      grid.setAttribute("aria-busy", "true");
      for (let i = 0; i < 4; i++) {
        const tile = el("li", "doc-tile");
        tile.setAttribute("aria-hidden", "true");
        const body = el("div", "doc-tile-body");
        body.append(el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line short"));
        tile.append(el("span", "doc-thumb skeleton"), body);
        grid.append(tile);
      }
      return libraryBody.replaceChildren(grid);
    }
    if (!library.docs.length) {
      libraryBody.replaceChildren(
        emptyState({
          icon: "image-up",
          title: "Ingen dokumenter endnu",
          text: "Upload billeder eller filer for at komme i gang.",
          action: { label: "Vælg filer", icon: "upload", onClick: zone.choose },
        }),
      );
      return renderIcons();
    }
    const docs = visibleDocs();
    if (!docs.length) {
      libraryBody.replaceChildren(emptyState({ compact: true, icon: "filter-x", title: "Ingen dokumenter matcher filteret" }));
      return renderIcons();
    }
    const grid = el("ul", "doc-grid");
    grid.append(
      ...docs.map((doc) =>
        DocumentUi.card(doc, {
          projects: library.projects,
          onChanged: (updated) => {
            library.docs = library.docs.map((d) => (d.id === updated.id ? updated : d));
            renderLibrary();
          },
          onDeleted: (deleted) => {
            library.docs = library.docs.filter((d) => d.id !== deleted.id);
            renderLibrary();
          },
        }),
      ),
    );
    libraryBody.replaceChildren(grid);
    renderIcons();
  }

  // Projekterne bruges til dropdown og filter (alfabetisk); fejler de, kan dokumenterne stadig vises.
  async function loadProjects() {
    try {
      const res = await fetch("/api/projects?sort=title&order=asc");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      library.projects = (await res.json()).projects.map((p) => ({ id: p.id, title: p.title }));
    } catch (err) {
      console.warn("Projekter til dokumenterne kunne ikke hentes:", err);
      library.projects = [];
    }
    const selected = projectFilter.value;
    projectFilter.replaceChildren(new Option("Alle projekter", ""), new Option("Uden projekt", "none"), ...library.projects.map((p) => new Option(p.title, p.id)));
    projectFilter.value = [...projectFilter.options].some((o) => o.value === selected) ? selected : "";
  }

  async function loadLibrary() {
    library.error = null;
    if (!library.docs) renderLibrary();
    try {
      const [docs] = await Promise.all([DocumentUi.list(), loadProjects()]);
      library.docs = docs;
    } catch (err) {
      console.warn("Dokumenter kunne ikke hentes:", err);
      library.error = err.message || "Dokumenterne kunne ikke hentes.";
    }
    renderLibrary();
  }

  kindFilter.addEventListener("change", renderLibrary);
  projectFilter.addEventListener("change", renderLibrary);

  // ---------- Systemer under søgefeltet ----------

  async function loadSources() {
    try {
      const res = await fetch("/api/me");
      if (!res.ok) throw new Error();
      const { connectors = {}, enabledPersonalConnectors: enabled = [] } = await res.json();
      const connected = {
        outlook: Boolean(connectors.outlook),
        google: Boolean(connectors.google?.connected),
        economic: Boolean(connectors.economic?.connected),
        dinero: Boolean(connectors.dinero?.connected),
        slack: Boolean(connectors.slack?.connected),
      };
      const active = SEARCHABLE_SOURCES.filter(([key]) => enabled.includes(key) && connected[key]);
      searchedNames = active.flatMap(([, names]) => names);
      if (!active.length) {
        const link = el("a", "doc-connect", "Forbind systemer for at søge");
        link.href = "/onboarding?step=connect";
        sourcesEl.replaceChildren(link);
        return;
      }
      sourcesEl.replaceChildren(...active.flatMap(([key, names]) => names.map((name) => sourceBadge(key, name))));
    } catch (err) {
      console.warn("Søgbare kilder kunne ikke hentes:", err);
      sourcesEl.replaceChildren();
    }
  }

  // ---------- Før søgning: ingen resultater at vise ----------

  function renderStart() {
    results.replaceChildren();
  }

  // ---------- Søgning ----------

  // Uden direkte link spørges der i chatten, som selv kan hente indholdet.
  function chatQuestion(item) {
    switch (item.kind) {
      case "mail": return `Vis mailen "${item.title}" fra ${item.source}`;
      case "event": return `Fortæl mig om mødet "${item.title}"`;
      case "contact": return `Hvad ved vi om ${item.title}?`;
      case "customer": return `Giv mig et overblik over kunden ${item.title.replace(/\s*\(kunde #\d+\)$/, "")}`;
      case "invoice": return `Vis ${item.title} fra ${item.source}`;
      default: return `Fortæl mig mere om "${item.title}"`;
    }
  }

  function resultCard(item) {
    const li = el("li", "doc-card");
    const tile = el("span", "doc-icon");
    tile.append(icon(DOCUMENT_ICONS[item.kind] || "file-text"));
    const body = el("div", "doc-card-body");
    const top = el("div", "doc-card-top");
    top.append(el("h4", "doc-card-title", item.title));
    const meta = el("div", "doc-meta");
    meta.append(sourceBadge(item.connector, item.source));
    if (item.date) meta.append(el("time", "doc-date", item.date));
    body.append(top);
    if (item.snippet) body.append(el("p", "doc-snippet", item.snippet));
    body.append(meta);

    const url = item.url && safeActionUrl(item.url);
    let open;
    if (url) {
      open = el("a", "doc-open");
      open.href = url;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      open.append("Åbn", icon("arrow-up-right"));
    } else {
      open = el("button", "doc-open");
      open.type = "button";
      open.title = "Åbner i chatten, som henter indholdet";
      open.append("Åbn i chat", icon("message-square"));
      open.addEventListener("click", () => ChatApp.askInChat(chatQuestion(item)));
    }
    li.append(tile, body, open);
    return li;
  }

  function renderLoading(query) {
    const head = el("div", "doc-section-head");
    const status = el("p", "doc-status");
    status.append(icon("loader-2", "spin"), `Søger efter "${query}"${searchedNames.length ? ` i ${searchedNames.join(", ")}` : ""}…`);
    head.append(status);
    const list = el("ul", "doc-list");
    for (let i = 0; i < 3; i++) {
      const li = el("li", "doc-card is-skeleton");
      li.append(el("span", "doc-icon skeleton"), el("div", "doc-card-body"));
      li.lastChild.append(el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line short"));
      list.append(li);
    }
    results.replaceChildren(head, list);
    renderIcons();
  }

  function renderResults(data) {
    const nodes = [];
    const head = el("div", "doc-section-head");
    const count = data.items.length;
    if (!count && !data.message) {
      results.replaceChildren(
        emptyState({
          icon: "search-x",
          title: `Ingen resultater for "${data.query}"`,
          text: "Prøv et andet søgeord, fx et kundenavn, en adresse eller et emne.",
          action: { label: "Ryd søgning", icon: "x", onClick: reset },
        }),
        ...[data.failed?.length ? `Nogle søgninger fejlede: ${data.failed.join("; ")}` : null, data.notConnected?.length ? `Ikke forbundet: ${data.notConnected.join(", ")}` : null]
          .filter(Boolean)
          .map((note) => el("p", "doc-note", note)),
      );
      return renderIcons();
    }
    head.append(el("h3", "doc-section-title", count ? `${count} ${count === 1 ? "resultat" : "resultater"} for "${data.query}"` : `Ingen resultater for "${data.query}"`));
    const back = el("button", "doc-reset", "Ryd søgning");
    back.type = "button";
    back.addEventListener("click", reset);
    head.append(back);
    nodes.push(head);

    if (data.message) nodes.push(el("p", "doc-message", data.message));
    if (count) {
      const list = el("ul", "doc-list");
      for (const item of data.items) list.append(resultCard(item));
      nodes.push(list);
    }
    const notes = [];
    if (data.failed?.length) notes.push(`Nogle søgninger fejlede: ${data.failed.join("; ")}`);
    if (data.notConnected?.length) notes.push(`Ikke forbundet: ${data.notConnected.join(", ")}`);
    for (const note of notes) nodes.push(el("p", "doc-note", note));
    results.replaceChildren(...nodes);
    renderIcons();
  }

  async function search(query) {
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    renderLoading(query);
    try {
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, timeframe: "year" }),
        signal: controller.signal,
      });
      if (res.status === 401) return void (window.location.href = "/login");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Søgningen fejlede.");
      if (searchController === controller) renderResults(data);
    } catch (err) {
      console.warn("Dokumentsøgning fejlede:", err);
      if (err.name === "AbortError" || searchController !== controller) return;
      results.replaceChildren(emptyState({ icon: "triangle-alert", title: "Søgningen fejlede", text: err.message, action: { label: "Prøv igen", icon: "rotate-cw", onClick: () => search(query) } }));
      renderIcons();
    }
  }

  function reset() {
    searchController?.abort();
    searchController = null;
    field.value = "";
    clear.hidden = true;
    renderStart();
    field.focus();
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const query = field.value.trim();
    if (query.length < MIN_QUERY) {
      field.setCustomValidity(`Skriv mindst ${MIN_QUERY} tegn.`);
      field.reportValidity();
      return;
    }
    search(query);
  });
  field.addEventListener("input", () => {
    field.setCustomValidity("");
    clear.hidden = !field.value;
    if (!field.value.trim() && searchController) reset();
  });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && field.value) {
      event.preventDefault();
      reset();
    }
  });
  clear.addEventListener("click", reset);

  const setTitle = () => (document.title = `Dokumenter · ${document.getElementById("brand-name").textContent}`);
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "documents") return;
    setTitle();
    // Dokumenter uploadet fra et projekt eller fra en anden fane kommer med, når man vender tilbage.
    loadLibrary();
  });
  setTitle();

  renderStart();
  loadSources();
}
