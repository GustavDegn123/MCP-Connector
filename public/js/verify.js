// /auth/verify?token=…: tokenet sendes straks videre med POST, som logger ind og redirecter til chatten.
const token = new URLSearchParams(window.location.search).get("token");
if (token) {
  document.getElementById("token").value = token;
  // Tokenet fjernes fra adresselinjen og historikken, så det ikke ligger i browserhistorikken.
  history.replaceState(null, "", window.location.pathname);
  document.getElementById("form").submit();
} else {
  document.getElementById("title").textContent = "Log ind";
  document.getElementById("lead").hidden = true;
  document.getElementById("notice").hidden = false;
}
