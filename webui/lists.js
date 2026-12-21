function entryId(item) {
  return item.entryId || item.key;
}

const listActionsRow = document.querySelector("#list-selection-actions-row");

function placeListSelectionActions() {
  listActionsRow.classList.toggle("list-selection-floating", !listActionsRow.hidden);
}

window.addEventListener("resize", placeListSelectionActions);

function decodeEntities(value) {
  const textarea = document.createElement("textarea");
  textarea.innerHTML = String(value ?? "");
  return textarea.value;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(value) {
  try {
    const url = new URL(String(value), location.origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "#";
  } catch {
    return "#";
  }
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

let lists = [];
let activeListId = new URLSearchParams(location.search).get("list") || "";
const selected = new Set();
const PAGE_SIZE = 20;
let currentPage = 1;
let recheckId = null;
let recheckTimer = null;

function activeList() {
  return lists.find((list) => list.id === activeListId) || lists[0] || null;
}

function status(message, kind = "") {
  const element = document.querySelector("#list-status");
  element.textContent = message;
  element.className = `key-status ${kind}`.trim();
}

function compareText(a, b) {
  return String(a || "").localeCompare(String(b || ""), undefined, { sensitivity: "base", numeric: true });
}

function shownItems() {
  const list = activeList();
  if (!list) return [];
  const filter = document.querySelector("#list-filter").value.trim().toLowerCase();
  const statusFilter = document.querySelector("#list-status-filter").value;
  let items = [...list.items];
  if (filter) {
    items = items.filter((item) => {
      const origin = compareAvailable ? (item.origin === "compare" ? "compare" : "discover") : "";
      const trackers = (item.checks || []).map((check) => check.trackerName).join(" ");
      return `${item.artist} ${item.title} ${item.note || ""} ${origin} ${trackers} ${item.sourceName || ""} ${item.targetName || ""}`.toLowerCase().includes(filter);
    });
  }
  if (statusFilter !== "all") items = items.filter((item) => item.status === statusFilter);

  const sort = document.querySelector("#list-sort").value;
  items.sort((a, b) => {
    if (sort === "added-asc") return (a.addedAt || 0) - (b.addedAt || 0);
    if (sort === "artist") return compareText(a.artist, b.artist) || compareText(a.title, b.title);
    if (sort === "title") return compareText(a.title, b.title) || compareText(a.artist, b.artist);
    if (sort === "year-desc") return (Number(b.year) || 0) - (Number(a.year) || 0) || compareText(a.artist, b.artist);
    if (sort === "status") {
      const order = { planned: 0, uploaded: 1, skipped: 2 };
      return (order[a.status] ?? 0) - (order[b.status] ?? 0) || compareText(a.artist, b.artist) || compareText(a.title, b.title);
    }
    return (b.addedAt || 0) - (a.addedAt || 0);
  });
  return items;
}

let hiddenLinkServices = new Set();
let compareAvailable = false;

function linkHtml(item) {
  const links = [];
  const direct = { ...(item.partialLinks || {}), ...(item.directLinks || {}) };
  const services = [
    ["deezer", "Deezer"],
    ["tidal", "TIDAL"],
    ["qobuz", "Qobuz"],
    ["apple", "Apple Music"],
    ["amazon", "Amazon Music"],
    ["spotify", "Spotify"],
    ["discogs", "Discogs"],
  ];
  for (const [key, name] of services) {
    if (hiddenLinkServices.has(key)) continue;
    const url = key === "deezer"
      ? (item.streamingSource && item.streamingSource !== "Deezer" && !direct.deezer ? direct.deezer : item.links?.deezer || direct.deezer || item.link)
      : direct[key] || (key === "tidal" ? item.tidalUrl : "") || (key === "discogs" ? item.discogsUrl : "");
    if (url) links.push(`<a class="confirmed" href="${escapeHtml(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${name} ↗</a>`);
  }
  return links.join("");
}

function recheckHtml(item) {
  const recheck = item.recheck;
  if (!recheck) return "";
  const found = (recheck.checks || []).find((check) => check.status === "found" && check.match);
  let match = "";
  if (found) {
    const label = `${escapeHtml(found.trackerName)}: matched ${escapeHtml(decodeEntities(found.match.artist || ""))} – ${escapeHtml(decodeEntities(found.match.title || ""))}`;
    match = found.match.url
      ? `<a href="${escapeHtml(safeUrl(found.match.url))}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  }
  const checks = recheck.checks || [];
  const present = checks.filter((check) => check.status === "found").map((check) => check.trackerName);
  const absent = checks.filter((check) => check.status === "missing").map((check) => check.trackerName);
  const differs = present.length && absent.length && !checks.some((check) => check.status === "error" || check.status === "skipped");
  const label = differs
    ? `On ${present.join(" and ")}, missing from ${absent.join(" and ")}`
    : recheck.status === "found"
      ? `Found on ${present.join(" and ") || "a tracker"}`
      : recheck.status === "unverified"
        ? "Unverified"
        : recheck.status === "review"
          ? `Possible duplicate on ${checks.filter((check) => check.status === "review").map((check) => check.trackerName).join(" and ") || "a tracker"}`
        : absent.length
          ? `Missing from ${absent.join(" and ")}`
          : "Still missing from music trackers";
  const missingFlac = checks
    .filter((check) => check.status === "found" && Array.isArray(check.match?.formats) && check.match.formats.length && !check.match.formats.some((format) => String(format).toUpperCase() === "FLAC"))
    .map((check) => ` · ${escapeHtml(check.trackerName)}: ${escapeHtml(check.match.formats.join(", "))} · <span class="missing-flac">Missing FLAC</span>`)
    .join("");
  return `<div class="match-info list-recheck ${escapeHtml(recheck.status)}"><strong>${label}</strong>${match ? ` · ${match}` : ""}${missingFlac}</div>`;
}

function savedTrackerHtml(item) {
  if (item.recheck) return "";
  const checks = item.checks || [];
  const details = [];
  const present = checks.filter((check) => check.status === "found");
  const absent = checks.filter((check) => check.status === "missing").map((check) => check.trackerName);
  const differs = checks.length > 1 && present.length && absent.length && !checks.some((check) => check.status === "error" || check.status === "skipped");
  if (!differs && absent.length && !present.length && !checks.some((check) => check.status === "error" || check.status === "skipped" || check.status === "unverified")) {
    details.push(`<strong>Missing from ${absent.map(escapeHtml).join(" and ")}</strong>`);
  }
  if (!differs && present.length && !absent.length && !checks.some((check) => check.status === "error" || check.status === "skipped" || check.status === "unverified")) {
    details.push(`<strong>Found on ${present.map((check) => escapeHtml(check.trackerName)).join(" and ")}</strong>`);
  }
  const uncertain = checks.filter((check) => check.status === "unverified" || check.status === "error").map((check) => check.trackerName);
  if (uncertain.length && !details.length) {
    details.push(`<strong>Unverified on ${uncertain.map(escapeHtml).join(" and ")}</strong>`);
  }
  if (differs) {
    const links = present.map((check) => {
      const name = escapeHtml(check.trackerName);
      return check.match?.url
        ? `<a href="${escapeHtml(safeUrl(check.match.url))}" target="_blank" rel="noopener noreferrer">${name} ↗</a>`
        : name;
    });
    details.push(`<strong>On ${links.join(" and ")}, missing from ${absent.map(escapeHtml).join(" and ")}</strong>`);
  }
  for (const check of present) {
    const formats = Array.isArray(check.match?.formats) ? check.match.formats : [];
    if (!formats.length || formats.some((format) => String(format).toUpperCase() === "FLAC")) continue;
    details.push(`${escapeHtml(check.trackerName)}: ${escapeHtml(formats.join(", "))} · <span class="missing-flac">Missing FLAC</span>`);
  }
  return details.length ? `<div class="match-info">${details.join(" · ")}</div>` : "";
}

function siteLogAction(item) {
  if (item.origin !== "compare") return "";
  const query = encodeURIComponent([item.artist, item.title].filter(Boolean).join(" "));
  const orpheus = item.compareTarget === "orpheus";
  const href = orpheus
    ? `https://orpheus.network/log.php?search=${query}`
    : `https://redacted.sh/log.php?search=${query}`;
  const label = orpheus ? "Check OPS site log" : "Check RED site log";
  return `<a href="${href}" target="_blank" rel="noopener noreferrer" title="Check for earlier deletions before uploading.">${label} ↗</a>`;
}

function itemMenu(item) {
  const key = escapeHtml(entryId(item));
  const noteKey = escapeHtml(item.key);
  const actions = [
    item.status === "uploaded"
      ? ""
      : `<button type="button" class="link-button mark-action" data-status-key="${key}" data-status="uploaded">Mark as uploaded</button>`,
    item.status === "skipped"
      ? ""
      : `<button type="button" class="link-button mark-action" data-status-key="${key}" data-status="skipped">Mark as skipped</button>`,
    item.status === "uploaded" || item.status === "skipped"
      ? `<button type="button" class="link-button mark-action" data-status-key="${key}" data-status="planned">Clear mark</button>`
      : "",
    `<button type="button" class="link-button note-action" data-note-key="${noteKey}">${item.note ? "Edit note" : "Add note"}</button>`,
    `<button type="button" class="link-button list-action" data-remove-key="${key}">Remove from list</button>`,
    `<button type="button" class="link-button copy-details" data-details="${escapeHtml(releaseDetailsLine(item))}">Copy release details</button>`,
  ].filter(Boolean).join("");
  return `<details class="more-links">
    <summary aria-label="More options" title="More options">•••</summary>
    <div class="more-links-menu" popover="manual">${siteLogAction(item)}<div class="menu-actions">${actions}</div></div>
  </details>`;
}

function releaseDetailsLine(item) {
  const year = item.year ? ` (${item.year})` : "";
  const barcode = item.upc ? ` · ${item.upc}` : "";
  return `${item.artist || ""} – ${item.title || ""}${year}${barcode}`;
}

document.addEventListener("click", async (event) => {
  const details = event.target.closest(".copy-details");
  if (!details) return;
  details.closest(".more-links").open = false;
  try {
    await navigator.clipboard.writeText(details.dataset.details);
    window.showToast("Release details copied.", null, 3000);
  } catch {
    await showMessage(details.dataset.details);
  }
});

function formatUploadDate(value) {
  if (!value) return "";
  return new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function formatBounty(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value} B`;
}

function openRequestsHtml(item) {
  if (!Array.isArray(item.openRequests) || !item.openRequests.length) return "";
  const acronym = item.compareTarget === "orpheus" ? "OPS" : "RED";
  const label = item.openRequests.length === 1 ? `Open ${acronym} request` : `Open ${acronym} requests`;
  const requests = item.openRequests.map((request) => {
    const need = request.need ? ` · ${escapeHtml(request.need)}` : "";
    const weak = request.weak ? ` <em>(title only, no artist listed)</em>` : "";
    return `<a href="${escapeHtml(safeUrl(request.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(request.title)} ↗</a> · bounty ${escapeHtml(formatBounty(request.bounty))}${need}${weak}`;
  }).join("<br>");
  return `<div class="trust-note trust-request"><strong>${label}:</strong> ${requests}</div>`;
}

function listStatusWithRules(item) {
  const rules = uploadRulesHtml(item);
  const status = recheckHtml(item) || savedTrackerHtml(item);
  if (status) return rules ? status.replace(/<\/div>$/, `${rules}</div>`) : status;
  return rules ? `<div class="match-info">${rules}</div>` : "";
}

function uploadRulesHtml(item) {
  const bandcamp = item.generatedContent?.url && item.generatedContent?.matched
    ? ` <a href="${escapeHtml(safeUrl(item.generatedContent.url))}" target="_blank" rel="noopener noreferrer">Bandcamp ↗</a>`
    : "";
  const blocked = Array.isArray(item.uploadRestriction) && item.uploadRestriction.length
    ? `<div class="upload-restriction"><strong>Do Not Upload:</strong> ${item.uploadRestriction.map(escapeHtml).join(" ")}${item.uploadWarning?.length ? "" : bandcamp}</div>`
    : "";
  const warning = Array.isArray(item.uploadWarning) && item.uploadWarning.length
    ? `<div class="upload-restriction upload-warning"><strong>Possible Do Not Upload match:</strong> ${item.uploadWarning.map(escapeHtml).join(" ")} Check the tracker's rules before uploading.${bandcamp}</div>`
    : "";
  const trustWarnings = [];
  if (item.catalogueWarning) trustWarnings.push(item.catalogueWarning);
  if (item.artistHistoryNote?.level === "high") trustWarnings.push(item.artistHistoryNote.text);
  const warnings = [
    ...(item.creditWarnings || []),
    ...(item.traitWarnings || []),
    ...(item.sourceFlagWarnings || []),
    ...(item.transcodeWarning ? [item.transcodeWarning] : []),
    ...trustWarnings,
  ];
  if (item.sourceAgeNote?.level === "recent" && item.sourceAgeNote.text) warnings.push(item.sourceAgeNote.text);
  const extra = warnings.length
    ? `<div class="upload-restriction upload-warning warning-group"><strong>${warnings.length === 1 ? "Warning" : "Warnings"}</strong><ul>${warnings.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul></div>`
    : "";
  const vinyl = item.vinylNote ? `<div class="upload-restriction upload-note">${escapeHtml(item.vinylNote)}</div>` : "";
  return `${blocked}${warning}${extra}${vinyl}${openRequestsHtml(item)}`;
}

function compareStatusHtml(item) {
  const targetName = item.targetName || "destination tracker";
  const recheck = item.compareRecheck;
  const targetUrl = recheck?.targetUrl || item.targetUrl;
  const link = targetUrl
    ? ` · <a href="${escapeHtml(safeUrl(targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(targetName)} ↗</a>`
    : "";
  if (recheck?.status === "has-flac") {
    return `<div class="match-info"><strong>${escapeHtml(targetName)} now has FLAC</strong>${link}</div>`;
  }
  if (recheck?.status === "unverified") {
    return `<div class="match-info">${escapeHtml(recheck.reason || "Unverified")}${link}</div>`;
  }
  const destination = recheck?.status || item.destination;
  if (destination === "missing-flac") {
    const formats = (recheck?.formats || item.targetFormats || []).join(", ");
    return `<div class="match-info"><strong>On ${escapeHtml(targetName)} without FLAC</strong>${formats ? ` · ${escapeHtml(formats)}` : ""}${link}</div>`;
  }
  return `<div class="match-info"><strong>Missing from ${escapeHtml(targetName)}</strong></div>`;
}

function compareItemHtml(item) {
  const key = escapeHtml(entryId(item));
  const meta = [
    item.year,
    item.releaseType,
    item.media,
    item.encoding,
  ].filter(Boolean).join(" · ");
  const uploaded = item.uploadedAt ? `<div class="meta compare-uploaded">Uploaded ${escapeHtml(formatUploadDate(item.uploadedAt))}</div>` : "";
  const badge = item.status === "uploaded"
    ? '<span class="mark-badge uploaded">Uploaded</span>'
    : item.status === "skipped"
      ? '<span class="mark-badge skipped">Skipped</span>'
      : "";
  const sourceName = item.sourceName || "source tracker";
  return `
    <article class="card list-item compare-item list-compare-item${selected.has(entryId(item)) ? " selected" : ""}${item.status === "uploaded" ? " marked-uploaded" : item.status === "skipped" ? " marked-skipped" : ""}">
      <label class="select-release" title="Select release">
        <input type="checkbox" class="release-checkbox" data-key="${key}" aria-label="Select ${escapeHtml(item.artist)} – ${escapeHtml(item.title)}" ${selected.has(entryId(item)) ? "checked" : ""} />
      </label>
      <div class="card-body">
        <h3>${escapeHtml(item.title)}</h3>
        <div class="artist-name">${escapeHtml(item.artist)}</div>
        <div class="meta">${compareAvailable ? '<span class="list-origin compare">Compare</span>' : ""}<span>${escapeHtml(meta)}</span>${badge}</div>
        ${uploaded}
        <div class="links">
          <a class="confirmed" href="${escapeHtml(safeUrl(item.sourceUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(sourceName)} FLAC ↗</a>
          ${itemMenu(item)}
        </div>
        ${compareStatusHtml(item).replace(/<\/div>$/, `${uploadRulesHtml(item)}</div>`)}
        ${item.note ? `<p class="release-note">${escapeHtml(item.note)}</p>` : ""}
      </div>
    </article>`;
}

function itemHtml(item) {
  if (item.origin === "compare") return compareItemHtml(item);
  const key = escapeHtml(entryId(item));
  const cover = item.cover
    ? `<img class="cover" src="${escapeHtml(safeUrl(item.cover))}" alt="" loading="lazy" />`
    : `<div class="cover placeholder">♪</div>`;
  const typeLabels = { album: "album", ep: "EP", single: "single", compile: "compilation", compilation: "compilation", soundtrack: "soundtrack", anthology: "anthology" };
  const releaseType = item.releaseType || item.recordType;
  const meta = [item.year, typeLabels[releaseType] || releaseType, item.tracks ? `${item.tracks} tracks` : null].filter(Boolean).join(" · ");
  const badge = item.status === "uploaded"
    ? '<span class="mark-badge uploaded">Uploaded</span>'
    : item.status === "skipped"
      ? '<span class="mark-badge skipped">Skipped</span>'
      : "";
  const quality = item.tidalQuality === "24-bit" || item.tidalQuality === "16-bit"
    ? `<span class="quality-badge ${item.tidalQuality === "24-bit" ? "hires" : "lossless"}">TIDAL ${item.tidalQuality}</span>`
    : "";
  return `
    <article class="card list-item${selected.has(entryId(item)) ? " selected" : ""}${item.status === "uploaded" ? " marked-uploaded" : item.status === "skipped" ? " marked-skipped" : ""}">
      <label class="select-release" title="Select release">
        <input type="checkbox" class="release-checkbox" data-key="${key}" aria-label="Select ${escapeHtml(item.artist)} – ${escapeHtml(item.title)}" ${selected.has(entryId(item)) ? "checked" : ""} />
      </label>
      ${cover}
      <div class="card-body">
        <h3>${escapeHtml(item.title)}</h3>
        <div class="artist-name">${escapeHtml(item.artist)}</div>
        <div class="meta">${compareAvailable ? '<span class="list-origin">Discover</span>' : ""}${quality}<span>${escapeHtml(meta)}</span>${badge}</div>
        <div class="links">${linkHtml(item)}${itemMenu(item)}</div>
        ${listStatusWithRules(item)}
        ${item.note ? `<p class="release-note">${escapeHtml(item.note)}</p>` : ""}
      </div>
    </article>`;
}

function renderTabs() {
  document.querySelector("#list-tabs").innerHTML = lists.map((list) => `
    <button type="button" class="tab${list.id === activeListId ? " active" : ""}" role="tab" aria-selected="${list.id === activeListId}" data-list-id="${escapeHtml(list.id)}">
      ${escapeHtml(list.name)} <span>${list.items.length}</span>
    </button>`).join("");
}

function renderPagination(total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (currentPage > pages) currentPage = pages;
  const element = document.querySelector("#list-pagination");
  if (pages <= 1) {
    element.hidden = true;
    element.innerHTML = "";
    return;
  }
  const start = (currentPage - 1) * PAGE_SIZE + 1;
  const end = Math.min(total, currentPage * PAGE_SIZE);
  element.hidden = false;
  element.innerHTML = `<span class="page-status">Showing ${start}–${end} of ${total}</span>
    <span class="pagination-controls">
      <button type="button" class="secondary page-button" data-page="${currentPage - 1}" aria-label="Previous page" ${currentPage <= 1 ? "disabled" : ""}>Previous</button>
      <span class="page-numbers">Page ${currentPage} of ${pages}</span>
      <button type="button" class="secondary page-button" data-page="${currentPage + 1}" aria-label="Next page" ${currentPage >= pages ? "disabled" : ""}>Next</button>
    </span>`;
}

function renderSelection(items) {
  const selectedShown = items.filter((item) => selected.has(entryId(item))).length;
  const all = document.querySelector("#list-select-all");
  all.checked = items.length > 0 && selectedShown === items.length;
  all.indeterminate = selectedShown > 0 && selectedShown < items.length;
  all.disabled = items.length === 0;
  document.querySelector("#list-selection-count").textContent = `${selected.size} selected`;
  document.querySelector("#list-selection-count").hidden = selected.size === 0;
  document.querySelector("#list-selection-actions").hidden = selected.size === 0;
  const exportSelected = document.querySelector("#list-export-selected");
  exportSelected.disabled = selected.size === 0;
  exportSelected.textContent = selected.size > 0 ? `Export selected (${selected.size})` : "Export selected";
  document.querySelector("#list-selection-actions-row").hidden = selected.size === 0 && !recheckId;
  placeListSelectionActions();
  for (const id of ["list-planned", "list-uploaded", "list-skipped", "list-remove", "list-recheck"]) {
    document.querySelector(`#${id}`).disabled = selected.size === 0 || Boolean(recheckId);
  }
  const list = activeList();
  document.querySelector("#delete-list").disabled = lists.length <= 1;
}

function render() {
  const list = activeList();
  if (list) activeListId = list.id;
  const exportMenu = document.querySelector("#list-export-menu");
  exportMenu.hidden = !list;
  if (list) {
    document.querySelector("#list-export-csv").href = `/api/lists/${encodeURIComponent(list.id)}/export?format=csv`;
  }
  renderTabs();
  const items = shownItems();
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  if (currentPage > pages) currentPage = pages;
  const visible = items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  document.querySelector("#list-items").innerHTML = visible.map(itemHtml).join("");
  renderPagination(items.length);
  renderSelection(items);
  const hasItems = Boolean(list?.items.length);
  document.querySelector("#lists-toolbar").hidden = !hasItems;
  document.querySelector("#list-selection-bar").hidden = !hasItems;
  const empty = document.querySelector("#list-empty");
  empty.hidden = items.length > 0;
  empty.innerHTML = list?.items.length
    ? "No releases on this list match the filter."
    : compareAvailable
      ? 'This list is empty. Select releases on <a href="/">Discover</a> or <a href="/compare">Compare</a> and choose Add to list.'
      : 'This list is empty. Select releases on <a href="/">Discover</a> and choose Add to list.';
}

let renderedLists = "";
let loadSequence = 0;

async function load() {
  const sequence = ++loadSequence;
  const data = await api("/api/lists");
  if (sequence !== loadSequence) return;
  const snapshot = JSON.stringify(data.lists || []);
  if (snapshot === renderedLists && lists.length) return;
  renderedLists = snapshot;
  lists = data.lists || [];
  compareAvailable = data.compareAvailable === true;
  if (!lists.some((list) => list.id === activeListId)) activeListId = lists[0]?.id || "";
  const keys = new Set((activeList()?.items || []).map((item) => entryId(item)));
  for (const key of [...selected]) {
    if (!keys.has(key)) selected.delete(key);
  }
  render();
}

function selectList(id) {
  activeListId = id;
  selected.clear();
  currentPage = 1;
  history.replaceState(null, "", `/lists?list=${encodeURIComponent(id)}`);
  render();
}

document.querySelector("#list-tabs").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-list-id]");
  if (tab) selectList(tab.dataset.listId);
});

function listNameProblem(value, currentLists, exceptId = "") {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!name) return "Enter a name for the list.";
  if (currentLists.some((list) => list.id !== exceptId && list.name.toLowerCase() === name.toLowerCase())) {
    return `A list named “${name}” already exists. Choose a different name.`;
  }
  return "";
}

document.querySelector("#new-list").addEventListener("click", async () => {
  const answer = await askText("Name for the new list", {
    maxLength: 80,
    confirmLabel: "Create",
    validate: (value) => listNameProblem(value, lists),
  });
  if (!answer) return;
  try {
    const created = await api("/api/lists", { method: "POST", body: JSON.stringify({ name: answer.value }) });
    activeListId = created.id;
    selected.clear();
    await load();
    history.replaceState(null, "", `/lists?list=${encodeURIComponent(created.id)}`);
  } catch (error) {
    await showMessage(error.message);
  }
});

document.querySelector("#rename-list").addEventListener("click", async () => {
  const list = activeList();
  if (!list) return;
  const answer = await askText("List name", {
    value: list.name,
    maxLength: 80,
    validate: (value) => listNameProblem(value, lists, list.id),
  });
  if (!answer) return;
  try {
    await api(`/api/lists/${list.id}`, { method: "PATCH", body: JSON.stringify({ name: answer.value }) });
    await load();
  } catch (error) {
    await showMessage(error.message);
  }
});

document.querySelector("#delete-list").addEventListener("click", async () => {
  const list = activeList();
  if (!list) return;
  if (!(await askConfirm(`Delete the list “${list.name}”? Uploaded and skipped marks and notes are kept.`, { confirmLabel: "Delete", danger: true }))) return;
  try {
    await api(`/api/lists/${list.id}`, { method: "DELETE" });
    activeListId = "";
    selected.clear();
    await load();
    history.replaceState(null, "", "/lists");
  } catch (error) {
    await showMessage(error.message);
  }
});

for (const id of ["list-filter", "list-status-filter", "list-sort"]) {
  document.querySelector(`#${id}`).addEventListener(id === "list-filter" ? "input" : "change", () => {
    currentPage = 1;
    const shown = new Set(shownItems().map((item) => entryId(item)));
    for (const key of [...selected]) {
      if (!shown.has(key)) selected.delete(key);
    }
    render();
  });
}

document.querySelector("#list-items").addEventListener("change", async (event) => {
  const box = event.target.closest(".release-checkbox");
  if (box) {
    if (box.checked) selected.add(box.dataset.key);
    else selected.delete(box.dataset.key);
    box.closest(".card")?.classList.toggle("selected", box.checked);
    renderSelection(shownItems());
    return;
  }
});

document.querySelector("#list-select-all").addEventListener("change", (event) => {
  for (const item of shownItems()) {
    if (event.target.checked) selected.add(entryId(item));
    else selected.delete(entryId(item));
  }
  render();
});

async function setSelectedStatus(value) {
  const list = activeList();
  try {
    const result = await api(`/api/lists/${list.id}/status`, {
      method: "POST",
      body: JSON.stringify({ keys: [...selected], status: value }),
    });
    status(value === "planned"
      ? `Mark cleared for ${result.updated} ${result.updated === 1 ? "release" : "releases"}.`
      : `${result.updated} ${result.updated === 1 ? "release" : "releases"} marked as ${value}.`, "ok");
    selected.clear();
    await load();
  } catch (error) {
    await showMessage(error.message);
  }
}

document.querySelector("#list-planned").addEventListener("click", () => setSelectedStatus("planned"));
document.querySelector("#list-uploaded").addEventListener("click", () => setSelectedStatus("uploaded"));
document.querySelector("#list-skipped").addEventListener("click", () => setSelectedStatus("skipped"));

document.querySelector("#list-management-menu").addEventListener("click", (event) => {
  if (event.target.closest(".selection-menu-options button")) {
    document.querySelector("#list-management-menu").open = false;
  }
});

document.querySelector("#list-mark-menu").addEventListener("click", (event) => {
  if (event.target.closest(".selection-menu-options button")) {
    document.querySelector("#list-mark-menu").open = false;
  }
});

document.addEventListener("click", (event) => {
  document.querySelectorAll(".selection-menu[open]").forEach((menu) => {
    if (!menu.contains(event.target)) menu.open = false;
  });
  const exportMenu = document.querySelector("#list-export-menu");
  if (exportMenu.open && !exportMenu.contains(event.target)) exportMenu.open = false;
  if (event.target.closest(".export-options a") || event.target.closest(".export-options button")) exportMenu.open = false;
});

document.querySelector("#list-export-selected").addEventListener("click", async () => {
  const list = activeList();
  const keys = [...selected];
  if (!list || !keys.length) return;
  document.querySelector("#list-export-menu").open = false;
  try {
    const response = await fetch(`/api/lists/${encodeURIComponent(list.id)}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "The selected releases could not be exported.");
    }
    const disposition = response.headers.get("Content-Disposition") || "";
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    let filename = "list-selected.csv";
    if (encoded) {
      try {
        filename = decodeURIComponent(encoded[1]);
      } catch {
        filename = "list-selected.csv";
      }
    }
    const objectUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error) {
    await showMessage(error.message || "The selected releases could not be exported.");
  }
});

async function removeKeys(keys) {
  const list = activeList();
  try {
    const result = await api(`/api/lists/${list.id}/remove`, { method: "POST", body: JSON.stringify({ keys }) });
    for (const key of keys) selected.delete(key);
    status(`${result.removed} ${result.removed === 1 ? "release" : "releases"} removed from ${list.name}.`, "ok");
    await load();
  } catch (error) {
    await showMessage(error.message);
  }
}

document.querySelector("#list-remove").addEventListener("click", async () => {
  if (!(await askConfirm(`Remove ${selected.size} selected ${selected.size === 1 ? "release" : "releases"} from this list?`, { confirmLabel: "Remove", danger: true }))) return;
  await removeKeys([...selected]);
});

document.querySelector("#list-items").addEventListener("click", async (event) => {
  const mark = event.target.closest("[data-status-key]");
  if (mark) {
    const list = activeList();
    mark.closest(".more-links").open = false;
    try {
      await api(`/api/lists/${list.id}/status`, {
        method: "POST",
        body: JSON.stringify({ keys: [mark.dataset.statusKey], status: mark.dataset.status }),
      });
      await load();
    } catch (error) {
      await showMessage(error.message);
    }
    return;
  }
  const remove = event.target.closest("[data-remove-key]");
  if (remove) {
    remove.closest(".more-links").open = false;
    const item = activeList()?.items.find((entry) => entryId(entry) === remove.dataset.removeKey);
    const name = item ? `${item.artist} – ${item.title}` : "this release";
    if (!(await askConfirm(`Remove ${name} from this list?`, { confirmLabel: "Remove", danger: true }))) return;
    await removeKeys([remove.dataset.removeKey]);
    return;
  }
  const note = event.target.closest("[data-note-key]");
  if (!note) return;
  note.closest(".more-links").open = false;
  const item = activeList()?.items.find((entry) => entry.key === note.dataset.noteKey);
  if (!item) return;
  const answer = await askText(`Note for ${item.artist} – ${item.title}`, noteDialogOptions(item.note || ""));
  if (!answer) return;
  try {
    await api("/api/notes", {
      method: "POST",
      body: JSON.stringify({ album: { key: item.key, artist: item.artist, title: item.title }, note: answer.value }),
    });
    await load();
  } catch (error) {
    await showMessage(error.message);
  }
});

async function followRecheck() {
  if (!recheckId) return;
  try {
    const result = await api(`/api/rechecks/${recheckId}`);
    if (result.status === "queued" || result.status === "running") {
      status(result.total ? `${result.message} (${result.checked} of ${result.total})` : result.message);
      document.querySelector("#list-stop-recheck").hidden = false;
      await load();
      recheckTimer = setTimeout(followRecheck, 1500);
      return;
    }
    status(result.message, result.status === "error" ? "bad" : "ok");
  } catch (error) {
    if (!/not found/i.test(error.message || "")) {
      status("The recheck status could not be loaded. Trying again…", "bad");
      recheckTimer = setTimeout(followRecheck, 3000);
      return;
    }
    status(error.message, "bad");
  }
  recheckId = null;
  document.querySelector("#list-stop-recheck").hidden = true;
  await load();
}

async function startRecheck(keys) {
  const list = activeList();
  if (!list) return;
  const count = keys ? keys.length : list.items.length;
  if (!(await askConfirm(`Check ${count} ${count === 1 ? "release" : "releases"} on “${list.name}” against the trackers again?`, { confirmLabel: "Check again" }))) return;
  try {
    const started = await api(`/api/lists/${list.id}/recheck`, {
      method: "POST",
      body: JSON.stringify(keys ? { keys } : {}),
    });
    recheckId = started.id;
    for (const key of keys || []) selected.delete(key);
    render();
    followRecheck();
  } catch (error) {
    status(error.message, "bad");
  }
}

document.querySelector("#list-recheck").addEventListener("click", () => {
  if (selected.size) startRecheck([...selected]);
});
document.querySelector("#list-stop-recheck").addEventListener("click", async () => {
  if (!recheckId) return;
  await api(`/api/rechecks/${recheckId}/cancel`, { method: "POST" }).catch(() => undefined);
});

function placeMenu(menu) {
  const popup = menu.querySelector(".more-links-menu");
  if (!popup) return;
  const anchor = menu.querySelector("summary").getBoundingClientRect();
  const width = popup.offsetWidth;
  const height = popup.offsetHeight;
  let left = anchor.right - width;
  left = Math.max(8, Math.min(left, document.documentElement.clientWidth - width - 8));
  const below = anchor.bottom + 4;
  const openUp = below + height > window.innerHeight - 8 && anchor.top - height - 4 >= 8;
  popup.style.left = `${left}px`;
  popup.style.top = `${openUp ? anchor.top - height - 4 : below}px`;
}

function closeMenus(except) {
  document.querySelectorAll(".more-links[open]").forEach((menu) => {
    if (menu === except) return;
    menu.open = false;
    const popup = menu.querySelector(".more-links-menu");
    if (popup?.matches(":popover-open")) popup.hidePopover();
  });
}

document.querySelector("#list-items").addEventListener("toggle", (event) => {
  const menu = event.target.closest?.(".more-links");
  if (!menu) return;
  const popup = menu.querySelector(".more-links-menu");
  if (menu.open) {
    closeMenus(menu);
    if (popup && typeof popup.showPopover === "function" && !popup.matches(":popover-open")) popup.showPopover();
    placeMenu(menu);
  } else if (popup?.matches(":popover-open")) {
    popup.hidePopover();
  }
}, true);

document.addEventListener("click", (event) => {
  const menuLink = event.target.closest(".more-links-menu a");
  if (menuLink) {
    const menu = menuLink.closest(".more-links");
    if (menu) {
      menu.open = false;
      const popup = menu.querySelector(".more-links-menu");
      if (popup?.matches(":popover-open")) popup.hidePopover();
    }
  }
  if (!event.target.closest(".more-links")) closeMenus();
});

window.addEventListener("scroll", () => closeMenus(), true);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".selection-menu[open], #list-export-menu[open]").forEach((menu) => {
    menu.open = false;
    menu.querySelector("summary")?.focus();
  });
  document.querySelectorAll(".more-links[open]").forEach((menu) => {
    const summary = menu.querySelector("summary");
    closeMenus();
    summary?.focus();
  });
});

document.querySelector("#list-pagination").addEventListener("click", (event) => {
  const button = event.target.closest(".page-button");
  if (!button || button.disabled) return;
  currentPage = Number(button.dataset.page) || 1;
  render();
});

api("/api/settings")
  .then((settings) => {
    hiddenLinkServices = new Set(Array.isArray(settings.hiddenLinkServices) ? settings.hiddenLinkServices : []);
    if (lists.length) render();
  })
  .catch(() => undefined);

load().catch((error) => {
  const empty = document.querySelector("#list-empty");
  empty.hidden = false;
  empty.textContent = error.message || "Lists could not be loaded.";
});
