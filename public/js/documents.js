// Dokumenter-modulet: en dedikeret søgeside på tværs af brugerens forbundne systemer.
// Søgningen kører via /api/search (samme søgning som search_everywhere-toolet i chatten).
// "Seneste dokumenter" er mock-data til demoen. navigation.js kalder initDocuments(section) første gang modulet vises.

const RECENT_DOCUMENTS = [
  { kind: "file", title: "Tilbud — Tagrenovering Skovvej 14.pdf", source: "OneDrive", connector: "outlook", date: "10. okt" },
  { kind: "mail", title: "RE: Ordrebekræftelse fliser, uge 44", source: "Outlook", connector: "outlook", date: "8. okt" },
  { kind: "file", title: "Tidsplan — Tilbygning Industrivej", source: "SharePoint", connector: "outlook", date: "5. okt" },
  { kind: "file", title: "Timesedler uge 40", source: "OneDrive", connector: "outlook", date: "1. okt" },
  { kind: "invoice", title: "Faktura #1039 — Badeværelse, Vestergade", source: "e-conomic", connector: "economic", date: "28. sep" },
]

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
  ["slack", ["Slack"]],
];

const MIN_QUERY = 3;

function initDocuments(section) {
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
        <p class="doc-subtitle">Søg på tværs af filer, mails, kontrakter og systemer</p>
        <form class="doc-search" role="search">
          <i data-lucide="search" class="doc-search-icon" aria-hidden="true"></i>
          <input type="search" name="q" placeholder="Søg i alle systemer..." aria-label="Søg i alle systemer" autocomplete="off" enterkeyhint="search" maxlength="200">
          <button type="button" class="doc-search-clear" aria-label="Ryd søgning" hidden><i data-lucide="x" aria-hidden="true"></i></button>
          <button type="submit" class="doc-search-submit">Søg</button>
        </form>
        <div class="doc-sources" aria-label="Systemer der søges i"></div>
      </div>
      <div class="doc-results" aria-live="polite"></div>
    </div>`;

  const form = section.querySelector(".doc-search");
  const field = form.elements.q;
  const clear = section.querySelector(".doc-search-clear");
  const results = section.querySelector(".doc-results");
  const sourcesEl = section.querySelector(".doc-sources");
  let searchController = null;
  let searchedNames = [];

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

  // ---------- Seneste dokumenter (før søgning) ----------

  function renderRecent() {
    const head = el("div", "doc-section-head");
    head.append(el("h3", "doc-section-title", "Seneste dokumenter"));
    const list = el("ul", "doc-recent");
    for (const doc of RECENT_DOCUMENTS) {
      const li = el("li", "doc-recent-row");
      const tile = el("span", "doc-icon small");
      tile.append(icon(DOCUMENT_ICONS[doc.kind]));
      const text = el("span", "doc-recent-text");
      text.append(el("strong", "", doc.title), sourceBadge(doc.connector, doc.source));
      li.append(tile, text, el("time", "doc-date", doc.date));
      list.append(li);
    }
    results.replaceChildren(head, list);
    renderIcons();
  }

  // ---------- Søgning ----------

  // Uden direkte link spørges der i chatten, som selv kan hente indholdet.
  function chatQuestion(item) {
    switch (item.kind) {
      case "mail": return `Vis mailen "${item.title}" fra ${item.source}`;
      case "event": return `Fortæl mig om mødet "${item.title}"`;
      case "contact": return `Hvad ved vi om ${item.title}?`;
      case "customer": return `Giv mig et overblik over kunden ${item.title.replace(/\s*\(kunde #\d+\)$/, "")}`;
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
      open.addEventListener("click", () => askInChat(chatQuestion(item)));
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
      li.append(el("span", "doc-icon"), el("div", "doc-card-body"));
      li.lastChild.append(el("span", "skeleton-line wide"), el("span", "skeleton-line"));
      list.append(li);
    }
    results.replaceChildren(head, list);
    renderIcons();
  }

  function renderResults(data) {
    const nodes = [];
    const head = el("div", "doc-section-head");
    const count = data.items.length;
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
    } else if (!data.message) {
      nodes.push(el("p", "doc-message", "Prøv et andet søgeord, fx et kundenavn, en adresse eller et emne."));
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
      results.replaceChildren(el("p", "doc-message error", `${err.message || "Søgningen fejlede."} Prøv igen.`));
    }
  }

  function reset() {
    searchController?.abort();
    searchController = null;
    field.value = "";
    clear.hidden = true;
    renderRecent();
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
    if (!navMobileQuery.matches) field.focus();
  });
  setTitle();

  renderRecent();
  loadSources();
  if (!navMobileQuery.matches) requestAnimationFrame(() => field.focus());
}
