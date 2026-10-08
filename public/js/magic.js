const token = new URLSearchParams(window.location.search).get("token");
if (token) {
  document.getElementById("token").value = token;
  document.getElementById("form").addEventListener("submit", () => {
    const button = document.getElementById("submit");
    button.disabled = true;
    button.textContent = "Logger ind…";
  });
  document.getElementById("submit").focus();
} else {
  document.getElementById("form").hidden = true;
  document.getElementById("lead").hidden = true;
  document.getElementById("notice").hidden = false;
}
