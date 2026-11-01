// Dinero: API-nøglen sendes til serveren, som tester den og gemmer den krypteret.
// Query-strengen (link, pending) sendes uændret med, så serveren ved hvilken bruger og hvilket flow det gælder.

document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const apiKey = event.target.elements.apiKey.value.trim();
  if (!apiKey) return showNotice("error", "Indsæt API-nøglen fra Dinero.");
  const button = document.getElementById("submit");
  button.disabled = true;
  button.textContent = "Tester nøglen…";
  document.getElementById("notice").hidden = true;
  try {
    const res = await fetch(`/auth/dinero/login${window.location.search}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Forbindelsen fejlede. Prøv igen.");
    window.location.href = data.redirect;
  } catch (err) {
    console.warn("Dinero kunne ikke forbindes:", err);
    showNotice("error", err.message);
    button.disabled = false;
    button.textContent = "Forbind";
  }
});
