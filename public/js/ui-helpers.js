// Fælles DOM-hjælpere til platformens moduler (Projekter, Agenter, Rapporter, Præsentationer, Dokumenter, artefakter).
// Ét navnerum, så modulerne ikke deler løse globale navne: const { el, icon } = UiHelpers;

const UiHelpers = Object.freeze({
  // Element med klasse og tekst; tekst sættes som textContent (aldrig HTML), null og undefined giver ingen tekst.
  el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  },

  // Lucide-ikon; renderIcons() i navigation.js skifter det til SVG.
  icon(name, className = "") {
    const i = UiHelpers.el("i", className);
    i.dataset.lucide = name;
    i.setAttribute("aria-hidden", "true");
    return i;
  },

  // Skeleton-kort mens data hentes (common.css): rows kort med et ikon-felt og to linjer. tag "li" til lister.
  skeletons(rows = 3, tag = "div") {
    return Array.from({ length: rows }, () => {
      const card = UiHelpers.el(tag, "skeleton-card skeleton-row");
      card.setAttribute("aria-hidden", "true");
      const lines = UiHelpers.el("div");
      lines.append(UiHelpers.el("span", "skeleton skeleton-line wide"), UiHelpers.el("span", "skeleton skeleton-line short"));
      card.append(UiHelpers.el("span", "skeleton skeleton-circle"), lines);
      return card;
    });
  },

  // Tom tilstand med ikon, overskrift, forklaring og evt. en handling: { icon, title, text, action: { label, icon, onClick }, compact, tag }.
  emptyState({ icon, title, text, action, compact = false, tag = "div" }) {
    const box = UiHelpers.el(tag, compact ? "ui-empty compact" : "ui-empty");
    const tile = UiHelpers.el("span", "ui-empty-icon");
    tile.append(UiHelpers.icon(icon));
    box.append(tile, UiHelpers.el("p", "ui-empty-title", title));
    if (text) box.append(UiHelpers.el("p", "ui-empty-text", text));
    if (action) {
      const button = UiHelpers.el("button", "button secondary small ui-empty-action");
      button.type = "button";
      if (action.icon) button.append(UiHelpers.icon(action.icon));
      button.append(action.label);
      button.addEventListener("click", action.onClick);
      box.append(button);
    }
    return box;
  },
});
