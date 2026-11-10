// Landingsside efter et forbindelseslink fra Claude (connect_service): ?google=connected, ?outlook=error osv.
const NAMES = { outlook: "Microsoft 365", google: "Google Workspace", slack: "Slack", economic: "e-conomic", dinero: "Dinero", eregnskab: "e-Regnskab", ordrestyring: "Ordrestyring.dk", minuba: "Minuba" };

const query = new URLSearchParams(window.location.search);
const connector = Object.keys(NAMES).find((key) => query.has(key));
const result = connector ? query.get(connector) : null;
const name = connector ? NAMES[connector] : "Servicen";
const title = document.getElementById("title");
const foot = document.getElementById("foot");

// Systemets logo foran overskriften, som overalt ellers på platformen.
function setTitle(text) {
  title.replaceChildren(...(connector ? [connectorIcon(connector, 28)] : []), text);
  title.classList.toggle("with-logo", Boolean(connector));
}

if (result === "connected") {
  setTitle(`${name} er forbundet`);
  showNotice("success", `${name} er nu forbundet. Gå tilbage til Claude og fortsæt samtalen.`);
} else if (result === "partial") {
  setTitle(`${name} er delvist forbundet`);
  showNotice("error", `${name} er forbundet, men nogle tilladelser blev fravalgt. Bed Claude om et nyt link, og sæt flueben ved alle tilladelser.`);
} else if (result === "cancelled") {
  setTitle("Forbindelsen blev afbrudt");
  showNotice("error", `Forbindelsen til ${name} blev afbrudt. Bed Claude om et nyt link, hvis du vil prøve igen.`);
} else {
  setTitle("Noget gik galt");
  showNotice("error", `${name} kunne ikke forbindes. Bed Claude om et nyt forbindelseslink, og prøv igen.`);
  foot.hidden = true;
}
