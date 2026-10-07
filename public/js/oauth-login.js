const form = document.getElementById("form");
const emailInput = document.getElementById("email");
const submit = document.getElementById("submit");

const query = new URLSearchParams(window.location.search);
for (const input of form.querySelectorAll('input[type="hidden"]')) {
  input.value = query.get(input.name) ?? "";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = emailInput.value.trim();
  if (!emailInput.checkValidity() || !email) {
    showNotice("error", "Skriv en gyldig email.");
    emailInput.focus();
    return;
  }

  const body = Object.fromEntries(new FormData(form));
  body.email = email;

  submit.disabled = true;
  submit.textContent = "Sender…";
  try {
    const res = await fetch("/oauth/send-magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (data.success) {
      if (data.emailSent) {
        showNotice("success", "Vi har sendt et login-link til din email. Tjek din indbakke.");
      } else {
        showNotice("error", "Email kunne ikke sendes. Kontakt din administrator.");
      }
      form.hidden = true;
    } else if (res.ok) {
      showNotice("error", "Denne email har ikke adgang. Kontakt din administrator.");
    } else {
      showNotice("error", data.message || `Noget gik galt (${res.status}). Prøv igen.`);
    }
  } catch {
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  } finally {
    submit.disabled = false;
    submit.textContent = "Send login-link";
  }
});
