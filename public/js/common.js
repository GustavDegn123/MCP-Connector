// Delte hjælpere. Login- og OAuth-siderne bruger showNotice; chat og indstillinger resten.

// Produktets navn i fanetitler og som standardnavn, når organisationen ikke har sit eget.
const APP_NAME = "ABSALO";

// Viser en besked i #notice; kind er "success" eller "error".
function showNotice(kind, text) {
  const notice = document.getElementById("notice");
  notice.className = `notice ${kind}`;
  notice.textContent = text;
  notice.hidden = false;
}

// ---------- Lyst/mørkt tema (theme-init.js sætter det før første paint) ----------

function getColorScheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function setColorScheme(scheme) {
  document.documentElement.dataset.theme = scheme === "dark" ? "dark" : "light";
  // Kun for den indloggede bruger (se theme-init.js); uden nøgle gemmes valget ikke.
  const key = document.documentElement.dataset.themeKey;
  try { if (key) localStorage.setItem(key, getColorScheme()); } catch (err) { console.warn("Tema-valget kunne ikke gemmes:", err); }
  document.dispatchEvent(new CustomEvent("colorschemechange"));
}

// Orgens farver fra /api/me (theme); kun lyst tema bruger header-farverne, se common.css.
function applyOrgColors(theme = {}) {
  const style = document.documentElement.style;
  if (theme.primaryColor) style.setProperty("--primary", theme.primaryColor);
  if (theme.accentColor) style.setProperty("--accent", theme.accentColor);
  if (theme.headerBg) style.setProperty("--org-header-bg", theme.headerBg);
  if (theme.headerText) style.setProperty("--org-header-text", theme.headerText);
}

// Ikonet i browserfanen: orgens favicon, ellers dens logo; uden nogen af dem beholdes standardikonet.
const DEFAULT_FAVICON = document.querySelector('link[rel="icon"]')?.href || "";
function applyOrgFavicon(theme = {}) {
  const url = theme.faviconUrl?.trim() || theme.logoUrl?.trim() || DEFAULT_FAVICON;
  if (!url) return;
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.append(link);
  }
  if (link.href !== url) link.href = url;
}

// ---------- Bruger ----------

function userDisplayName(user) {
  return user?.displayName?.trim() || (user?.email || "").split("@")[0];
}

function userInitials(user) {
  const name = user?.displayName?.trim();
  const parts = name ? name.split(/\s+/) : (user?.email || "").split("@")[0].split(/[._-]+/);
  const letters = parts.filter(Boolean).map((p) => p[0]);
  return ((letters[0] || "") + (letters.length > 1 ? letters.at(-1) : "")).toUpperCase() || "?";
}

// Fylder en .avatar med profilbillede eller initialer.
function renderAvatar(element, user) {
  if (user?.avatarUrl) {
    element.replaceChildren(Object.assign(document.createElement("img"), { src: user.avatarUrl, alt: "" }));
  } else {
    element.textContent = userInitials(user);
  }
}

// Brugeren i sidebaren og topbaren (#user-menu): navn og initialer, der linker til profilen (/profile). Har siden stadig en
// dropdown (.user-menu-list), åbnes den ved klik.
function initUserMenu(user) {
  const root = document.getElementById("user-menu");
  if (!root) return;
  const button = root.querySelector(".user-menu-button");
  const menu = root.querySelector(".user-menu-list");
  renderAvatar(root.querySelector(".avatar"), user);
  root.querySelector(".user-menu-label").textContent = userDisplayName(user);
  const name = root.querySelector(".user-menu-name");
  if (name) name.textContent = userDisplayName(user);
  const email = root.querySelector(".user-menu-email");
  if (email) email.textContent = user.email || "";
  button.setAttribute("aria-label", menu ? `Brugermenu for ${userDisplayName(user)}` : `Din profil (${userDisplayName(user)})`);
  root.hidden = false;

  if (!menu || root.dataset.ready) return;
  root.dataset.ready = "true";
  const setOpen = (open) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => {
    setOpen(menu.hidden);
    if (!menu.hidden) menu.querySelector("a")?.focus();
  });
  document.addEventListener("click", (event) => {
    if (!menu.hidden && !root.contains(event.target)) setOpen(false);
  });
  // Escape lukker kun menuen; siden selv skal ikke også reagere.
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      event.stopPropagation();
      setOpen(false);
      button.focus();
    }
  });
}
