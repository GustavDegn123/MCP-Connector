// Organisationens tema til chatten. Serveren (api/pages.ts) lægger det som JSON i <script type="application/json" id="org-theme">,
// fordi CSP ikke tillader inline-scripts. Indlæses i <head> lige efter JSON-blokken, så farverne er sat før første paint
// og window.__ORG_THEME__ findes, før chat-state.js og chat-core.js læser det.
try {
  const data = document.getElementById("org-theme")?.textContent;
  const theme = data ? JSON.parse(data) : {};
  window.__ORG_THEME__ = theme;
  const root = document.documentElement.style;
  if (theme.primaryColor) {
    root.setProperty("--primary", theme.primaryColor);
    root.setProperty("--org-primary", theme.primaryColor);
  }
  if (theme.accentColor) root.setProperty("--org-accent", theme.accentColor);
} catch (err) {
  console.warn("Organisationens farver kunne ikke anvendes:", err);
}
