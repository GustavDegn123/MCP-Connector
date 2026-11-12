// Platform-navigationen: venstre sidebar med moduler, routing via URL-hash (#chat, #approvals, #projects, …) og
// sidebarens åbn/luk (smal ikon-skinne på desktop, skuffe på mobil). Indlæses før artifacts.js og chat.js,
// som bruger platformNav, setSidebarOpen og closeSidebarOnMobile.

// Chatten ligger i siden fra start; de øvrige moduler bygger selv deres indhold (og fanetitel) første gang de vises.
const MODULES = {
  chat: { label: "Chat" },
  projects: { label: "Projekter", init: (section) => initProjects(section) },
  overview: { label: "Overblik", init: (section) => initOverview(section) },
  approvals: { label: "Godkendelser", init: (section) => initApprovals(section) },
  agents: { label: "Agenter", init: (section) => initAgents(section) },
  integrations: { label: "Integrationer", init: (section) => initIntegrations(section) },
  reports: { label: "Rapporter", init: (section) => initReports(section) },
  presentations: { label: "Præsentationer", init: (section) => initPresentations(section) },
  intelligens: { label: "Intelligens", init: (section) => initIntelligens(section) },
};
const DEFAULT_MODULE = "chat";

// Lucide-ikoner (<i data-lucide="…">) skiftes til SVG. Fejler CDN'et, står labels stadig alene.
function renderIcons() {
  try { window.lucide?.createIcons({ icons: window.lucide.icons }); } catch (err) { console.warn("Ikoner kunne ikke vises:", err); }
}

const platformNav = (() => {
  const app = document.getElementById("app");
  const rendered = new Set([DEFAULT_MODULE]); // chatten ligger allerede i siden
  let current = null;

  // Gamle adresser: Agenter-siden (#actions) er erstattet af Godkendelser, og Dokumenter (#documents) af Intelligens.
  const ALIASES = { actions: "approvals", documents: "intelligens", intelligence: "intelligens" };

  // #reports/<id> hører til modulet "reports"; resten af hashen håndterer modulet selv.
  function moduleFromHash() {
    const raw = window.location.hash.replace(/^#/, "").split("/")[0];
    const key = ALIASES[raw] ?? raw;
    return Object.hasOwn(MODULES, key) ? key : DEFAULT_MODULE;
  }

  function show(key) {
    if (!Object.hasOwn(MODULES, key)) key = DEFAULT_MODULE;
    if (key === current) return;
    current = key;
    app.dataset.module = key;
    for (const section of document.querySelectorAll(".module")) {
      const active = section.dataset.module === key;
      if (active && !rendered.has(key)) {
        rendered.add(key);
        MODULES[key].init(section);
      }
      section.hidden = !active;
    }
    for (const item of document.querySelectorAll(".nav-item")) {
      if (item.dataset.module === key) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    document.dispatchEvent(new CustomEvent("modulechange", { detail: { module: key } }));
  }

  // Skifter modul og opdaterer hashen uden at røre ?c=… (den åbne samtale).
  function go(key) {
    if (window.location.hash.replace(/^#/, "").split("/")[0] !== key) {
      const url = new URL(window.location.href);
      url.hash = key;
      history.replaceState(null, "", url);
    }
    show(key);
  }

  window.addEventListener("hashchange", () => show(moduleFromHash()));
  // Et klik på et modul lukker skuffen på mobil.
  document.querySelector(".nav-modules").addEventListener("click", (event) => {
    if (event.target.closest(".nav-item")) closeSidebarOnMobile();
  });

  return { go, show, current: () => current, start: () => show(moduleFromHash()) };
})();

// ---------- Sidebar: ikon-skinne på desktop, skuffe på mobil ----------

const navMobileQuery = window.matchMedia("(max-width: 767px)");

function setSidebarOpen(open) {
  const app = document.getElementById("app");
  if (navMobileQuery.matches) {
    app.classList.toggle("open", open);
    document.getElementById("close-sidebar").hidden = !open;
  } else {
    app.classList.toggle("collapsed", !open);
    const collapse = document.getElementById("collapse");
    collapse.setAttribute("aria-label", open ? "Skjul sidepanel" : "Vis sidepanel");
    collapse.title = open ? "Skjul sidepanel" : "Vis sidepanel";
    try { localStorage.setItem("sidebar", open ? "open" : "collapsed"); } catch (err) { console.warn("Sidebarens tilstand kunne ikke gemmes:", err); }
  }
  for (const button of document.querySelectorAll("[data-nav-toggle]")) button.setAttribute("aria-expanded", String(open));
}

function closeSidebarOnMobile() {
  if (navMobileQuery.matches) setSidebarOpen(false);
}

document.addEventListener("click", (event) => {
  // Menu-knapperne ligger i hvert moduls topbar (også pladsholderne, der bygges senere).
  if (!event.target.closest("[data-nav-toggle]")) return;
  const app = document.getElementById("app");
  setSidebarOpen(navMobileQuery.matches ? !app.classList.contains("open") : app.classList.contains("collapsed"));
});
document.getElementById("collapse").addEventListener("click", () => setSidebarOpen(document.getElementById("app").classList.contains("collapsed")));
document.getElementById("close-sidebar").addEventListener("click", () => setSidebarOpen(false));
document.getElementById("backdrop").addEventListener("click", () => setSidebarOpen(false));
// Et artefakt åbnet fra sidebaren dækker skærmen på mobil, så sidebaren lukkes.
document.addEventListener("artifactopen", closeSidebarOnMobile);
navMobileQuery.addEventListener("change", () => {
  document.getElementById("app").classList.remove("open");
  document.getElementById("close-sidebar").hidden = true;
});
try {
  if (localStorage.getItem("sidebar") === "collapsed" && !navMobileQuery.matches) setSidebarOpen(false);
} catch (err) { console.warn("Sidebarens tilstand kunne ikke læses:", err); }

renderIcons();
platformNav.start();
