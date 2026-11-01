const form = document.getElementById("form");
const emailInput = document.getElementById("email");
const submit = document.getElementById("submit");
const codeForm = document.getElementById("code-form");
const codeInput = document.getElementById("code");
const codeSubmit = document.getElementById("code-submit");
const lead = document.getElementById("lead");

const query = new URLSearchParams(window.location.search);
for (const input of form.querySelectorAll('input[type="hidden"]')) {
  input.value = query.get(input.name) ?? "";
}

// Login-anmodningen fra trin 1; sendes med koden i trin 2.
let pending = null;
let email = "";

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, data: await res.json().catch(() => ({})) };
}

function showEmailStep() {
  pending = null;
  codeForm.hidden = true;
  form.hidden = false;
  lead.textContent = "Vi sender dig en engangskode på mail, så du kan forbinde Claude uden password.";
  emailInput.focus();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  email = emailInput.value.trim();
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
    const { res, data } = await postJson("/oauth/send-magic-link", body);
    if (data.success) {
      pending = data.pending;
      form.hidden = true;
      codeForm.hidden = false;
      codeInput.value = "";
      lead.textContent = `Vi har sendt en kode til ${email}. Skriv den herunder.`;
      showNotice("success", "Tjek din indbakke (og evt. spam).");
      codeInput.focus();
    } else if (res.ok) {
      showNotice("error", "Denne email har ikke adgang. Kontakt din administrator.");
    } else {
      showNotice("error", data.message || `Noget gik galt (${res.status}). Prøv igen.`);
    }
  } catch (err) {
    console.warn("Login-kode kunne ikke sendes:", err);
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  } finally {
    submit.disabled = false;
    submit.textContent = "Send kode";
  }
});

codeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = codeInput.value.replace(/\s+/g, "");
  if (!/^\d{6,10}$/.test(code)) {
    showNotice("error", "Skriv koden fra mailen.");
    codeInput.focus();
    return;
  }

  codeSubmit.disabled = true;
  codeSubmit.textContent = "Logger ind…";
  let redirecting = false;
  try {
    const { res, data } = await postJson("/oauth/verify-code", { email, pending, code });
    if (data.success && data.redirect) {
      redirecting = true;
      showNotice("success", "Du er logget ind. Sender dig videre…");
      window.location.href = data.redirect;
      return;
    }
    showNotice("error", data.message || `Noget gik galt (${res.status}). Prøv igen.`);
    if (data.restart) {
      codeForm.hidden = true;
    } else {
      codeInput.select();
    }
  } catch (err) {
    console.warn("Login-kode kunne ikke verificeres:", err);
    showNotice("error", "Kunne ikke få forbindelse til serveren. Prøv igen.");
  } finally {
    if (!redirecting) {
      codeSubmit.disabled = false;
      codeSubmit.textContent = "Log ind";
    }
  }
});

document.getElementById("change-email").addEventListener("click", () => {
  document.getElementById("notice").hidden = true;
  showEmailStep();
});
