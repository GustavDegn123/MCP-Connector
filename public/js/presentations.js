// Præsentationer-modulet: brugerens præsentationer (artefakter fra chatten) som kort med titelslide som miniature.
// "Åbn" og "Rediger" åbner præsentationen i chattens split-view (openArtifactInChat i chat.js).
// Har brugeren ingen, vises tre eksempler (mock-data til demoen). navigation.js kalder initPresentations(section).

const EXAMPLE_COMPANY = "Kartago Capital";

// Eksempel-decks i samme format som generate_presentation gemmer (titelslide + slides); slideCount tæller titelsliden med.
const EXAMPLE_PRESENTATIONS = [
  {
    id: "example-fund-i",
    title: "Kartago Fund I — Investoroversigt",
    createdAt: "2026-10-12T10:00:00+02:00",
    theme: "dark",
    slides: [
      { title: "Agenda", bullets: ["Fondens strategi og status", "Porteføljen i tal", "Udlejning og finansiering", "Afkast og NOI-udvikling", "ESG og pipeline"] },
      { title: "Fondens strategi", bullets: ["Value-add bolig- og kontorejendomme i de største danske byer", "Aktiv forvaltning: genudlejning, energiforbedringer og omkostningsstyring", "Målafkast 8–10 % p.a. over fondens levetid"] },
      { title: "Porteføljen i tal", table: { headers: ["Nøgletal", "Værdi"], rows: [["Antal ejendomme", "18"], ["Markedsværdi", "1,24 mia. DKK"], ["Samlet areal", "96.400 m²"], ["NOI (løbende 12 mdr.)", "42,3 mio. DKK"]] } },
      { title: "Geografisk fordeling", table: { headers: ["Område", "Ejendomme", "Andel af værdi"], rows: [["København", "9", "58 %"], ["Aarhus", "5", "24 %"], ["Odense", "3", "12 %"], ["Øvrige", "1", "6 %"]] } },
      { title: "Udlejning", bullets: ["Udlejningsgrad 94,2 % (+1,1 pp. år/år)", "WAULT 4,7 år på erhvervslejemål", "To nye kontorlejere med indflytning Q1 2027"] },
      { title: "Finansiering", bullets: ["LTV 62,1 % – under målet på 65 %", "ICR 2,8x mod covenant på 1,8x", "78 % af gælden er fastforrentet frem til 2030 eller senere"] },
      { title: "NOI-udvikling", table: { headers: ["Kvartal", "NOI (mio. DKK)"], rows: [["Q4 2025", "10,2"], ["Q1 2026", "10,4"], ["Q2 2026", "10,7"], ["Q3 2026", "11,0"]] } },
      { title: "Top 5 ejendomme efter NOI", table: { headers: ["Ejendom", "NOI", "Udlejning"], rows: [["Nørrebrogade 42", "6,8 mio.", "97,1 %"], ["Strandvejen 118", "5,9 mio.", "92,4 %"], ["Åboulevarden 23", "5,1 mio.", "95,8 %"], ["Vesterbrogade 76", "4,6 mio.", "98,3 %"], ["Havnegade 9", "3,7 mio.", "89,6 %"]] } },
      { title: "ESG", bullets: ["Energimærke C eller bedre på 72 % af arealet", "Facaderenovering på Nørrebrogade 42 løfter mærket fra D til C", "ESG-rapport 2026 udgives i Q4"] },
      { title: "Pipeline", bullets: ["2 boligejendomme i Aarhus C under due diligence", "Forventet investering 180 mio. DKK", "Closing forventet Q1 2027"] },
      { title: "Næste skridt", bullets: ["Kvartalsmøde med investorer i uge 44", "Udlodning for Q3 på 1,4 mio. DKK", "Beslutning om pipeline-investeringer på IC-møde i november"] },
    ],
  },
  {
    id: "example-q3-2026",
    title: "Q3 2026 Kvartalsrapport",
    createdAt: "2026-10-10T10:00:00+02:00",
    theme: "light",
    slides: [
      { title: "Highlights", bullets: ["NOI steg 6,8 % år/år til 42,3 mio. DKK", "Udlejningsgraden steg til 94,2 %", "Refinansiering af Strandvejen 118 afsluttet"] },
      { title: "Nøgletal", table: { headers: ["Nøgletal", "Q3 2026", "Q3 2025"], rows: [["NOI (12 mdr.)", "42,3 mio.", "39,6 mio."], ["Udlejningsgrad", "94,2 %", "93,1 %"], ["WAULT", "4,7 år", "4,4 år"], ["LTV", "62,1 %", "63,8 %"], ["ICR", "2,8x", "2,6x"]] } },
      { title: "NOI pr. kvartal", table: { headers: ["Kvartal", "NOI (mio. DKK)"], rows: [["Q4 2025", "10,2"], ["Q1 2026", "10,4"], ["Q2 2026", "10,7"], ["Q3 2026", "11,0"]] } },
      { title: "Udlejning", bullets: ["3 nye lejeaftaler (1.240 m²), 1 opsigelse (310 m²)", "Tomgang koncentreret i Odense og Hellerup", "Genudlejning til 6 % højere leje i gennemsnit"] },
      { title: "Finansiering", bullets: ["LTV faldet til 62,1 %", "Fast rente på Strandvejen 118 frem til 2031", "Ingen forfald før 2028"] },
      { title: "Risici", bullets: ["Kontormarkedet i Odense: længere genudlejningstid", "Renteniveau ved refinansiering i 2028", "Byggeomkostninger på facaderenovering"] },
      { title: "Outlook Q4", bullets: ["Forventet NOI på 11,1–11,3 mio. DKK", "Afslutning af facaderenovering", "Kvartalsmøde med investorer i uge 44"] },
    ],
  },
  {
    id: "example-norrebrogade-42",
    title: "Nørrebrogade 42 — Asset Brief",
    createdAt: "2026-10-08T10:00:00+02:00",
    theme: "light",
    slides: [
      { title: "Ejendommen", bullets: ["64 boliger og 3 erhvervslejemål i stueetagen", "8.420 m² opført 1902, renoveret 2014", "Købt 2021 for 214 mio. DKK"] },
      { title: "Økonomi", table: { headers: ["Nøgletal", "Værdi"], rows: [["NOI (12 mdr.)", "6,8 mio. DKK"], ["Udlejningsgrad", "97,1 %"], ["LTV", "58,4 %"], ["ICR", "3,1x"]] } },
      { title: "Største lejemål", table: { headers: ["Lejer", "Areal", "Årlig leje", "Udløb"], rows: [["Netto (Salling Group)", "620 m²", "1,1 mio.", "2031"], ["Apotek Nørrebro", "180 m²", "0,4 mio.", "2029"], ["Café Ravnsborg", "140 m²", "0,3 mio.", "2028"]] } },
      { title: "Plan for 2027", bullets: ["Facaderenovering afsluttes Q4 2026 (3,2 mio. DKK)", "Energimærke forbedres fra D til C", "Genforhandling af café-lejemålet i 2028"] },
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
          <p class="pres-subtitle">Investor-decks, IC-oplæg og kvartalsrapporter</p>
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
    } catch {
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
