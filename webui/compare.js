const form = document.querySelector("#compare-form");
const startButton = document.querySelector("#compare-start");
const stopButton = document.querySelector("#compare-stop");
const selected = new Set();
let comparison = null;
let pollTimer = null;
let viewVersion = 0;
let trackerAccess = {};

const ACRONYMS = { redacted: "RED", orpheus: "OPS" };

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

function itemHtml(item, { selectable = true } = {}) {
  const key = itemKey(item);
  const meta = [item.year, item.releaseType, item.media, item.encoding].filter(Boolean).join(" · ");
  const uploaded = item.uploadedAt ? `<div class="meta compare-uploaded">Uploaded ${escapeHtml(formatDate(item.uploadedAt))}</div>` : "";
  const sourceName = comparison?.sourceName || "source tracker";
  const targetName = comparison?.targetName || "destination tracker";
  let destination = "";
  if (item.reason) {
    destination = `<div class="match-info">${escapeHtml(item.reason)}${item.targetUrl ? ` · <a href="${escapeHtml(safeUrl(item.targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(targetName)} ↗</a>` : ""}</div>`;
  } else if (item.destination === "missing-flac") {
    const formats = (item.targetFormats || []).join(", ");
    destination = `<div class="match-info"><strong>On ${escapeHtml(targetName)} without FLAC</strong>${formats ? ` · ${escapeHtml(formats)}` : ""}${item.targetUrl ? ` · <a href="${escapeHtml(safeUrl(item.targetUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(targetName)} ↗</a>` : ""}</div>`;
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
        </div>
        ${destination}
      </div>
    </article>`;
}

function visibleResults() {
  const results = [...(comparison?.results || [])];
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

function selectedVisible() {
  return visibleResults().filter((item) => selected.has(itemKey(item)));
}

function renderSelection() {
  const results = visibleResults();
  const all = document.querySelector("#compare-select-all");
  const count = results.filter((item) => selected.has(itemKey(item))).length;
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
  document.querySelector("#compare-redcurry").textContent = count === 1 ? "View RedCurry command" : "View RedCurry commands";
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
  const keys = selectedVisible().map(itemKey);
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
  const active = comparison.status === "running" || comparison.status === "queued";
  const configured = ["redacted", "orpheus"].filter((id) => trackerAccess[id]?.saved === true).length;
  startButton.disabled = active || (Object.keys(trackerAccess).length > 0 && configured < 2);
  stopButton.hidden = !active;
  document.querySelector("#compare-progress").hidden = !active && comparison.status !== "error" && comparison.status !== "cancelled" && comparison.status !== "interrupted";
  document.querySelector("#compare-message").textContent = comparison.error || comparison.message || "";
  document.querySelector("#compare-count").textContent = active ? `${comparison.checked} / ${comparison.total}` : "";
  const percent = comparison.total ? Math.min(100, Math.round((comparison.checked / comparison.total) * 100)) : 0;
  document.querySelector("#compare-bar").style.width = `${comparison.status === "done" ? 100 : percent}%`;

  const results = comparison.results || [];
  const shown = visibleResults();
  const keys = new Set(results.map(itemKey));
  for (const key of [...selected]) if (!keys.has(key)) selected.delete(key);

  const showResults = results.length > 0 || (comparison.unverified || []).length > 0 || ["done", "cancelled", "interrupted"].includes(comparison.status);
  document.querySelector("#compare-results").hidden = !showResults;
  document.querySelector("#compare-results-title").textContent = `FLAC on ${comparison.sourceName}, missing FLAC on ${comparison.targetName}`;
  document.querySelector("#compare-items").innerHTML = shown.map((item) => itemHtml(item)).join("");
  document.querySelector("#compare-selection-bar").hidden = results.length === 0;
  document.querySelector("#compare-tools").hidden = results.length === 0;
  document.querySelector("#compare-filter-empty").hidden = results.length === 0 || shown.length > 0;
  updateCompareExport();
  const empty = document.querySelector("#compare-empty");
  empty.hidden = results.length > 0 || (comparison.unverified || []).length > 0 || active;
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

  const unverified = comparison.unverified || [];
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
  for (const item of visibleResults()) {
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

const commandDialog = document.querySelector("#command-dialog");
const sourceLabel = document.querySelector("#command-source-label");
const targetLabel = document.querySelector("#command-target-label");
const commandList = document.querySelector("#command-list");

function commandItems() {
  return selectedVisible();
}

document.querySelector("#compare-filter").addEventListener("input", () => render());
document.querySelector("#compare-sort").addEventListener("change", () => render());

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function compareCommand(item) {
  if (!item.sourceUrl) return "";
  const source = comparison?.sourceLabel || ACRONYMS[comparison?.source] || "";
  const target = comparison?.targetLabel || ACRONYMS[comparison?.target] || "";
  return `./redcurry.rb "${item.sourceUrl}" ${source} ${target}`;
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
    command: compareCommand(item),
  }));
  const headers = ["Artist", "Release", "Year", "Type", "Uploaded", "Comparison", "Source FLAC", "RedCurry command"];
  const keys = ["artist", "release", "year", "type", "uploaded", "comparison", "sourceFlac", "command"];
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
  document.querySelector("#compare-export-csv").disabled = !(comparison?.results || []).length;
}

document.querySelector("#compare-export-csv").addEventListener("click", () => {
  const items = [...(comparison?.results || [])];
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

function validLabel(value) {
  return /^[A-Za-z0-9_-]{1,30}$/.test(value.trim());
}

function updateCommands() {
  const source = sourceLabel.value.trim();
  const target = targetLabel.value.trim();
  const error = document.querySelector("#command-label-error");
  const valid = validLabel(source) && validLabel(target);
  error.hidden = valid;
  error.textContent = valid ? "" : "Tracker names can use letters, numbers, hyphens, and underscores.";
  if (!valid) document.querySelector("#command-label-options").open = true;
  document.querySelector("#command-copy").disabled = !valid;
  const items = commandItems();
  const single = items.length === 1;
  document.querySelector("#command-dialog-title").textContent = single ? "RedCurry command" : "RedCurry commands";
  document.querySelector(".compare-command-dialog .compare-note").textContent = single
    ? "Run this from the folder that contains redcurry.rb. The tracker names must match the names in curry.yaml."
    : "Run these from the folder that contains redcurry.rb. The tracker names must match the names in curry.yaml.";
  document.querySelector("#command-list-label").textContent = single ? "Command" : `Commands (${items.length})`;
  document.querySelector("#command-copy").textContent = single ? "Copy command" : "Copy commands";
  commandDialog.dataset.single = single ? "true" : "false";
  commandList.value = valid
    ? items.map((item) => `./redcurry.rb "${item.sourceUrl}" ${source} ${target}`).join("\n")
    : "";
}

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
  const items = selectedVisible();
  if (!items.length) return;
  document.querySelector("#compare-commands").open = false;
  const tracker = comparison.sourceName || "the source tracker";
  const count = items.length;
  const question = count === 1
    ? `Download 1 torrent file from ${tracker}?`
    : `Download ${count} torrent files from ${tracker}? They will be saved together in one ZIP file.`;
  if (!(await askConfirm(question, { confirmLabel: "Download" }))) return;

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
  const items = selectedVisible().filter((item) => item.torrentId !== null && item.torrentId !== undefined && item.torrentId !== "");
  document.querySelector("#compare-commands").open = false;
  if (!items.length) {
    window.showToast("The selected releases have no torrent ID.", null, 3000);
    return;
  }
  const text = items.map((item) => String(item.torrentId)).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    window.showToast(items.length === 1 ? `Torrent ID ${text} copied.` : `${items.length} torrent IDs copied.`, null, 3000);
  } catch {
    await showMessage(`Copy the torrent ${items.length === 1 ? "ID" : "IDs"}:\n${text}`);
  }
});

document.querySelector("#compare-redcurry").addEventListener("click", () => {
  if (!comparison || !commandItems().length) return;
  document.querySelector("#compare-commands").open = false;
  sourceLabel.value = comparison.sourceLabel || ACRONYMS[comparison.source] || "";
  targetLabel.value = comparison.targetLabel || ACRONYMS[comparison.target] || "";
  updateCommands();
  commandDialog.showModal();
  document.querySelector("#command-copy").focus();
});

sourceLabel.addEventListener("input", updateCommands);
targetLabel.addEventListener("input", updateCommands);
document.querySelector("#command-close").addEventListener("click", () => commandDialog.close());
document.querySelector("#command-copy").addEventListener("click", async () => {
  commandList.select();
  try {
    await navigator.clipboard.writeText(commandList.value);
    window.showToast(commandDialog.dataset.single === "true" ? "RedCurry command copied." : "RedCurry commands copied.", null, 3000);
  } catch {
    commandList.focus();
    commandList.select();
    window.showToast(commandDialog.dataset.single === "true" ? "Select the command and copy it." : "Select the commands and copy them.", null, 5000);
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
  const options = saved?.options;
  if (!savedRunId || !options) return;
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