const form = document.getElementById("form");
const emailInput = document.getElementById("email");
const submit = document.getElementById("submit");
const sentPanel = document.getElementById("sent");

// Fejl fra /auth/verify og /auth/magic sendes hertil som ?error=…
const error = new URLSearchParams(window.location.search).get("error");
if (error === "invalid") showNotice("error", "Linket er udløbet eller allerede brugt. Bed om et nyt nedenfor.");
if (error === "noaccess") showNotice("error", "Denne email har ikke adgang. Kontakt din administrator.");
if (error) history.replaceState(null, "", window.location.pathname);

// Efter afsendelse: "Tjek din email" i stedet for formularen. Svaret er det samme, uanset om emailen har adgang.
function showSent(email) {
  document.getElementById("sent-email").textContent = email;
  form.hidden = true;
  document.getElementById("notice").hidden = true;
  sentPanel.hidden = false;
}

document.getElementById("retry").addEventListener("click", () => {
  sentPanel.hidden = true;
  form.hidden = false;
  emailInput.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = emailInput.value.trim();
  if (!emailInput.checkValidity() || !email) {
    showNotice("error", "Skriv en gyldig email.");
    emailInput.focus();
    return;
  }

  submit.disabled = true;
  submit.textContent = "Sender link…";
  try {
    const res = await fetch("/auth/send-magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) showSent(email);
    else showNotice("error", data.message || data.error || `Noget gik galt (${res.status}). Prøv igen.`);
  } catch (err) {
    console.warn("Login-request fejlede:", err);
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  } finally {
    submit.disabled = false;
    submit.textContent = "Send login-link";
  }
});
