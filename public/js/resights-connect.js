// Resights har ingen OAuth: login sendes til serveren, som henter tokens og gemmer dem krypteret.
// Query-strengen (link, pending) sendes uændret med, så serveren ved hvilken bruger og hvilket flow det gælder.

async function connect(body, button) {
  button.disabled = true;
  document.getElementById("notice").hidden = true;
  try {
    const res = await fetch(`/auth/resights/login${window.location.search}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Forbindelsen fejlede. Prøv igen.");
    window.location.href = data.redirect;
  } catch (err) {
    showNotice("error", err.message);
    button.disabled = false;
  }
}

document.getElementById("form").addEventListener("submit", (event) => {
  event.preventDefault();
  const email = event.target.elements.email.value.trim();
  const password = event.target.elements.password.value;
  if (!email || !password) return showNotice("error", "Udfyld email og adgangskode.");
  connect({ email, password }, document.getElementById("submit"));
});

document.getElementById("token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const refreshToken = event.target.elements.refreshToken.value.trim();
  if (!refreshToken) return showNotice("error", "Indsæt dit refresh_token.");
  connect({ refreshToken }, document.getElementById("token-submit"));
});
