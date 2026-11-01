// Præsentationer-modulet: brugerens præsentationer (artefakter fra chatten) som kort med titelslide som miniature.
// "Åbn" og "Rediger" åbner præsentationen i chattens split-view (openArtifactInChat i chat.js).
// Har brugeren ingen, vises tre eksempler (mock-data til demoen). navigation.js kalder initPresentations(section).

const EXAMPLE_COMPANY = "Eksempel Byg ApS";

// Eksempel-decks i samme format som generate_presentation gemmer (titelslide + slides); slideCount tæller titelsliden med.
const EXAMPLE_PRESENTATIONS = [
  {
    id: "example-roof-quote",
    title: "Tilbud — Tagrenovering, Skovvej 14",
    createdAt: "2026-10-12T10:00:00+02:00",
    theme: "dark",
    slides: [
      { title: "Agenda", bullets: ["Opgavens omfang", "Materialer og løsning", "Tidsplan", "Pris og betaling", "Næste skridt"] },
      { title: "Opgavens omfang", bullets: ["Udskiftning af 185 m² tegltag inkl. lægter og undertag", "Nye inddækninger ved skorsten og ovenlysvinduer", "Bortskaffelse af gammelt tag og oprydning"] },
      { title: "Materialer", table: { headers: ["Post", "Mængde", "Pris"], rows: [["Betontagsten", "185 m²", "64.750 kr."], ["Undertag og lægter", "185 m²", "27.750 kr."], ["Inddækninger (zink)", "1 sæt", "9.800 kr."], ["Container og bortskaffelse", "2 stk.", "7.200 kr."]] } },
      { title: "Tidsplan", table: { headers: ["Fase", "Uge", "Varighed"], rows: [["Stillads og nedtagning", "46", "3 dage"], ["Undertag og lægter", "46–47", "4 dage"], ["Ny tagbelægning", "47", "4 dage"], ["Afslutning og aflevering", "48", "1 dag"]] } },
      { title: "Pris", table: { headers: ["Post", "Beløb"], rows: [["Materialer", "109.500 kr."], ["Arbejdsløn (240 timer)", "132.000 kr."], ["Stillads", "18.500 kr."], ["I alt ekskl. moms", "260.000 kr."]] } },
      { title: "Betaling", bullets: ["30 % ved opstart", "40 % når undertaget er lagt", "30 % ved aflevering"] },
      { title: "Næste skridt", bullets: ["Accept af tilbud senest 6. november", "Besigtigelse af stilladsplacering", "Opstart mandag i uge 46"] },
    ],
  },
  {
    id: "example-q3-2026",
    title: "Q3 2026 Sagsoversigt",
    createdAt: "2026-10-10T10:00:00+02:00",
    theme: "light",
    slides: [
      { title: "Highlights", bullets: ["14 sager afsluttet og faktureret", "Omsætning 3,1 mio. kr. (+12 % år/år)", "Tilbudshitrate steg til 41 %"] },
      { title: "Nøgletal", table: { headers: ["Nøgletal", "Q3 2026", "Q3 2025"], rows: [["Omsætning", "3,1 mio.", "2,8 mio."], ["Afsluttede sager", "14", "12"], ["Sendte tilbud", "34", "31"], ["Hitrate", "41 %", "36 %"], ["Fakturerede timer", "4.180", "3.920"]] } },
      { title: "Omsætning pr. måned", table: { headers: ["Måned", "Omsætning (mio. kr.)"], rows: [["Juli", "0,8"], ["August", "1,1"], ["September", "1,2"]] } },
      { title: "Igangværende sager", table: { headers: ["Sag", "Kunde", "Status"], rows: [["Tagrenovering", "Privat, Skovvej", "Opstart uge 46"], ["Badeværelse", "Privat, Vestergade", "70 % færdig"], ["Tilbygning", "Erhverv, Industrivej", "Afventer byggetilladelse"]] } },
      { title: "Risici", bullets: ["Leveringstid på vinduer er steget til 8 uger", "To fakturaer over 30 dage forfaldne", "Mangel på elektriker i november"] },
      { title: "Outlook Q4", bullets: ["5 sager booket til opstart", "Fokus på opfølgning af åbne tilbud", "Vintersikring af igangværende byggepladser"] },
    ],
  },
  {
    id: "example-bathroom-kickoff",
    title: "Opstartsmøde — Badeværelsesrenovering",
    createdAt: "2026-10-08T10:00:00+02:00",
    theme: "light",
    slides: [
      { title: "Sagen", bullets: ["Totalrenovering af badeværelse på 7 m²", "Nyt gulvvarme, vådrumsmembran og fliser", "Aftalt pris 148.000 kr. ekskl. moms"] },
      { title: "Fag og underentreprenører", table: { headers: ["Fag", "Firma", "Periode"], rows: [["Nedrivning og murer", "Egne folk", "Uge 43"], ["VVS", "Underentreprenør", "Uge 43–44"], ["El", "Underentreprenør", "Uge 44"], ["Fliser", "Egne folk", "Uge 45"]] } },
      { title: "Materialer", table: { headers: ["Materiale", "Leverandør", "Levering"], rows: [["Vådrumsmembran", "Byggemarked", "Uge 43"], ["Fliser 60×60", "Flisegrossist", "Uge 44"], ["Sanitet og armaturer", "VVS-grossist", "Uge 44"]] } },
      { title: "Aftaler med kunden", bullets: ["Adgang til boligen hverdage 7–16", "Vand lukket 2 dage i uge 43", "Aflevering fredag i uge 45"] },
    ],
  },
].map((p) => ({
  id: p.id,
  conversationId: null,
  title: p.title,
  type: "presentation",
  version: 1,
  parentId: null,
  createdAt: p.createdAt,
  example: true,
  content: { title: p.title, companyName: EXAMPLE_COMPANY, theme: p.theme, slides: p.slides, slideCount: p.slides.length + 1, downloadUrl: null },
}));

function initPresentations(section) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = (name) => {
    const i = el("i");
    i.dataset.lucide = name;
    i.setAttribute("aria-hidden", "true");
    return i;
  };
  const longDate = new Intl.DateTimeFormat("da-DK", { dateStyle: "long" });
  const shortDate = (iso) => new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso)).replace(/([a-zæøå])\./, "$1");

  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Præsentationer</h1>
    </header>
    <div class="module-scroll presentations-page">
      <div class="pres-head">
        <div>
          <h2 class="pres-title">Præsentationer</h2>
          <p class="pres-subtitle">Tilbud, sagsoversigter og kvartalsrapporter</p>
        </div>
        <button type="button" class="button pres-new"><i data-lucide="plus" aria-hidden="true"></i>Ny præsentation</button>
      </div>
      <div class="pres-content"><p class="pres-loading">Henter præsentationer…</p></div>
    </div>`;
  const content = section.querySelector(".pres-content");

  // "Ny præsentation": en ny samtale med beskedfeltet klar.
  section.querySelector(".pres-new").addEventListener("click", () => openNewPresentation());
  function openNewPresentation() {
    newConversation();
    input.value = "Lav en præsentation om ";
    autoresize();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  // Miniaturen er præsentationens titelslide, tegnet med de samme .slide-klasser som i artefakt-panelet.
  function thumbnail(p) {
    const slide = el("div", `slide slide-kind-title slide-theme-${p.theme}`);
    const byline = `${p.companyName || EXAMPLE_COMPANY} · ${longDate.format(new Date(p.createdAt))}`;
    slide.append(el("span", "slide-accent"), el("h3", "slide-title", p.title), el("p", "slide-byline", byline));
    return slide;
  }

  function card(p) {
    const li = el("li", "pres-card");
    const open = el("button", "pres-thumb");
    open.type = "button";
    open.setAttribute("aria-label", `Åbn ${p.title}`);
    open.append(thumbnail(p));
    if (p.slideCount) open.append(el("span", "pres-count", `${p.slideCount} slides`));
    open.addEventListener("click", () => openArtifactInChat(p.artifact));

    const body = el("div", "pres-body");
    const title = el("h3", "pres-card-title", p.title);
    const meta = el("p", "pres-meta");
    meta.append(`${p.slideCount ? `${p.slideCount} slides · ` : ""}${shortDate(p.createdAt)}`);
    if (p.version > 1) meta.append(el("span", "pres-version", `v${p.version}`));
    if (p.example) meta.append(el("span", "pres-version", "Eksempel"));
    body.append(title, meta);

    const actions = el("div", "pres-actions");
    const openButton = el("button", "button pres-open", "Åbn");
    openButton.type = "button";
    openButton.addEventListener("click", () => openArtifactInChat(p.artifact));
    const edit = el("button", "button secondary pres-edit");
    edit.type = "button";
    edit.append(icon("pencil"), "Rediger");
    edit.title = "Åbn præsentationen i chatten og beskriv ændringerne";
    edit.addEventListener("click", () => openArtifactInChat(p.artifact, { draft: `Opdater præsentationen "${p.title}": ` }));
    actions.append(openButton, edit);
    if (p.downloadUrl) {
      const download = el("a", "button secondary pres-download");
      download.href = p.downloadUrl;
      download.setAttribute("download", "");
      download.title = "Download PowerPoint";
      download.setAttribute("aria-label", `Download ${p.title} som PowerPoint`);
      download.append(icon("download"));
      actions.append(download);
    }
    li.append(open, body, actions);
    return li;
  }

  function grid(items) {
    const ul = el("ul", "pres-grid");
    for (const p of items) ul.append(card(p));
    return ul;
  }

  // Fra API'et: kun et opslag (id, samtale); slides hentes, når præsentationen åbnes.
  const fromApi = (p) => ({ ...p, artifact: { id: p.id, conversationId: p.conversationId } });
  const fromExample = (a) => ({
    id: a.id, title: a.title, createdAt: a.createdAt, version: 1, example: true,
    slideCount: a.content.slideCount, theme: a.content.theme, companyName: a.content.companyName, downloadUrl: null, artifact: a,
  });

  function renderEmpty() {
    const empty = el("div", "pres-empty");
    const tile = el("span", "pres-empty-icon");
    tile.append(icon("presentation"));
    const text = el("div");
    text.append(el("p", "pres-empty-title", "Ingen præsentationer endnu."), el("p", "pres-empty-text", "Start en samtale og bed om en præsentation."));
    const start = el("button", "button secondary", "Start en samtale");
    start.type = "button";
    start.addEventListener("click", openNewPresentation);
    empty.append(tile, text, start);
    const label = el("h3", "pres-section-title", "Eksempler");
    content.replaceChildren(empty, label, grid(EXAMPLE_PRESENTATIONS.map(fromExample)));
    renderIcons();
  }

  async function load() {
    try {
      const res = await fetch("/api/presentations");
      if (res.status === 401) return void (window.location.href = "/login");
      if (!res.ok) throw new Error();
      const { presentations } = await res.json();
      if (!Array.isArray(presentations) || !presentations.length) return renderEmpty();
      content.replaceChildren(grid(presentations.map(fromApi)));
      renderIcons();
    } catch (err) {
      console.warn("Præsentationer kunne ikke hentes:", err);
      renderEmpty();
    }
  }

  const setTitle = () => (document.title = `Præsentationer · ${document.getElementById("brand-name").textContent}`);
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "presentations") return;
    setTitle();
    load(); // nye præsentationer fra chatten kommer med, når man vender tilbage
  });
  // Første visning: navigation.js sender modulechange lige efter init, som henter listen.
  renderIcons();
}
