const stage = document.querySelector("#stage");
const status = document.querySelector("#status");
const files = document.querySelector("#files");
const more = document.querySelector("#more");
let cursor = null;
let generation = 0;
const banners = {
  internal: "Internal only - do not redistribute.",
  "external-preview": "Limited external preview - approved users only; do not redistribute.",
  public: "Public release - available without signing in when publication is enabled."
};

async function api(url, options) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Request failed (${response.status}).`);
  }
  return response.json();
}

async function loadFiles(append = false) {
  const current = ++generation;
  const selectedStage = stage.value;
  document.querySelector("#banner").textContent = banners[selectedStage];
  if (!append) {
    cursor = null;
    files.replaceChildren();
  }
  more.hidden = true;
  status.textContent = "Loading files...";
  try {
    const query = new URLSearchParams({ stage: selectedStage });
    if (cursor) query.set("cursor", cursor);
    const data = await api(`/api/files?${query}`);
    if (current !== generation) return;
    for (const file of data.files) {
      const row = files.insertRow();
      row.insertCell().textContent = file.name;
      row.insertCell().textContent = file.size?.toLocaleString() ?? "-";
      const button = document.createElement("button");
      button.textContent = "Download";
      button.setAttribute("aria-label", `Download ${file.name}`);
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const result = await api("/api/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stage: selectedStage, name: file.name })
          });
          window.location.assign(result.url);
        } catch (error) {
          status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      row.insertCell().append(button);
    }
    cursor = data.nextCursor;
    more.hidden = !cursor;
    status.textContent = files.rows.length ? `${files.rows.length} files listed.` : "No files in this stage.";
  } catch (error) {
    if (current === generation) {
      status.textContent = error.message;
      more.hidden = !cursor;
    }
  }
}

async function start() {
  try {
    const { clientPrincipal } = await api("/.auth/me");
    if (clientPrincipal) {
      document.querySelector("#identity").textContent = `Signed in: ${clientPrincipal.userDetails}`;
      document.querySelector("#login").hidden = true;
      document.querySelector("#logout").hidden = false;
      if (clientPrincipal.userRoles.includes("internal_reader")) stage.value = "internal";
      else if (clientPrincipal.userRoles.includes("preview_reader")) stage.value = "external-preview";
    }
  } catch (error) {
    status.textContent = `Could not check sign-in: ${error.message}`;
    return;
  }
  await loadFiles();
}

stage.addEventListener("change", () => loadFiles());
more.addEventListener("click", () => loadFiles(true));
start();
