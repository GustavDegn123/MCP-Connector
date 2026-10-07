const token = new URLSearchParams(window.location.search).get("token");
// Samme side bruges til MCP-login fra Claude (/oauth/magic), som POSTer tilbage til sin egen sti.
if (window.location.pathname === "/oauth/magic") {
  document.getElementById("form").action = "/oauth/magic";
  document.getElementById("lead").textContent = "Klik på knappen for at fortsætte til Claude.";
  document.querySelector("#notice a").textContent = "Start forfra fra Claude";
  document.querySelector("#notice a").removeAttribute("href");
}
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
