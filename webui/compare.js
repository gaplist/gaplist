const form = document.querySelector("#compare-form");
const startButton = document.querySelector("#compare-start");
const stopButton = document.querySelector("#compare-stop");
const selected = new Set();
const REVIEW_BATCH = 5;
let reviewPage = 0;

function formatBounty(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value} B`;
}

let comparison = null;
let pollTimer = null;
let viewVersion = 0;
let trackerAccess = {};
const openTraces = new Set();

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
    const url = new URL(String(value));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "#";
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

function itemKey(item) {
  return `${item.groupId || ""}:${item.torrentId}`;
}

function formatDate(value) {
  if (!value) return "";
  return new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function compareLogTracker() {
  return (comparison?.target || comparison?.options?.target) === "orpheus" ? "orpheus" : "redacted";
}

function releaseDetailsLine(item) {
  const year = item.year ? ` (${item.year})` : "";
  const barcode = item.upc ? ` · ${item.upc}` : "";
  return `${item.artist || ""} – ${item.title || ""}${year}${barcode}`;
}

function addFormatCommand(item) {
  const id = item?.torrentId;
  const group = item?.targetGroupId;
  if (id === null || id === undefined || id === "" || group === null || group === undefined || group === "") return "";
  const source = comparison?.source || comparison?.options?.source;
  const target = comparison?.target || comparison?.options?.target;
  if (source === "redacted" && target === "orpheus") return `curry ${id} red ops --group ${group}`;
  return `curry ${id} --group ${group}`;
}

function addFormatButton(item, label) {
  const command = addFormatCommand(item);
  if (!command) return "";
  return `<div class="add-format-command"><code>${escapeHtml(command)}</code><button type="button" class="link-button copy-add-format" data-command="${escapeHtml(command)}">${escapeHtml(label)}</button></div>`;
}

function addFormatHtml(item) {
  const targetName = comparison?.targetName || "destination tracker";
  const editions = Array.isArray(item.targetEditions) ? item.targetEditions.filter(Boolean) : [];
  const editionList = editions.length
    ? `<ul class="add-format-editions">${editions.map((edition) => `<li>${escapeHtml(edition)}</li>`).join("")}</ul>`
    : "";
  const groupLink = item.targetUrl
    ? `<a href="${escapeHtml(safeUrl(item.targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.targetTitle || `${targetName} group`)} ↗</a>`
    : escapeHtml(item.targetTitle || "");
  return `<div class="match-info"><strong>Existing group on ${escapeHtml(targetName)}</strong>${groupLink ? ` · ${groupLink}` : ""}${editionList}${addFormatButton(item, "Copy Add Format command")}</div>`;
}

function compareItemMenu(item) {
  const logQuery = encodeURIComponent([item.artist, item.title].filter(Boolean).join(" "));
  const orpheus = compareLogTracker() === "orpheus";
  const href = orpheus
    ? `https://orpheus.network/log.php?search=${logQuery}`
    : `https://redacted.sh/log.php?search=${logQuery}`;
  const label = orpheus ? "Check OPS site log" : "Check RED site log";
  return `<details class="more-links">
    <summary aria-label="More options" title="More options">•••</summary>
    <div class="more-links-menu" popover="manual">
      <a href="${href}" target="_blank" rel="noopener noreferrer" title="Check for earlier deletions before uploading.">${label} ↗</a>
      <div class="menu-actions">
        <button type="button" class="link-button copy-details" data-details="${escapeHtml(releaseDetailsLine(item))}">Copy release details</button>
      </div>
    </div>
  </details>`;
}

function compareWarningsHtml(item) {
  const warnings = [
    ...(item.creditWarnings || []),
    ...(item.traitWarnings || []),
    ...(item.sourceFlagWarnings || []),
    ...(item.transcodeWarning ? [item.transcodeWarning] : []),
    ...(item.ruleWarnings || []),
  ];
  if (item.catalogueWarning) warnings.push(item.catalogueWarning);
  if (item.artistHistoryNote?.level === "high" && item.artistHistoryNote.text) {
    warnings.push(item.artistHistoryNote.text);
  }
  if (item.sourceAgeNote?.level === "recent" && item.sourceAgeNote.text) warnings.push(item.sourceAgeNote.text);
  return warnings.length
    ? `<div class="upload-restriction upload-warning warning-group"><strong>${warnings.length === 1 ? "Warning" : "Warnings"}</strong><ul>${warnings.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul></div>`
    : "";
}

function compareTrustHtml(item) {
  const logTracker = compareLogTracker();
  const notes = [];
  const catalogueLinks = [];
  if (item.catalogue?.musicbrainz) catalogueLinks.push(`<a href="${escapeHtml(safeUrl(item.catalogue.musicbrainz))}" target="_blank" rel="noopener noreferrer">MusicBrainz ↗</a>`);
  if (item.catalogue?.discogs) catalogueLinks.push(`<a href="${escapeHtml(safeUrl(item.catalogue.discogs))}" target="_blank" rel="noopener noreferrer">Discogs ↗</a>`);
  if (catalogueLinks.length) notes.push(`<div class="trust-note trust-good">Catalogue entry: ${catalogueLinks.join(" · ")}</div>`);
  if (item.catalogue?.physical && /^web$/i.test(String(item.media || ""))) notes.push(`<div class="trust-note trust-good">A physical release was found.</div>`);
  if (item.artistHistoryNote?.text && item.artistHistoryNote.level !== "high") {
    const level = item.artistHistoryNote.level === "low" ? " trust-good" : "";
    notes.push(`<div class="trust-note${level}">${escapeHtml(item.artistHistoryNote.text)}</div>`);
  }
  if (item.sourceAgeNote?.text && item.sourceAgeNote.level !== "recent") {
    notes.push(`<div class="trust-note${item.sourceAgeNote.level === "low" ? " trust-good" : ""}">${escapeHtml(item.sourceAgeNote.text)}</div>`);
  }
  if (Array.isArray(item.openRequests) && item.openRequests.length) {
    const acronym = logTracker === "orpheus" ? "OPS" : "RED";
    const label = item.openRequests.length === 1 ? `Open ${acronym} request` : `Open ${acronym} requests`;
    const requests = item.openRequests.map((request) => {
      const need = request.need ? ` · ${escapeHtml(request.need)}` : "";
      const weak = request.weak ? ` <em>(title only, no artist listed)</em>` : "";
      return `<a href="${escapeHtml(safeUrl(request.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(request.title)} ↗</a> · bounty ${escapeHtml(formatBounty(request.bounty))}${need}${weak}`;
    }).join("<br>");
    notes.push(`<div class="trust-note trust-request"><strong>${label}:</strong> ${requests}</div>`);
  }
  return notes.join("");
}

function itemHtml(item, { selectable = true } = {}) {
  const key = itemKey(item);
  const meta = [item.year, item.releaseType, item.media, item.encoding].filter(Boolean).join(" · ");
  const uploaded = item.uploadedAt ? `<div class="meta compare-uploaded">Uploaded ${escapeHtml(formatDate(item.uploadedAt))}</div>` : "";
  const sourceName = comparison?.sourceName || "source tracker";
  const targetName = comparison?.targetName || "destination tracker";
  let destination = "";
  const bandcamp = item.generatedContent?.url && item.generatedContent?.matched
    ? ` <a href="${escapeHtml(safeUrl(item.generatedContent.url))}" target="_blank" rel="noopener noreferrer">Bandcamp ↗</a>`
    : "";
  const rules = `${Array.isArray(item.uploadRestriction) && item.uploadRestriction.length && !item.uploadBlocked
    ? `<div class="upload-restriction"><strong>Do Not Upload:</strong> ${item.uploadRestriction.map(escapeHtml).join(" ")}</div>`
    : ""}${Array.isArray(item.uploadWarning) && item.uploadWarning.length
    ? `<div class="upload-restriction upload-warning"><strong>Possible Do Not Upload match:</strong> ${item.uploadWarning.map(escapeHtml).join(" ")} Check the tracker's rules before uploading.${bandcamp}</div>`
    : ""}`;
  const evidence = Array.isArray(item.evidence) && item.evidence.length
    ? `<div class="possible-evidence">Evidence: ${item.evidence.map(escapeHtml).join(", ")}</div>`
    : "";
  const scores = item.review || item.dupeUncertain
    ? `<div class="possible-scores">Title ${escapeHtml(item.titleScore ?? "none")} · artist ${escapeHtml(item.artistScore ?? "none")}${item.targetTitle ? ` · ${escapeHtml(item.targetTitle)}` : ""}</div>`
    : "";
  const review = item.review || item.dupeUncertain
    ? `<label class="check review-check"><input type="checkbox" class="not-duplicate-checkbox" data-key="${escapeHtml(key)}" ${item.notDuplicate ? "checked" : ""} /> Checked, not a duplicate</label>`
    : "";
  const hidden = Array.isArray(item.hiddenReasons) && item.hiddenReasons.length
    ? `<div class="upload-restriction"><strong>Hidden:</strong> ${item.hiddenReasons.map(escapeHtml).join(" ")}${bandcamp}</div>`
    : "";
  const vinyl = item.vinylNote ? `<div class="upload-restriction upload-note">${escapeHtml(item.vinylNote)}</div>` : "";
  const missingTrace = item.destination === "missing" || item.destination === "missing-flac" || item.review || item.dupeUncertain
    ? lookupTraceHtml(item.trace, key, openTraces)
    : "";
  const checks = `${scores}${evidence}${hidden}${compareWarningsHtml(item)}${vinyl}${compareTrustHtml(item)}${review}${missingTrace}`;
  const ruleBlocksFormat = typeof item.reason === "string" && /^Rule 2\./.test(item.reason);
  const sameAlbumCommand = item.destination !== "add-format" && item.targetGroupId && !ruleBlocksFormat ? addFormatButton(item, "If same album: Add Format command") : "";
  if (item.destination === "add-format") {
    destination = `${addFormatHtml(item)}${rules ? `<div class="match-info">${rules}${checks}</div>` : checks ? `<div class="match-info">${checks}</div>` : ""}`;
  } else if (item.reason) {
    destination = `<div class="match-info">${escapeHtml(item.reason)}${item.uploadBlocked && !item.uploadWarning?.length ? bandcamp : ""}${item.targetUrl ? ` · <a href="${escapeHtml(safeUrl(item.targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(targetName)} ↗</a>` : ""}${sameAlbumCommand}${rules}${checks}</div>`;
  } else if (item.destination === "missing-flac") {
    const formats = (item.targetFormats || []).join(", ");
    destination = `<div class="match-info"><strong>On ${escapeHtml(targetName)} without FLAC</strong>${formats ? ` · ${escapeHtml(formats)}` : ""}${item.targetUrl ? ` · <a href="${escapeHtml(safeUrl(item.targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(targetName)} ↗</a>` : ""}${rules}${checks}</div>`;
  } else if (rules || checks) {
    destination = `<div class="match-info">${rules}${checks}</div>`;
  }
  return `
    <article class="card list-item compare-item${selected.has(key) ? " selected" : ""}">
      ${selectable ? `<label class="select-release" title="Select release">
        <input type="checkbox" class="release-checkbox" data-key="${escapeHtml(key)}" aria-label="Select ${escapeHtml(item.artist)} – ${escapeHtml(item.title)}" ${selected.has(key) ? "checked" : ""} />
      </label>` : ""}
      <div class="card-body">
        <h3>${escapeHtml(item.title)}</h3>
        <div class="artist-name">${escapeHtml(item.artist)}</div>
        <div class="meta">${escapeHtml(meta)}</div>
        ${uploaded}
        <div class="links">
          <a class="confirmed" href="${escapeHtml(safeUrl(item.sourceUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(sourceName)} FLAC ↗</a>
          ${compareItemMenu(item)}
        </div>
        ${destination}
      </div>
    </article>`;
}

const COMPARE_RELEASE_TYPES = ["album", "ep", "single", "compile", "soundtrack", "anthology"];
const COMPARE_TYPE_NAMES = {
  album: "album",
  "live album": "album",
  ep: "ep",
  single: "single",
  compilation: "compile",
  compile: "compile",
  soundtrack: "soundtrack",
  anthology: "anthology",
};

function releaseTypeAllowed(item) {
  const selected = comparison?.options?.recordTypes;
  if (!Array.isArray(selected) || COMPARE_RELEASE_TYPES.every((type) => selected.includes(type))) return true;
  const type = COMPARE_TYPE_NAMES[String(item.releaseType || "").trim().toLowerCase()];
  return Boolean(type) && selected.includes(type);
}

function comparisonResults() {
  return (comparison?.results || []).filter(releaseTypeAllowed);
}

function comparisonMissingResults() {
  return comparisonResults().filter((item) => item.destination !== "add-format");
}

function comparisonAddFormat() {
  return comparisonResults().filter((item) => item.destination === "add-format");
}

function comparisonUnverified() {
  return (comparison?.unverified || []).filter(releaseTypeAllowed);
}

function comparisonPossible() {
  return (comparison?.possibleDuplicates || []).filter(releaseTypeAllowed);
}

function comparisonHidden() {
  return (comparison?.hidden || []).filter(releaseTypeAllowed);
}

function hasWarnings(item) {
  if (Array.isArray(item.riskSummary) && item.riskSummary.length) return true;
  if (Array.isArray(item.uploadWarning) && item.uploadWarning.length) return true;
  if (item.vinylNote) return true;
  return false;
}

function visibleResults() {
  const results = comparisonMissingResults().filter((item) => !document.querySelector("#compare-no-warnings")?.checked || !hasWarnings(item));
  const query = document.querySelector("#compare-filter").value.trim().toLowerCase();
  const shown = query
    ? results.filter((item) => `${item.artist || ""} ${item.title || ""} ${item.year || ""}`.toLowerCase().includes(query))
    : results;
  const sort = document.querySelector("#compare-sort").value;
  const text = (value) => String(value || "").toLocaleLowerCase();
  const compareText = (a, b) => text(a).localeCompare(text(b), undefined, { sensitivity: "base" });
  const time = (value) => {
    const parsed = Date.parse(value || "");
    return Number.isNaN(parsed) ? 0 : parsed;
  };
  if (sort === "artist") shown.sort((a, b) => compareText(a.artist, b.artist) || compareText(a.title, b.title));
  if (sort === "title") shown.sort((a, b) => compareText(a.title, b.title) || compareText(a.artist, b.artist));
  if (sort === "year-desc") shown.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
  if (sort === "year-asc") shown.sort((a, b) => (Number(a.year) || 0) - (Number(b.year) || 0));
  if (sort === "uploaded-desc") shown.sort((a, b) => time(b.uploadedAt) - time(a.uploadedAt));
  if (sort === "uploaded-asc") shown.sort((a, b) => time(a.uploadedAt) - time(b.uploadedAt));
  return shown;
}

function reviewPages(items = visibleResults()) {
  return Math.max(1, Math.ceil(items.length / REVIEW_BATCH));
}

function batchResults() {
  const items = visibleResults();
  const pages = reviewPages(items);
  if (reviewPage >= pages) reviewPage = pages - 1;
  if (reviewPage < 0) reviewPage = 0;
  return items.slice(reviewPage * REVIEW_BATCH, reviewPage * REVIEW_BATCH + REVIEW_BATCH);
}

function selectedVisible() {
  return visibleResults().filter((item) => selected.has(itemKey(item)));
}

function selectedPossible() {
  return comparisonPossible().filter((item) => item.notDuplicate && selected.has(itemKey(item)));
}

function selectedForUpload() {
  return [...selectedVisible(), ...selectedPossible()].filter((item) => !item.hidden && !item.uploadBlocked && item.torrentId && item.destination !== "add-format" && !(typeof item.reason === "string" && item.reason.includes("Add Format into group")));
}

function renderSelection() {
  const results = batchResults();
  const all = document.querySelector("#compare-select-all");
  const count = selectedVisible().length + selectedPossible().length;
  all.checked = results.length > 0 && count === results.length;
  all.indeterminate = count > 0 && count < results.length;
  all.disabled = results.length === 0;
  document.querySelector("#compare-selection-count").textContent = `${count} selected`;
  document.querySelector("#compare-selection-count").hidden = count === 0;
  const commands = document.querySelector("#compare-commands");
  const commandsSummary = commands.querySelector("summary");
  const commandsEnabled = count > 0;
  commands.classList.toggle("disabled", !commandsEnabled);
  commandsSummary.setAttribute("aria-disabled", commandsEnabled ? "false" : "true");
  commandsSummary.title = commandsEnabled ? "" : "Select releases to use Actions";
  document.querySelector("#compare-download-torrents").textContent = count === 1 ? "Download torrent" : "Download torrents";
  document.querySelector("#compare-copy-torrent-id").textContent = count === 1 ? "Copy torrent ID" : "Copy torrent IDs";
  commandsSummary.tabIndex = commandsEnabled ? 0 : -1;
  if (!commandsEnabled) commands.open = false;
  document.querySelector("#compare-add-list").hidden = count === 0;
  const exportSelected = document.querySelector("#compare-export-selected");
  exportSelected.disabled = count === 0;
  exportSelected.textContent = count > 0 ? `Export selected (${count})` : "Export selected";
  document.querySelector("#compare-selection-bar .compare-selection-actions").hidden = count === 0;
}

function listNameProblem(value, lists, exceptId = "") {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!name) return "Enter a name for the list.";
  if (lists.some((list) => list.id !== exceptId && list.name.toLowerCase() === name.toLowerCase())) {
    return `A list named “${name}” already exists. Choose a different name.`;
  }
  return "";
}

async function chooseList() {
  const data = await api("/api/lists");
  const lists = data.lists || [];
  const choice = await askChoice("Choose a list", [
    ...lists.map((list) => ({ value: list.id, label: `${list.name} (${list.items.length})` })),
    { value: "__new", label: "New list…" },
  ], lists[0]?.id || "__new");
  if (!choice) return null;
  if (choice.value !== "__new") return choice.value;
  const named = await askText("Name for the new list", {
    maxLength: 80,
    confirmLabel: "Create",
    validate: (value) => listNameProblem(value, lists),
  });
  if (!named) return null;
  const created = await api("/api/lists", { method: "POST", body: JSON.stringify({ name: named.value }) });
  return created.id;
}

document.querySelector("#compare-add-list").addEventListener("click", async () => {
  if (!comparison) return;
  const keys = [...selectedVisible(), ...selectedPossible()].map(itemKey);
  if (!keys.length) return;
  const status = document.querySelector("#compare-selection-status");
  try {
    const listId = await chooseList();
    if (!listId) return;
    let result = await api(`/api/lists/${listId}/items`, {
      method: "POST",
      body: JSON.stringify({ comparisonId: comparison.id, keys }),
    });
    let added = result.added;
    let declined = 0;
    const duplicates = Array.isArray(result.duplicates) ? result.duplicates : [];
    let declinedKeys = new Set();
    if (duplicates.length) {
      const message = duplicates.length === 1
        ? `${duplicates[0].artist} – ${duplicates[0].title} appears to already be in ${result.name}. Add it again?`
        : `${duplicates.length} releases appear to already be in ${result.name}. Add them again?`;
      if (await askConfirm(message, { confirmLabel: "Add again" })) {
        const duplicateKeys = duplicates.map(itemKey);
        const again = await api(`/api/lists/${listId}/items`, {
          method: "POST",
          body: JSON.stringify({ comparisonId: comparison.id, keys: duplicateKeys, allowDuplicates: true }),
        });
        added += again.added;
      } else {
        declined = duplicates.length;
        declinedKeys = new Set(duplicates.map(itemKey));
      }
    }
    const addedText = added === 0 && declined
      ? `${declined} ${declined === 1 ? "release was" : "releases were"} already on ${result.name} and ${declined === 1 ? "was" : "were"} not added again.`
      : `${added} ${added === 1 ? "release" : "releases"} added to ${result.name}.`;
    const skipped = declined && added > 0 ? ` ${declined} ${declined === 1 ? "release was" : "releases were"} already on that list and ${declined === 1 ? "was" : "were"} not added again.` : "";
    status.textContent = `${addedText}${skipped}`;
    status.className = "key-status ok";
    window.showToast(`${addedText}${skipped}`, `/lists?list=${encodeURIComponent(listId)}`, 15000);
    for (const key of keys) {
      if (!declinedKeys.has(key)) selected.delete(key);
    }
    render();
  } catch (error) {
    await showMessage(error.message || "The releases could not be added to the list.");
  }
});

function render() {
  if (!comparison) return;
  if (reviewedComparisonId !== comparison.id) {
    reviewedComparisonId = comparison.id;
    reviewPage = 0;
  }
  const active = comparison.status === "running" || comparison.status === "queued";
  const configured = ["redacted", "orpheus"].filter((id) => trackerAccess[id]?.saved === true).length;
  startButton.disabled = active || (Object.keys(trackerAccess).length > 0 && configured < 2);
  stopButton.hidden = !active;
  form.querySelectorAll("input, select").forEach((control) => {
    control.disabled = active;
  });
  if (active) applyComparisonOptions(comparison);
  document.querySelector("#compare-progress").hidden = !active && comparison.status !== "error" && comparison.status !== "cancelled" && comparison.status !== "interrupted";
  document.querySelector("#compare-message").textContent = comparison.error || comparison.message || "";
  document.querySelector("#compare-count").textContent = active ? `${comparison.checked} / ${comparison.total}` : "";
  const percent = comparison.total ? Math.min(100, Math.round((comparison.checked / comparison.total) * 100)) : 0;
  document.querySelector("#compare-bar").style.width = `${comparison.status === "done" ? 100 : percent}%`;

  const results = comparisonMissingResults();
  const addFormat = comparisonAddFormat();
  const filtered = visibleResults();
  const shown = batchResults();
  const possible = comparisonPossible();
  const keys = new Set([...results, ...possible.filter((item) => item.notDuplicate)].map(itemKey));
  for (const key of [...selected]) if (!keys.has(key)) selected.delete(key);
  const pager = document.querySelector("#compare-review-pages");
  if (pager) {
    const pages = reviewPages(filtered);
    pager.hidden = filtered.length <= REVIEW_BATCH;
    document.querySelector("#compare-review-status").textContent = filtered.length
      ? `Showing ${reviewPage * REVIEW_BATCH + 1}–${Math.min(filtered.length, (reviewPage + 1) * REVIEW_BATCH)} of ${filtered.length}`
      : "";
    document.querySelector("#compare-review-prev").disabled = reviewPage === 0;
    document.querySelector("#compare-review-next").disabled = reviewPage >= pages - 1;
  }

  const hiddenItems = comparisonHidden();
  const showResults = results.length > 0 || addFormat.length > 0 || possible.length > 0 || comparisonUnverified().length > 0 || hiddenItems.length > 0 || ["done", "cancelled", "interrupted"].includes(comparison.status);
  const hiddenSection = document.querySelector("#compare-hidden");
  if (hiddenSection) {
    hiddenSection.hidden = hiddenItems.length === 0;
    document.querySelector("#compare-hidden-count").textContent = hiddenItems.length;
    const showHidden = document.querySelector("#compare-show-hidden")?.checked;
    document.querySelector("#compare-hidden-items").innerHTML = showHidden
      ? hiddenItems.map((item) => itemHtml(item, { selectable: false })).join("")
      : "";
  }
  document.querySelector("#compare-results").hidden = !showResults;
  document.querySelector("#compare-results-title").textContent = `FLAC on ${comparison.sourceName}, missing FLAC on ${comparison.targetName}`;
  document.querySelector("#compare-items").innerHTML = shown.map((item) => itemHtml(item)).join("");
  document.querySelector("#compare-selection-bar").hidden = results.length === 0 && !possible.some((item) => item.notDuplicate);
  document.querySelector("#compare-tools").hidden = results.length === 0;
  document.querySelector("#compare-filter-empty").hidden = results.length === 0 || filtered.length > 0;
  const addFormatSection = document.querySelector("#compare-add-format");
  addFormatSection.hidden = addFormat.length === 0;
  document.querySelector("#compare-add-format-count").textContent = addFormat.length;
  document.querySelector("#compare-add-format-items").innerHTML = addFormat.map((item) => itemHtml(item, { selectable: false })).join("");
  updateCompareExport();
  const empty = document.querySelector("#compare-empty");
  empty.hidden = results.length > 0 || addFormat.length > 0 || possible.length > 0 || comparisonUnverified().length > 0 || hiddenItems.length > 0 || active;
  if (comparison.status === "done") {
    empty.textContent = `No FLAC releases from ${comparison.sourceName} were missing FLAC on ${comparison.targetName}.`;
  } else {
    empty.textContent = "No results to show.";
  }

  const details = [];
  details.push(`${comparison.checked} checked`);
  if (comparison.present) details.push(`${comparison.present} already ${comparison.present === 1 ? "has" : "have"} FLAC on ${comparison.targetName}`);
  if (comparison.skippedRecent) details.push(`${comparison.skippedRecent} left out as recent uploads`);
  if (comparison.skippedUnknownTime) details.push(`${comparison.skippedUnknownTime} left out because the upload date was missing`);
  if (comparison.skippedPrevious) details.push(`${comparison.skippedPrevious} already checked in an earlier comparison`);
  document.querySelector("#compare-summary").textContent = details.join(" · ");
  document.querySelector("#compare-summary").classList.add("compare-summary");

  const possibleSection = document.querySelector("#compare-possible");
  possibleSection.hidden = possible.length === 0;
  document.querySelector("#compare-possible-tracker").textContent = comparison.targetName || "the destination tracker";
  document.querySelector("#compare-possible-count").textContent = possible.length;
  document.querySelector("#compare-possible-items").innerHTML = possible.map((item) => itemHtml(item, { selectable: Boolean(item.notDuplicate) })).join("");
  const unverified = comparisonUnverified();
  document.querySelector("#compare-unverified").hidden = unverified.length === 0;
  document.querySelector("#compare-unverified-count").textContent = unverified.length;
  document.querySelector("#compare-unverified-items").innerHTML = unverified.map((item) => itemHtml(item, { selectable: false })).join("");
  renderSelection();
}

async function poll(id, version = viewVersion) {
  clearTimeout(pollTimer);
  try {
    const next = await api(`/api/compare/${encodeURIComponent(id)}`);
    if (version !== viewVersion) return;
    comparison = next;
    render();
    if (comparison.status === "running" || comparison.status === "queued") {
      pollTimer = setTimeout(() => poll(id, version), 1500);
    }
  } catch (error) {
    if (version !== viewVersion) return;
    if (/not found/i.test(error.message || "")) {
      if (savedRunId && savedRunId === id) {
        comparison = null;
        document.querySelector("#compare-results").hidden = true;
        document.querySelector("#compare-progress").hidden = true;
        const message = document.querySelector("#saved-compare-error");
        message.textContent = "That comparison was not found.";
        message.hidden = false;
        return;
      }
      try {
        const latest = await api("/api/compare/latest");
        if (version !== viewVersion) return;
        if (isActiveComparison(latest.comparison)) {
          comparison = latest.comparison;
          render();
          pollTimer = setTimeout(() => poll(comparison.id, version), 1500);
        }
      } catch {
        if (version === viewVersion) pollTimer = setTimeout(() => poll(id, version), 3000);
      }
      return;
    }
    pollTimer = setTimeout(() => poll(id, version), 3000);
  }
}

function formOptions() {
  const data = new FormData(form);
  return {
    ...Object.fromEntries(data.entries()),
    recordTypes: data.getAll("recordType"),
  };
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = document.querySelector("#compare-error");
  error.hidden = true;
  const options = formOptions();
  if (options.source === options.target) {
    error.textContent = "Choose two different trackers.";
    error.hidden = false;
    return;
  }
  if (!options.recordTypes.length) {
    error.textContent = "Choose at least one release type.";
    error.hidden = false;
    return;
  }
  startButton.disabled = true;
  const version = ++viewVersion;
  clearTimeout(pollTimer);
  try {
    selected.clear();
    const started = await api("/api/compare", { method: "POST", body: JSON.stringify(options) });
    if (version !== viewVersion) return;
    if (new URLSearchParams(location.search).has("run")) {
      history.replaceState(null, "", "/compare");
      document.querySelector("#compare-controls").classList.remove("collapsed");
      document.querySelector("#compare-new").hidden = true;
      document.querySelector("#compare-title").textContent = "Compare trackers";
      document.querySelector("#history-back").hidden = true;
      document.querySelector("#saved-compare-error").hidden = true;
      document.querySelectorAll(".nav a").forEach((link) => {
        const compareLink = link.getAttribute("href") === "/compare";
        link.classList.toggle("active", compareLink);
        if (compareLink) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      });
      document.title = "Compare · Gaplist";
      const subtitle = document.querySelector(".brand-subtitle");
      if (subtitle) subtitle.textContent = "Compare";
    }
    comparison = started;
    render();
    poll(comparison.id, version);
  } catch (failure) {
    if (version !== viewVersion) return;
    startButton.disabled = false;
    error.textContent = failure.message;
    error.hidden = false;
    if (/year/i.test(failure.message)) document.querySelector("#compare-more").open = true;
    try {
      const latest = await api("/api/compare/latest");
      if (version !== viewVersion) return;
      if (isActiveComparison(latest.comparison)) {
        comparison = latest.comparison;
        render();
        poll(comparison.id, version);
      }
    } catch {
    }
  }
});

stopButton.addEventListener("click", async () => {
  if (!comparison) return;
  stopButton.disabled = true;
  const version = ++viewVersion;
  clearTimeout(pollTimer);
  try {
    const stopped = await api(`/api/compare/${encodeURIComponent(comparison.id)}/cancel`, { method: "POST" });
    if (version !== viewVersion) return;
    comparison = stopped;
    render();
  } catch (error) {
    if (version === viewVersion) {
      await showMessage(error.message);
      if (comparison?.status === "running" || comparison?.status === "queued") poll(comparison.id, version);
    }
  } finally {
    stopButton.disabled = false;
  }
});

document.querySelector("#compare-select-all").addEventListener("change", (event) => {
  document.querySelector("#compare-selection-status").textContent = "";
  for (const item of batchResults()) {
    if (event.target.checked) selected.add(itemKey(item));
    else selected.delete(itemKey(item));
  }
  render();
});

document.querySelector("#compare-items").addEventListener("change", (event) => {
  const checkbox = event.target.closest(".release-checkbox");
  if (!checkbox) return;
  if (checkbox.checked) selected.add(checkbox.dataset.key);
  else selected.delete(checkbox.dataset.key);
  document.querySelector("#compare-selection-status").textContent = "";
  checkbox.closest(".card")?.classList.toggle("selected", checkbox.checked);
  renderSelection();
});

document.querySelector("#compare-filter").addEventListener("input", () => {
  reviewPage = 0;
  render();
});
document.querySelector("#compare-review-prev")?.addEventListener("click", () => {
  reviewPage -= 1;
  render();
});
document.querySelector("#compare-review-next")?.addEventListener("click", () => {
  reviewPage += 1;
  render();
});
document.querySelector("#compare-possible-items").addEventListener("change", async (event) => {
  const mark = event.target.closest(".not-duplicate-checkbox");
  if (mark && comparison) {
    try {
      comparison = await api(`/api/compare/${encodeURIComponent(comparison.id)}/not-duplicate`, {
        method: "POST",
        body: JSON.stringify({ key: mark.dataset.key, notDuplicate: mark.checked }),
      });
      if (!mark.checked) selected.delete(mark.dataset.key);
      render();
    } catch (error) {
      mark.checked = !mark.checked;
      await showMessage(error.message || "The mark could not be saved.");
    }
    return;
  }
  const checkbox = event.target.closest(".release-checkbox");
  if (!checkbox) return;
  if (checkbox.checked) selected.add(checkbox.dataset.key);
  else selected.delete(checkbox.dataset.key);
  document.querySelector("#compare-selection-status").textContent = "";
  checkbox.closest(".card")?.classList.toggle("selected", checkbox.checked);
  renderSelection();
});
let reviewedComparisonId = null;
document.querySelector("#compare-no-warnings")?.addEventListener("change", () => render());
document.querySelector("#compare-show-hidden")?.addEventListener("change", () => render());
document.querySelector("#compare-sort").addEventListener("change", () => render());

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function compareCsv(items) {
  const sourceName = comparison?.sourceName || "source tracker";
  const targetName = comparison?.targetName || "destination tracker";
  const rows = items.map((item) => ({
    artist: item.artist || "",
    release: item.title || "",
    year: item.year ?? "",
    type: item.releaseType || "",
    uploaded: formatDate(item.uploadedAt),
    comparison: `FLAC on ${sourceName}, missing FLAC on ${targetName}`,
    sourceFlac: item.sourceUrl || "",
    torrentId: item.torrentId ?? "",
    destination: item.destination || "",
    targetGroupId: item.targetGroupId ?? "",
    targetEditions: Array.isArray(item.targetEditions) ? item.targetEditions.join(" | ") : "",
  }));
  const headers = ["Artist", "Release", "Year", "Type", "Uploaded", "Comparison", "Source FLAC", "Torrent ID", "Destination", "Target group ID", "Target editions"];
  const keys = ["artist", "release", "year", "type", "uploaded", "comparison", "sourceFlac", "torrentId", "destination", "targetGroupId", "targetEditions"];
  return "\uFEFF" + [headers, ...rows.map((row) => keys.map((key) => row[key]))]
    .map((row) => row.map(csvCell).join(","))
    .join("\r\n");
}

function downloadCompareCsv(items, filename) {
  const objectUrl = URL.createObjectURL(new Blob([compareCsv(items)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

function updateCompareExport() {
  document.querySelector("#compare-export-csv").disabled = comparisonResults().length === 0;
}

document.querySelector("#compare-export-csv").addEventListener("click", () => {
  const items = comparisonResults();
  if (!items.length) return;
  document.querySelector("#compare-export-menu").open = false;
  downloadCompareCsv(items, "comparison.csv");
});

document.querySelector("#compare-export-selected").addEventListener("click", () => {
  const items = selectedVisible();
  if (!items.length) return;
  document.querySelector("#compare-export-menu").open = false;
  downloadCompareCsv(items, "comparison-selected.csv");
});

document.addEventListener("click", (event) => {
  const menu = document.querySelector("#compare-export-menu");
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const menu = document.querySelector("#compare-export-menu");
  if (menu?.open) menu.open = false;
});

document.querySelector("#compare-commands").addEventListener("click", (event) => {
  const menu = document.querySelector("#compare-commands");
  if (menu.classList.contains("disabled") && event.target.closest("summary")) {
    event.preventDefault();
  }
});

document.querySelector("#compare-commands").addEventListener("toggle", () => {
  const menu = document.querySelector("#compare-commands");
  if (menu.open && menu.classList.contains("disabled")) menu.open = false;
});

document.addEventListener("click", (event) => {
  const menu = document.querySelector("#compare-commands");
  if (menu.open && !menu.contains(event.target)) menu.open = false;
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const menu = document.querySelector("#compare-commands");
  if (!menu.open) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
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

document.addEventListener("toggle", (event) => {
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

document.addEventListener("click", async (event) => {
  const addFormatCopy = event.target.closest(".copy-add-format");
  if (addFormatCopy) {
    const command = addFormatCopy.dataset.command || "";
    try {
      await navigator.clipboard.writeText(command);
      window.showToast("Add Format command copied.", null, 3000);
    } catch {
      await showMessage(command);
    }
    return;
  }
  const details = event.target.closest(".copy-details");
  if (details) {
    details.closest(".more-links").open = false;
    try {
      await navigator.clipboard.writeText(details.dataset.details);
      window.showToast("Release details copied.", null, 3000);
    } catch {
      await showMessage(details.dataset.details);
    }
    return;
  }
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
  document.querySelectorAll(".more-links[open]").forEach((menu) => {
    const summary = menu.querySelector("summary");
    closeMenus();
    summary?.focus();
  });
});

let torrentDownloadBusy = false;

function filenameFromDownload(header, fallback) {
  const encoded = String(header || "").match(/filename\*=UTF-8''([^;]+)/i);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      // Use the fallback name.
    }
  }
  return fallback;
}

document.querySelector("#compare-download-torrents").addEventListener("click", async () => {
  if (!comparison || torrentDownloadBusy) return;
  const items = selectedForUpload();
  document.querySelector("#compare-commands").open = false;
  if (!items.length) {
    await showMessage("Select at least one missing release, or a possible duplicate marked checked, not a duplicate.");
    return;
  }
  const tracker = comparison.sourceName || "the source tracker";
  const count = items.length;
  const question = count === 1
    ? `Download 1 torrent file from ${tracker}?`
    : `Download ${count} torrent files from ${tracker}? They will be saved together in one ZIP file.`;
  const warned = items.filter((item) => Array.isArray(item.uploadWarning) && item.uploadWarning.length);
  const ruleNotice = warned.length
    ? ` ${warned.length === 1 ? "1 selected release has" : `${warned.length} selected releases have`} a Possible Do Not Upload match warning: ${warned.map((item) => [item.artist, item.title].filter(Boolean).join(" – ")).join("; ")}. Check the destination tracker's rules before uploading.`
    : "";
  const passkeyNotice = " Downloaded torrent files contain your personal passkey, so keep them private.";
  if (!(await askConfirm(`${question}${ruleNotice}${passkeyNotice}`, { confirmLabel: "Download" }))) return;

  torrentDownloadBusy = true;
  const status = document.querySelector("#compare-selection-status");
  status.textContent = count === 1 ? "Downloading torrent file…" : `Downloading ${count} torrent files…`;
  status.className = "key-status";
  try {
    const response = await fetch(`/api/compare/${encodeURIComponent(comparison.id)}/torrents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: items.map(itemKey) }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `The download failed (${response.status}).`);
    }
    const blob = await response.blob();
    const filename = filenameFromDownload(
      response.headers.get("Content-Disposition"),
      count === 1 ? "torrent.torrent" : "torrents.zip",
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const message = count === 1
      ? `Downloaded 1 torrent file from ${tracker}.`
      : `Downloaded ${count} torrent files from ${tracker} in ${filename}.`;
    status.textContent = message;
    status.className = "key-status ok";
    window.showToast(message, null, 4000);
  } catch (error) {
    status.textContent = "";
    await showMessage(error.message || "The torrent files could not be downloaded.");
  } finally {
    torrentDownloadBusy = false;
  }
});

document.querySelector("#compare-copy-torrent-id").addEventListener("click", async () => {
  if (!comparison) return;
  const items = selectedForUpload().filter((item) => item.torrentId !== null && item.torrentId !== undefined && item.torrentId !== "");
  document.querySelector("#compare-commands").open = false;
  if (!items.length) {
    window.showToast("Select a missing release, or a possible duplicate marked checked, not a duplicate.", null, 3000);
    return;
  }
  const text = items.map((item) => String(item.torrentId)).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    window.showToast(`${items.length === 1 ? `Torrent ID ${text} copied.` : `${items.length} torrent IDs copied.`}`, null, 4000);
  } catch {
    await showMessage(`Copy the torrent ${items.length === 1 ? "ID" : "IDs"}:\n${text}`);
  }
});

const sourceSelect = document.querySelector("#source");
const targetSelect = document.querySelector("#target");
const trackerOptions = [...document.querySelector("#tracker-options").content.querySelectorAll("option")]
  .map((option) => ({ value: option.value, label: option.textContent }));

function fillTrackerSelect(select, excluded, preferred) {
  const choices = trackerOptions.filter((option) => trackerAccess[option.value]?.saved === true && option.value !== excluded);
  select.replaceChildren(...choices.map((choice) => new Option(choice.label, choice.value)));
  if (choices.some((choice) => choice.value === preferred)) select.value = preferred;
}

function updateTrackerChoices() {
  const sourceValue = sourceSelect.value || "orpheus";
  const targetValue = targetSelect.value || "redacted";
  fillTrackerSelect(sourceSelect, "", sourceValue);
  fillTrackerSelect(targetSelect, sourceSelect.value, targetValue === sourceSelect.value ? "" : targetValue);
  const enough = ["redacted", "orpheus"].every((id) => trackerAccess[id]?.saved === true);
  startButton.disabled = !enough || comparison?.status === "running" || comparison?.status === "queued";
  const error = document.querySelector("#compare-error");
  if (!enough) {
    error.textContent = "Compare needs access saved for Redacted and Orpheus on the Settings page.";
    error.hidden = false;
  } else if (error.textContent.startsWith("Compare needs access")) {
    error.hidden = true;
  }
}

sourceSelect.addEventListener("change", updateTrackerChoices);

async function loadTrackers() {
  try {
    trackerAccess = await api("/api/settings");
    const configured = ["redacted", "orpheus"].filter((id) => trackerAccess[id]?.saved === true).length;
    if (configured < 2) {
      location.replace("/");
      return;
    }
    updateTrackerChoices();
  } catch {
  }
}

const savedRunId = new URLSearchParams(location.search).get("run");
const openedFromHistory = Boolean(savedRunId) && new URLSearchParams(location.search).get("from") === "history";

function showSavedComparisonView() {
  if (!savedRunId) return;
  const controls = document.querySelector("#compare-controls");
  controls.classList.add("collapsed");
  document.querySelector("#compare-new").hidden = false;
  document.querySelector("#compare-title").textContent = "Saved comparison";
  if (!openedFromHistory) return;
  document.querySelector("#history-back").hidden = false;
  document.querySelectorAll(".nav a").forEach((link) => {
    const historyLink = link.getAttribute("href") === "/history";
    link.classList.toggle("active", historyLink);
    if (historyLink) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  document.title = "Saved comparison · Gaplist";
  const subtitle = document.querySelector(".brand-subtitle");
  if (subtitle) subtitle.textContent = "History";
}

document.querySelector("#compare-new").addEventListener("click", () => {
  location.assign("/compare");
});

showSavedComparisonView();

function applySavedOptions(saved) {
  if (!savedRunId) return;
  applyComparisonOptions(saved);
}

function applyComparisonOptions(saved) {
  const options = saved?.options;
  if (!options) return;
  const set = (id, value) => {
    const element = document.querySelector(`#${id}`);
    if (element && value !== undefined && value !== null) element.value = String(value);
  };
  if ([...sourceSelect.options].some((option) => option.value === options.source)) sourceSelect.value = options.source;
  updateTrackerChoices();
  if ([...targetSelect.options].some((option) => option.value === options.target)) targetSelect.value = options.target;
  set("count", options.count);
  set("exclude-amount", options.excludeAmount);
  set("exclude-unit", options.excludeUnit);
  set("artist", options.artist || "");
  set("year-range", options.yearRange || "");
  set("media", options.media || "");
  if (Array.isArray(options.recordTypes)) {
    document.querySelectorAll('input[name="recordType"]').forEach((box) => {
      box.checked = options.recordTypes.includes(box.value);
    });
  }
  if (options.artist || options.yearRange || options.media) document.querySelector("#compare-more").open = true;
}

function isActiveComparison(item) {
  return item?.status === "running" || item?.status === "queued";
}

rememberLookupTraces(document.querySelector("#compare-results"), openTraces);

(savedRunId ? api(`/api/compare/${encodeURIComponent(savedRunId)}`).then((saved) => ({ comparison: saved })) : api("/api/compare/latest"))
  .then(async (data) => {
    if (viewVersion !== 0 || !data.comparison) return;
    // Opening Compare from the menu starts with a fresh page, like Discover.
    // A comparison that is still running stays visible so it can be followed.
    if (!savedRunId && !isActiveComparison(data.comparison)) return;
    comparison = data.comparison;
    if (savedRunId) {
      await trackersLoaded;
      if (viewVersion !== 0) return;
      applySavedOptions(comparison);
    }
    render();
    if (comparison.status === "running" || comparison.status === "queued") poll(comparison.id, viewVersion);
  })
  .catch((error) => {
    if (!savedRunId) return;
    const message = document.querySelector("#saved-compare-error");
    message.textContent = /not found/i.test(error.message || "") ? "That comparison was not found." : error.message || "That comparison could not be opened.";
    message.hidden = false;
  });

const trackersLoaded = loadTrackers();