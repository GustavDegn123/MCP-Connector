// Delte hjælpere til login- og OAuth-siderne.

// Viser en besked i #notice; kind er "success" eller "error".
function showNotice(kind, text) {
  const notice = document.getElementById("notice");
  notice.className = `notice ${kind}`;
  notice.textContent = text;
  notice.hidden = false;
}
