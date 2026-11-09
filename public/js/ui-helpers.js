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
});
