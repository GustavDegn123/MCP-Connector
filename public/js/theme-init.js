// Tema sættes før første paint, så siden ikke blinker. Default: lyst.
// Lyst/mørkt er et personligt valg: det gemmes pr. bruger under nøglen i data-theme-key (sat af serveren),
// så det ikke følger med til andre brugere eller organisationer i samme browser. Sider uden bruger (login) er lyse.
try {
  localStorage.removeItem("theme"); // tidligere fælles nøgle for alle i browseren
  const key = document.documentElement.dataset.themeKey;
  if (key && localStorage.getItem(key) === "dark") document.documentElement.dataset.theme = "dark";
} catch (err) { console.warn("Tema kunne ikke læses:", err); }
