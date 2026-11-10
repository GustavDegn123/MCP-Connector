// Uploadede dokumenter (/api/documents): upload-zone med progress, dokumentkort med projekt-kobling og en lightbox til billeder.
// Bruges af Dokumenter-modulet (documents.js) og projektdetaljen (projects.js). Filnavne er brugerdata og sættes kun som tekst.

const DocumentUi = (() => {
  const { el, icon } = UiHelpers;

  // Samme typer som serveren (src/db/documents.ts); serveren tjekker også filens indhold.
  const EXTENSIONS = [".jpg", ".jpeg", ".png", ".heic", ".heif", ".pdf", ".doc", ".docx", ".xls", ".xlsx"];
  const ACCEPT = EXTENSIONS.join(",");
  const MAX_BYTES = 25 * 1024 * 1024;
  const KINDS = { image: { label: "Billeder", icon: "image" }, pdf: { label: "PDF", icon: "file-text" }, word: { label: "Word", icon: "file-type" }, excel: { label: "Excel", icon: "file-spreadsheet" } };

  const sizeFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 1 });
  const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });
  const formatSize = (bytes) => (bytes < 1024 * 1024 ? `${sizeFormat.format(Math.max(1, bytes / 1024))} KB` : `${sizeFormat.format(bytes / 1024 / 1024)} MB`);
  const formatDate = (iso) => dateFormat.format(new Date(iso)).replace(/([a-zæøå])\./, "$1");
  const extension = (name) => (name.match(/\.[^.]+$/)?.[0] || "").toLowerCase();

  // Fejl, browseren kan fange før upload; serveren afviser resten.
  function validate(file) {
    if (!EXTENSIONS.includes(extension(file.name))) return "Filtypen understøttes ikke. Upload billeder, PDF, Word eller Excel.";
    if (file.size > MAX_BYTES) return "Filen er for stor (max 25 MB).";
    return null;
  }

  // XMLHttpRequest i stedet for fetch, så upload-progress kan vises. Resolver med dokumentet fra serveren.
  function upload(file, { projectId = null, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append("file", file);
      if (projectId) form.append("projectId", projectId);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/documents");
      xhr.responseType = "json";
      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded / event.total);
      });
      xhr.addEventListener("load", () => {
        if (xhr.status === 401) return void (window.location.href = "/login");
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response.document);
        else reject(new Error(xhr.response?.error || `Upload fejlede (${xhr.status}).`));
      });
      xhr.addEventListener("error", () => reject(new Error("Upload fejlede. Tjek forbindelsen og prøv igen.")));
      xhr.send(form);
    });
  }

  async function request(url, options = {}) {
    const res = await fetch(url, { ...options, headers: options.body ? { "Content-Type": "application/json" } : undefined });
    if (res.status === 401) return void (window.location.href = "/login");
    const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Noget gik galt (${res.status}).`);
    return data;
  }

  const list = (query = "") => request(`/api/documents${query}`).then((data) => data.documents);
  const setProject = (id, projectId) => request(`/api/documents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ projectId }) }).then((d) => d.document);
  const remove = (id) => request(`/api/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
  const fileUrl = (doc, inline = false) => `/api/documents/${encodeURIComponent(doc.id)}/file${inline ? "?inline=1" : ""}`;

  // ---------- Upload-zone ----------

  // Drag & drop eller klik; flere filer uploades én ad gangen, hver med sin progress-linje. onUploaded kaldes pr. fil.
  function uploadZone({ projectId = null, compact = false, onUploaded } = {}) {
    const zone = el("div", compact ? "upload-zone compact" : "upload-zone");
    const input = el("input");
    input.type = "file";
    input.accept = ACCEPT;
    input.multiple = true;
    input.hidden = true;
    const button = el("button", "upload-drop");
    button.type = "button";
    const tile = el("span", "upload-icon");
    tile.append(icon("upload"));
    const text = el("span", "upload-text");
    text.append(el("strong", "", compact ? "Upload filer til projektet" : "Træk filer hertil, eller klik for at vælge"), el("small", "", "Billeder (JPG, PNG, HEIC), PDF, Word og Excel · max 25 MB"));
    button.append(tile, text);
    const progress = el("ul", "upload-progress");
    zone.append(input, button, progress);

    // Alle filer får deres linje (og evt. fejl) med det samme; de gyldige uploades derefter én ad gangen.
    async function handle(files) {
      const queue = [];
      for (const file of files) {
        const row = el("li", "upload-row");
        const bar = el("span", "upload-bar");
        const fill = el("span", "upload-fill");
        bar.append(fill);
        const status = el("span", "upload-status", "Venter…");
        row.append(el("span", "upload-name", file.name), bar, status);
        progress.prepend(row);
        const problem = validate(file);
        if (problem) {
          row.classList.add("error");
          status.textContent = problem;
        } else {
          queue.push({ file, row, fill, status });
        }
      }
      for (const { file, row, fill, status } of queue) {
        try {
          const doc = await upload(file, {
            projectId,
            onProgress: (share) => {
              fill.style.width = `${Math.round(share * 100)}%`;
              status.textContent = share < 1 ? `${Math.round(share * 100)} %` : "Gemmer…";
            },
          });
          fill.style.width = "100%";
          row.classList.add("done");
          status.textContent = "Uploadet";
          onUploaded?.(doc);
          // Færdige linjer forsvinder efter lidt; fejl bliver stående.
          setTimeout(() => row.remove(), 2500);
        } catch (err) {
          row.classList.add("error");
          status.textContent = err.message;
        }
      }
    }

    button.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      handle([...input.files]);
      input.value = "";
    });
    for (const type of ["dragenter", "dragover"]) {
      zone.addEventListener(type, (event) => {
        if (![...event.dataTransfer.types].includes("Files")) return;
        event.preventDefault();
        zone.classList.add("dragging");
      });
    }
    zone.addEventListener("dragleave", (event) => {
      if (!zone.contains(event.relatedTarget)) zone.classList.remove("dragging");
    });
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      zone.classList.remove("dragging");
      handle([...event.dataTransfer.files]);
    });
    renderIcons();
    return { element: zone, choose: () => input.click() };
  }

  // ---------- Lightbox ----------

  let lightbox = null;
  function openPreview(doc) {
    if (!lightbox) {
      lightbox = el("dialog", "doc-lightbox");
      lightbox.addEventListener("click", (event) => {
        if (event.target === lightbox) lightbox.close();
      });
      document.body.append(lightbox);
    }
    const head = el("div", "doc-lightbox-head");
    const download = el("a", "button secondary small");
    download.href = fileUrl(doc);
    download.append(icon("download"), "Download");
    const close = el("button", "icon-button");
    close.type = "button";
    close.setAttribute("aria-label", "Luk");
    close.append(icon("x"));
    close.addEventListener("click", () => lightbox.close());
    head.append(el("span", "doc-lightbox-name", doc.fileName), download, close);
    const img = el("img");
    img.alt = doc.fileName;
    // Det signerede link fra listen holder en time; er det udløbet, henter serveren et nyt.
    img.src = doc.previewUrl || fileUrl(doc, true);
    img.addEventListener("error", () => { if (img.src !== new URL(fileUrl(doc, true), location.href).href) img.src = fileUrl(doc, true); }, { once: true });
    lightbox.replaceChildren(head, img);
    lightbox.showModal();
    renderIcons();
  }

  // ---------- Kort ----------

  function thumbnail(doc) {
    const thumb = el("span", `doc-thumb kind-${doc.kind}`);
    const fallback = () => {
      thumb.replaceChildren(icon(KINDS[doc.kind]?.icon || "file"), el("span", "doc-thumb-ext", extension(doc.fileName).slice(1).toUpperCase()));
      renderIcons();
    };
    if (doc.previewUrl) {
      const img = el("img");
      img.alt = "";
      img.loading = "lazy";
      img.src = doc.previewUrl;
      img.addEventListener("error", fallback);
      thumb.append(img);
    } else {
      fallback();
    }
    return thumb;
  }

  // Ét dokument i et grid. projects (id + titel) giver en dropdown til projekt-koblingen; uden vises projektet bare.
  function card(doc, { projects = null, onChanged, onDeleted } = {}) {
    const item = el("li", "doc-tile");
    const open = el(doc.previewUrl ? "button" : "a", "doc-tile-open");
    if (doc.previewUrl) {
      open.type = "button";
      open.addEventListener("click", () => openPreview(doc));
    } else {
      open.href = fileUrl(doc);
      open.title = "Download";
    }
    open.append(thumbnail(doc));
    const body = el("div", "doc-tile-body");
    const name = el("span", "doc-tile-name", doc.fileName);
    name.title = doc.fileName;
    body.append(name, el("span", "doc-tile-meta", `${formatSize(doc.fileSize)} · ${formatDate(doc.createdAt)}`));

    if (projects) {
      const select = el("select", "doc-tile-project");
      select.setAttribute("aria-label", `Projekt for ${doc.fileName}`);
      select.append(new Option("Intet projekt", ""), ...projects.map((p) => new Option(p.title, p.id)));
      select.value = doc.project?.id || "";
      select.addEventListener("change", async () => {
        select.disabled = true;
        try {
          onChanged?.(await setProject(doc.id, select.value || null));
        } catch (err) {
          select.value = doc.project?.id || "";
          window.alert(err.message);
        } finally {
          select.disabled = false;
        }
      });
      body.append(select);
    } else if (doc.project) {
      body.append(el("span", "doc-tile-meta", doc.project.title));
    }

    const del = el("button", "doc-tile-delete icon-button");
    del.type = "button";
    del.title = "Slet dokument";
    del.setAttribute("aria-label", `Slet ${doc.fileName}`);
    del.append(icon("trash-2"));
    del.addEventListener("click", async () => {
      if (!window.confirm(`Slet "${doc.fileName}"? Det kan ikke fortrydes.`)) return;
      del.disabled = true;
      try {
        await remove(doc.id);
        onDeleted?.(doc);
      } catch (err) {
        del.disabled = false;
        window.alert(err.message);
      }
    });
    item.append(open, body, del);
    return item;
  }

  return { KINDS, ACCEPT, list, uploadZone, card, openPreview, fileUrl, remove, formatSize };
})();
