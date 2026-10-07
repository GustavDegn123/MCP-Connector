// Tema sættes før første paint, så siden ikke blinker. Default: lyst.
try {
  if (localStorage.getItem("theme") === "dark") document.documentElement.dataset.theme = "dark";
} catch {}
