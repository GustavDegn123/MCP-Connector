const form = document.getElementById("form");
const emailInput = document.getElementById("email");
const submit = document.getElementById("submit");

// Fejl fra /auth/magic sendes hertil som ?error=…
const error = new URLSearchParams(window.location.search).get("error");
if (error === "invalid") showNotice("error", "Linket er udløbet eller allerede brugt. Bed om et nyt nedenfor.");
if (error === "noaccess") showNotice("error", "Denne email har ikke adgang. Kontakt din administrator.");
if (error) history.replaceState(null, "", window.location.pathname);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = emailInput.value.trim();
  if (!emailInput.checkValidity() || !email) {
    showNotice("error", "Skriv en gyldig email.");
    emailInput.focus();
    return;
  }

  submit.disabled = true;
  submit.textContent = "Logger ind…";
  try {
    const res = await fetch("/auth/send-magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.success) {
      showNotice("success", "Du er logget ind. Sender dig videre…");
      window.location.href = data.redirect || "/chat";
    } else if (res.ok) {
      showNotice("error", "Denne email har ikke adgang. Kontakt din administrator.");
    } else {
      showNotice("error", data.message || `Noget gik galt (${res.status}). Prøv igen.`);
    }
  } catch (err) {
    console.warn("Login-request fejlede:", err);
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  } finally {
    submit.disabled = false;
    submit.textContent = "Log ind";
  }
});
