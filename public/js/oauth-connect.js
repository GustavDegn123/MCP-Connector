const params = new URLSearchParams(window.location.search);
const pending = params.get("pending") ?? "";
const continueButton = document.getElementById("continue");
const hint = document.getElementById("hint");

const NAMES = { outlook: "Microsoft 365", google: "Google Workspace", slack: "Slack", economic: "e-conomic", dinero: "Dinero", eregnskab: "e-Regnskab", ordrestyring: "Ordrestyring.dk", minuba: "Minuba" };

for (const card of document.querySelectorAll(".card")) {
  card.querySelector(".connect").href = `${card.dataset.href}?pending=${encodeURIComponent(pending)}`;
}
continueButton.href = `/oauth/complete?pending=${encodeURIComponent(pending)}`;

// Resultat fra connect-callbacks: ?outlook=connected, ?google=partial osv.
for (const [connector, name] of Object.entries(NAMES)) {
  const result = params.get(connector);
  if (result === "connected") showNotice("success", `${name} er forbundet.`);
  if (result === "partial") showNotice("error", `${name} er forbundet, men nogle tilladelser blev fravalgt. Forbind igen og sæt flueben ved alle.`);
  if (result === "cancelled") showNotice("error", `Forbindelsen til ${name} blev afbrudt.`);
  if (result === "error") showNotice("error", `Noget gik galt med ${name}. Prøv igen.`);
  if (result === "expired") showNotice("error", `Forbindelsen til ${name} skal startes herfra. Klik Forbind og prøv igen.`);
}
history.replaceState(null, "", `${window.location.pathname}?pending=${encodeURIComponent(pending)}`);

async function refresh() {
  try {
    const res = await fetch(`/api/connections?pending=${encodeURIComponent(pending)}`, { cache: "no-store" });
    if (!res.ok) {
      showNotice("error", "Login-anmodningen er udløbet. Start forfra fra Claude.");
      return;
    }
    const status = await res.json();
    let anyConnected = false;
    for (const card of document.querySelectorAll(".card")) {
      const connector = card.dataset.connector;
      const connected = Boolean(status[connector]);
      // Connectors som organisationen ikke har slået til, vises ikke.
      card.hidden = Array.isArray(status.enabled) && !status.enabled.includes(connector);
      card.classList.toggle("connected", connected);
      card.querySelector(".status").hidden = !connected;
      card.querySelector(".connect").textContent = connected ? "Forbind igen" : "Forbind";
      if (connected && !card.hidden) anyConnected = true;
    }
    continueButton.setAttribute("aria-disabled", String(!anyConnected));
    hint.hidden = anyConnected;
  } catch (err) {
    console.warn("Forbindelsessiden kunne ikke hente status:", err);
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  }
}

refresh();
// Opdatér når brugeren vender tilbage til fanen.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});
