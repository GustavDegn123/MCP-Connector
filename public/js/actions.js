// Agenter-modulet: foreslåede handlinger, igangværende projekter og afsluttede handlinger.
// Foreslåede er faste forslag (SUGGESTED_ACTIONS); knappen åbner chatten med en forudfyldt besked, så det rigtige tool kører
// med bekræftelse og audit-log. Igangværende er projekter med status i gang (/api/projects), afsluttede kommer fra audit-loggen
// (/api/audit). navigation.js kalder initActions(section) første gang modulet vises; listerne hentes igen ved hvert besøg.

// Foreslåede handlinger til en håndværkervirksomhed. Hver prompt kører i chatten med de systemer, brugeren har forbundet.
const SUGGESTED_ACTIONS = [
  {
    id: "unbilled",
    title: "Tjek ufaktureret arbejde",
    description: "Find projekter, der er udført eller i gang, men ikke faktureret endnu, med beløb.",
    icon: "receipt",
    category: "Fakturering",
    source: "construction",
    button: "Tjek",
    prompt: "Er der noget, jeg mangler at fakturere?",
  },
  {
    id: "revenue",
    title: "Se omsætningsoverblik",
    description: "Omsætning, betalte og forfaldne fakturaer og penge til gode fra dit regnskabssystem.",
    icon: "bar-chart-3",
    category: "Økonomi",
    source: null,
    button: "Vis",
    prompt: "Vis mit omsætningsoverblik for i år, og hvor mange penge jeg har til gode.",
  },
  {
    id: "import",
    title: "Importér historiske projekter",
    description: "Upload et Excel-ark med tidligere projekter, så tilbud kan bygge på jeres egne priser og timer.",
    icon: "upload",
    category: "Projekter",
    source: "construction",
    button: "Importér",
    prompt: "Jeg vil importere mine historiske projekter fra en Excel-fil.",
  },
  {
    id: "reminders",
    title: "Tjek forfaldne fakturaer",
    description: "Find fakturaer, der er over forfald, og send en venlig påmindelse til kunderne.",
    icon: "bell",
    category: "Fakturering",
    source: "economic",
    button: "Kør",
    prompt: "Find forfaldne fakturaer og send rykkere til kunderne",
  },
  {
    id: "quote-follow-up",
    title: "Følg op på tilbud uden svar",
    description: "Find tilbud sendt til kunder de seneste 14 dage, som ikke er besvaret, og skriv et udkast til en opfølgning.",
    icon: "file-text",
    category: "Tilbud",
    source: "outlook",
    button: "Find tilbud",
    prompt: "Find tilbud, jeg har sendt til kunder i mailen de seneste 14 dage, som ikke er besvaret. Lav en oversigt og skriv et kort udkast til en opfølgningsmail til hver kunde.",
  },
  {
    id: "material-orders",
    title: "Overblik over materialeleveringer",
    description: "Saml ordrebekræftelser og leveringsmails fra leverandører, så du kan se, hvad der kommer hvornår.",
    icon: "truck",
    category: "Materialer",
    source: "outlook",
    button: "Lav overblik",
    prompt: "Find ordrebekræftelser og leveringsmails fra leverandører de seneste 14 dage og lav en tabel med leverandør, materialer, projekt og leveringsdato.",
  },
  {
    id: "week-plan",
    title: "Planlæg ugens projekter",
    description: "Gennemgå kalender og mails for ugen, og få en oversigt over aftaler med kunder og underentreprenører.",
    icon: "calendar-clock",
    category: "Projektstyring",
    source: "outlook",
    button: "Planlæg",
    prompt: "Gennemgå min kalender og mails for denne uge og lav en oversigt pr. projekt: aftaler med kunder og underentreprenører, og hvad der mangler opfølgning.",
  },
];

function initActions(section) {
  const { el, icon, skeletons, emptyState } = UiHelpers;
  const sourceBadge = (key) => {
    const badge = el("span", "action-source");
    if (key && CONNECTOR_META[key]) badge.append(connectorIcon(key, 14), CONNECTOR_META[key].name);
    else badge.append("Platform");
    return badge;
  };
  const brandName = () => document.getElementById("brand-name").textContent;

  section.classList.add("module-actions");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Agenter</h1>
    </header>
    <div class="module-scroll actions-page">
      <div class="actions-head">
        <h2 class="actions-title">Agenter</h2>
        <p class="actions-subtitle">Forslag, igangværende projekter og udførte handlinger</p>
      </div>
      <div class="action-board">
        <section class="action-col" aria-labelledby="col-suggested"><header><h3 id="col-suggested">Foreslåede</h3><span class="action-count"></span></header><ul class="action-list" data-list="suggested"></ul></section>
        <section class="action-col" aria-labelledby="col-running"><header><h3 id="col-running">Igangværende</h3><span class="action-count"></span></header><ul class="action-list" data-list="running"></ul></section>
        <section class="action-col" aria-labelledby="col-done"><header><h3 id="col-done">Afsluttede</h3><span class="action-count"></span></header><ul class="action-list" data-list="done"></ul></section>
      </div>
    </div>`;

  const list = (name) => section.querySelector(`[data-list="${name}"]`);

  function setCount(name, count) {
    list(name).closest(".action-col").querySelector(".action-count").textContent = count === null ? "" : String(count);
  }

  function showLoading(name) {
    list(name).replaceChildren(...skeletons(2, "li"));
    setCount(name, null);
  }

  // Tom tilstand eller fejl i en kolonne; options som UiHelpers.emptyState.
  function showEmpty(name, options) {
    list(name).replaceChildren(emptyState({ compact: true, tag: "li", ...options }));
    setCount(name, null);
    renderIcons();
  }

  const retry = (load) => ({ label: "Prøv igen", icon: "rotate-cw", onClick: load });

  // "13. okt kl. 14:32"
  const dateParts = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  function formatDone(iso) {
    const p = Object.fromEntries(dateParts.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
    return `${p.day}. ${p.month.replace(".", "")} kl. ${p.hour}:${p.minute}`;
  }

  async function getJson(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Kunne ikke hentes (${res.status}).`);
    return data;
  }

  // ---------- Foreslåede ----------

  // Knappen åbner en ny samtale med beskeden klar i feltet; chatten kører de rigtige tools, beder om bekræftelse
  // før skrivende handlinger (fx rykkere) og logger dem i audit-loggen, så de dukker op under Afsluttede.
  function renderSuggested() {
    list("suggested").replaceChildren(
      ...SUGGESTED_ACTIONS.map((action) => {
        const li = el("li", "action-card");
        const tile = el("span", "action-icon");
        tile.append(icon(action.icon));
        const body = el("div", "action-body");
        const meta = el("div", "action-meta");
        meta.append(el("span", "action-category", action.category), sourceBadge(action.source));
        body.append(el("h4", "action-title", action.title), el("p", "action-desc", action.description), meta);
        const button = el("button", "button action-run", action.button);
        button.type = "button";
        button.title = "Åbner chatten med beskeden klar til at sende";
        button.addEventListener("click", () => ChatApp.draftInChat(action.prompt));
        const foot = el("div", "action-foot");
        foot.append(button);
        li.append(tile, body, foot);
        return li;
      }),
    );
    setCount("suggested", SUGGESTED_ACTIONS.length);
    renderIcons();
  }

  // ---------- Igangværende: projekter med status i gang ----------

  async function loadRunning() {
    showLoading("running");
    let projects;
    try {
      ({ projects } = await getJson("/api/projects?status=i_gang&sort=createdAt&order=asc"));
    } catch (err) {
      console.warn("Igangværende projekter kunne ikke hentes:", err);
      return showEmpty("running", { icon: "triangle-alert", title: "Kunne ikke hente projekter", text: err.message, action: retry(loadRunning) });
    }
    if (!projects.length) {
      return showEmpty("running", {
        icon: "hammer",
        title: "Ingen projekter i gang",
        text: "Når et projekt sættes i gang, kan du følge det her.",
        action: { label: "Se alle projekter", icon: "clipboard-list", onClick: () => (window.location.hash = "projects") },
      });
    }
    list("running").replaceChildren(
      ...projects.map((p) => {
        const li = el("li");
        const card = el("a", "action-card action-link");
        card.href = `#projects/${p.id}`;
        const tile = el("span", "action-icon");
        tile.append(icon("hammer"));
        const body = el("div", "action-body");
        const meta = el("div", "action-meta");
        meta.append(el("span", "action-category", p.customer?.name || "Ingen kunde"), el("span", "", `Oprettet ${ProjectUi.date(p.createdAt)}`));
        const details = [p.quote ? ProjectUi.dkk(p.quote.amount) : null, p.deadline ? `deadline ${ProjectUi.date(p.deadline)}` : null].filter(Boolean).join(" · ");
        body.append(el("h4", "action-title", p.title), details ? el("p", "action-desc", details) : "", meta);
        card.append(tile, body);
        li.append(card);
        return li;
      }),
    );
    setCount("running", projects.length);
    renderIcons();
  }

  // ---------- Afsluttede: audit-loggen ----------

  async function loadCompleted() {
    showLoading("done");
    let entries;
    try {
      ({ entries } = await getJson("/api/audit?limit=20"));
    } catch (err) {
      console.warn("Afsluttede handlinger kunne ikke hentes:", err);
      return showEmpty("done", { icon: "triangle-alert", title: "Kunne ikke hente handlinger", text: err.message, action: retry(loadCompleted) });
    }
    if (!Array.isArray(entries) || !entries.length) {
      return showEmpty("done", {
        icon: "history",
        title: "Ingen udførte handlinger endnu",
        text: "Handlinger, du godkender i chatten, fx mails, fakturaer og rykkere, bliver logget her.",
        action: { label: "Gå til chatten", icon: "message-square", onClick: () => (window.location.hash = "chat") },
      });
    }
    list("done").replaceChildren(
      ...entries.map((entry) => {
        const li = el("li", "action-row");
        const check = el("span", "action-check");
        check.append(icon("check"));
        const body = el("div", "action-body");
        const meta = el("div", "action-meta");
        meta.append(el("time", "action-time", formatDone(entry.createdAt)), sourceBadge(entry.connector));
        body.append(el("h4", "action-title", entry.description), meta, el("p", "action-tool", entry.toolName));
        const status = el("span", `action-badge ${entry.confirmed ? "confirmed" : "auto"}`, entry.confirmed ? "Godkendt" : "Automatisk");
        status.title = entry.confirmed ? "Godkendt af brugeren før udførelse" : "Udført uden særskilt godkendelse";
        li.append(check, body, status);
        return li;
      }),
    );
    setCount("done", entries.length);
    renderIcons();
  }

  // navigation.js sender modulechange lige efter init og ved hvert skift hertil.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "actions") return;
    document.title = `Agenter · ${brandName()}`;
    loadRunning();
    loadCompleted();
  });

  renderSuggested();
}
