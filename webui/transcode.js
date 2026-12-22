const form = document.querySelector("#transcode-form");
const startButton = document.querySelector("#transcode-start");
const resumeButton = document.querySelector("#transcode-resume");
const stopButton = document.querySelector("#transcode-stop");
const browseFields = document.querySelector("#transcode-browse");
const errorText = document.querySelector("#transcode-error");
const sourceHint = document.querySelector("#transcode-source-hint");
const STORAGE_KEY = "gaplist.transcode.controls";
const VIEW_KEY = "gaplist.transcode.view";

let scan = null;
let pollTimer = null;
let viewVersion = 0;
let resultsCleared = false;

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

function selectedSources() {
  return [...form.querySelectorAll('input[name="source"]:checked')].map((input) => input.value);
}

function readStored(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode and blocked storage should not stop the page.
  }
}

function readStoredControls() {
  return readStored(STORAGE_KEY);
}

function writeStoredControls() {
  writeStored(STORAGE_KEY, {
    sources: selectedSources(),
    media: document.querySelector("#transcode-media").value,
    year: document.querySelector("#transcode-year").value,
    maxGroups: document.querySelector("#transcode-max").value,
    maxApiCalls: document.querySelector("#transcode-calls").value,
    background: document.querySelector("#transcode-background").checked,
  });
}

function applyStoredControls() {
  const saved = readStoredControls();
  if (!saved) return;
  const sources = Array.isArray(saved.sources) ? saved.sources : null;
  if (sources) {
    for (const input of form.querySelectorAll('input[name="source"]')) {
      input.checked = sources.includes(input.value);
    }
  }
  if (saved.media != null) document.querySelector("#transcode-media").value = saved.media;
  if (saved.year != null) document.querySelector("#transcode-year").value = saved.year;
  if (saved.maxGroups != null && saved.maxGroups !== "") document.querySelector("#transcode-max").value = saved.maxGroups;
  if (saved.maxApiCalls != null && saved.maxApiCalls !== "") document.querySelector("#transcode-calls").value = saved.maxApiCalls;
  if (saved.background != null) document.querySelector("#transcode-background").checked = Boolean(saved.background);
}

function currentView() {
  return {
    sort: document.querySelector("#transcode-sort")?.value || "recommended",
    have: Boolean(document.querySelector("#transcode-filter-have")?.checked),
    requests: Boolean(document.querySelector("#transcode-filter-requests")?.checked),
    hideVinyl: Boolean(document.querySelector("#transcode-filter-vinyl")?.checked),
    hideWarnings: Boolean(document.querySelector("#transcode-filter-warnings")?.checked),
  };
}

function writeStoredView() {
  writeStored(VIEW_KEY, currentView());
}

function applyStoredView() {
  const saved = readStored(VIEW_KEY);
  const sort = document.querySelector("#transcode-sort");
  if (sort) sort.value = saved?.sort || "recommended";
  const have = document.querySelector("#transcode-filter-have");
  const requests = document.querySelector("#transcode-filter-requests");
  const vinyl = document.querySelector("#transcode-filter-vinyl");
  const warnings = document.querySelector("#transcode-filter-warnings");
  if (have) have.checked = Boolean(saved?.have);
  if (requests) requests.checked = Boolean(saved?.requests);
  if (vinyl) vinyl.checked = Boolean(saved?.hideVinyl);
  if (warnings) warnings.checked = Boolean(saved?.hideWarnings);
}

function canResume(job) {
  return job && ["cancelled", "interrupted", "error"].includes(job.status);
}

function editionText(item) {
  return [item.media, item.editionYear, item.label, item.catalogueNumber, item.editionTitle].filter(Boolean).join(" · ");
}

function seedingText(item) {
  if (item.filesLabel) return item.filesLabel;
  if (item.seeding === true) return "Seeding";
  if (item.seeding === false) return "Not seeding";
  return "";
}

function rateLine(item) {
  const sample = item.sampleRateText || "Sample rate not listed";
  const target = item.targetText || "";
  if (target) return `${sample.replace(/, converts to .+$/, "")} → ${target}`;
  return sample;
}

function requestText(request) {
  const need = request.need ? ` · ${request.need}` : "";
  const weak = request.weak ? " (title only, no artist listed)" : "";
  const bounty = request.bountyText ? ` · ${request.bountyText}` : "";
  return `<div class="possible-evidence">Request <a href="${escapeHtml(safeUrl(request.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(request.title || request.requestId)} ↗</a>${escapeHtml(bounty + need + weak)}</div>`;
}

function commandFor(torrentId) {
  return `transcode ${torrentId}`;
}

function hasRequests(item) {
  return Array.isArray(item?.openRequests) && item.openRequests.length > 0;
}

function maxBounty(item) {
  return Math.max(0, ...(item?.openRequests || []).map((request) => Number(request.bounty) || 0));
}

function uploadedKey(item) {
  return String(item?.uploadedAt || "");
}

function isVinyl(item) {
  return /^vinyl$/i.test(String(item?.media || ""));
}

function hasWarnings(item) {
  return Array.isArray(item?.warnings) && item.warnings.length > 0;
}

function matchesFilters(item, view = currentView()) {
  if (view.have && !item.zeroDownload) return false;
  if (view.requests && !hasRequests(item)) return false;
  if (view.hideVinyl && isVinyl(item)) return false;
  if (view.hideWarnings && hasWarnings(item)) return false;
  return true;
}

function compareRecommended(left, right) {
  const leftHave = left.zeroDownload ? 0 : 1;
  const rightHave = right.zeroDownload ? 0 : 1;
  if (leftHave !== rightHave) return leftHave - rightHave;
  const leftReq = hasRequests(left) ? 0 : 1;
  const rightReq = hasRequests(right) ? 0 : 1;
  if (leftReq !== rightReq) return leftReq - rightReq;
  if (hasRequests(left) || hasRequests(right)) {
    const bounty = maxBounty(right) - maxBounty(left);
    if (bounty) return bounty;
  }
  return uploadedKey(right).localeCompare(uploadedKey(left)) || String(left.torrentId).localeCompare(String(right.torrentId));
}

function sortOpportunities(items, sort = currentView().sort) {
  const copy = [...items];
  if (sort === "bounty") {
    copy.sort((left, right) => maxBounty(right) - maxBounty(left) || compareRecommended(left, right));
  } else if (sort === "newest") {
    copy.sort((left, right) => uploadedKey(right).localeCompare(uploadedKey(left)) || String(right.torrentId).localeCompare(String(left.torrentId)));
  } else if (sort === "artist") {
    copy.sort((left, right) => String(left.artist || "").localeCompare(String(right.artist || "")) || String(left.title || "").localeCompare(String(right.title || "")));
  } else {
    copy.sort(compareRecommended);
  }
  return copy;
}

function allOpportunities() {
  return Array.isArray(scan?.opportunities) ? scan.opportunities : [];
}

function visibleOpportunities() {
  return sortOpportunities(allOpportunities().filter((item) => matchesFilters(item)));
}

function runBadge(item) {
  return item.fromEarlierRun ? "from an earlier run" : "new this run";
}

function opportunityHtml(item) {
  const seeding = seedingText(item);
  const meta = [editionText(item), rateLine(item), seeding].filter(Boolean).join(" · ");
  const warnings = Array.isArray(item.warnings) && item.warnings.length
    ? `<div class="transcode-chips">${item.warnings.map((warning) => `<span class="transcode-chip">${escapeHtml(warning)}</span>`).join("")}</div>`
    : "";
  const requests = Array.isArray(item.openRequests) ? item.openRequests.map(requestText).join("") : "";
  return `<article class="result transcode-card">
    <div class="result-body">
      <div class="result-title"><a href="${escapeHtml(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</a> <span class="transcode-badge">${escapeHtml(runBadge(item))}</span></div>
      <div class="meta">${escapeHtml(meta)}</div>
      ${item.lineage ? `<div class="meta">Lineage ${escapeHtml(item.lineage)}</div>` : ""}
      ${warnings}
      ${requests}
      <div class="action-buttons">
        <button type="button" class="secondary" data-copy-id="${escapeHtml(item.torrentId)}">Copy torrent ID</button>
        <button type="button" class="secondary" data-copy-command="${escapeHtml(item.torrentId)}">Copy command</button>
        <button type="button" class="secondary" data-mark-uploaded="${escapeHtml(item.torrentId)}">Mark as uploaded</button>
        <button type="button" class="secondary" data-skip-id="${escapeHtml(item.torrentId)}">Skip</button>
      </div>
    </div>
  </article>`;
}

function reasonGroup(reason) {
  const text = String(reason || "");
  if (/already has a 16-bit FLAC/i.test(text)) return "already have a 16-bit FLAC";
  if (/Flagged:.*Reported|^Reported/i.test(text)) return "reported";
  if (/path is \d+ characters/i.test(text)) return "path too long";
  if (/Not a 24-bit FLAC/i.test(text)) return "not 24-bit";
  if (/Trumpable/i.test(text)) return "trumpable";
  if (/Lossy master/i.test(text)) return "lossy master";
  if (/Lossy web/i.test(text)) return "lossy web";
  if (/no longer on Redacted/i.test(text)) return "no longer on Redacted";
  if (/Marked as uploaded/i.test(text)) return "marked as uploaded";
  return text.replace(/\.$/, "") || "other";
}

function groupExcluded(excluded) {
  const groups = new Map();
  for (const item of excluded || []) {
    const reasons = Array.isArray(item.reasons) && item.reasons.length ? item.reasons : ["other"];
    const labels = [...new Set(reasons.map(reasonGroup))];
    for (const label of labels) {
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item);
    }
  }
  return [...groups.entries()]
    .map(([label, items]) => ({ label, count: items.length, items }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));
}

function excludedHtml(item) {
  const reasons = (item.reasons || []).map((reason) => `<li>${escapeHtml(reason)}</li>`).join("");
  return `<article class="result">
    <div class="result-body">
      <div class="result-title">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</div>
      <div class="meta">RED torrent ${escapeHtml(item.torrentId)}</div>
      <ul class="warning-group">${reasons}</ul>
    </div>
  </article>`;
}

function excludedGroupsHtml(excluded) {
  return groupExcluded(excluded).map((group) => `<details class="transcode-excluded-group">
    <summary>${escapeHtml(`${group.count} ${group.label}`)}</summary>
    <div class="results list-view">${group.items.map(excludedHtml).join("")}</div>
  </details>`).join("");
}

function skippedHtml(item) {
  const reason = item.skippedReason ? ` · ${item.skippedReason}` : "";
  const when = item.skippedAt ? ` · ${new Date(item.skippedAt).toLocaleDateString()}` : "";
  return `<article class="result">
    <div class="result-body">
      <div class="result-title">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</div>
      <div class="meta">RED torrent ${escapeHtml(item.torrentId)}${escapeHtml(reason + when)}</div>
      <div class="action-buttons">
        <button type="button" class="secondary" data-undo-skip="${escapeHtml(item.torrentId)}">Undo</button>
      </div>
    </div>
  </article>`;
}

function foundUploadText(found) {
  if (!Array.isArray(found) || !found.length) return "No 16-bit FLAC was found in this edition.";
  return `Found: ${found.map((item) => {
    const who = item.username ? ` by ${item.username}` : "";
    const yours = item.yours ? " (you)" : "";
    return `torrent ${item.torrentId}${who}${yours}`;
  }).join(", ")}.`;
}

function statusMessage(job) {
  if (!job) return "";
  if (job.status === "cancelled") return "Stopped by you";
  if (job.status === "interrupted" && /API limit|API call cap/i.test(job.message || "")) return "Paused at the API limit, Resume to continue";
  if (job.status === "done") return job.message?.startsWith("Finished") ? job.message : `Finished. ${job.message || ""}`.trim();
  if ((job.status === "running" || job.status === "queued") && job.currentGroup?.title) {
    const artist = job.currentGroup.artist ? `${job.currentGroup.artist} – ` : "";
    return `Checking: ${artist}${job.currentGroup.title}`;
  }
  return job.error || job.message || "";
}

function etaText(job) {
  if (!job || (job.status !== "running" && job.status !== "queued")) return "";
  const checked = Number(job.checked) || 0;
  const total = Number(job.total) || 0;
  const started = Number(job.startedAt) || 0;
  if (!checked || !total || checked >= total || !started) return "";
  const elapsed = Date.now() - started;
  if (elapsed <= 0) return "";
  const remainMs = (elapsed / checked) * (total - checked);
  const seconds = Math.max(1, Math.round(remainMs / 1000));
  if (seconds < 60) return `about ${seconds}s left`;
  const minutes = Math.round(seconds / 60);
  return `about ${minutes} min left`;
}

function progressDetail(job) {
  if (!job) return "";
  const parts = [];
  if (job.total) parts.push(`${job.checked || 0} / ${job.total}`);
  const eta = etaText(job);
  if (eta) parts.push(eta);
  const calls = job.apiCallsTotal ?? job.apiCalls;
  if (calls != null) parts.push(`${calls} API calls`);
  if (job.browseProgress) parts.push(job.browseProgress);
  if (Number(job.carriedOver) > 0) parts.push(`${job.carriedOver} groups carried over from an earlier run`);
  if (job.message && (job.status === "running" || job.status === "queued") && job.currentGroup?.title) parts.push(job.message);
  return parts.join(" · ");
}

function emptyStateText(job) {
  const checked = Number(job?.checked) || 0;
  const groups = groupExcluded(job?.excluded || []);
  const counts = groups.map((group) => `${group.count} ${group.label}`).join(", ");
  const why = counts ? `${checked} groups checked: ${counts}` : `${checked} groups checked: nothing left that still needs a 16-bit FLAC`;
  const next = Number(job?.skippedCached) > 0
    ? "Reset checked groups"
    : "Try Browse with a year or media filter";
  return `${why}. ${next}.`;
}

function render() {
  const active = scan?.status === "running" || scan?.status === "queued";
  const sources = selectedSources();
  startButton.disabled = active || sources.length === 0;
  resumeButton.hidden = active || !canResume(scan);
  resumeButton.textContent = scan?.status === "interrupted" ? "Resume to continue" : "Resume";
  stopButton.hidden = !active;
  startButton.hidden = active;
  browseFields.hidden = !sources.includes("browse");
  sourceHint.hidden = sources.length > 0;
  for (const input of form.querySelectorAll("input, select")) input.disabled = active;
  const backgroundNote = document.querySelector("#transcode-background-note");
  if (backgroundNote) {
    const showNote = Boolean(scan?.background && active);
    backgroundNote.hidden = !showNote;
    backgroundNote.textContent = showNote ? "Transcode is running in the background. You can leave this page and come back later." : "";
  }

  const progress = document.querySelector("#transcode-progress");
  progress.hidden = resultsCleared || !scan || (!active && !["error", "cancelled", "interrupted", "done"].includes(scan.status));
  if (scan && !resultsCleared) {
    const notes = Array.isArray(scan.notes) ? scan.notes.filter(Boolean) : [];
    document.querySelector("#transcode-message").textContent = [statusMessage(scan), ...notes].filter(Boolean).join(" ");
    document.querySelector("#transcode-count").textContent = scan.total ? `${scan.checked} / ${scan.total}` : "";
    const detail = document.querySelector("#transcode-progress-detail");
    if (detail) detail.textContent = progressDetail(scan);
    const percent = scan.total ? Math.min(100, Math.round((scan.checked / scan.total) * 100)) : (active ? 8 : 0);
    document.querySelector("#transcode-bar").style.width = `${scan.status === "done" ? 100 : percent}%`;
  }

  const results = document.querySelector("#transcode-results");
  const opportunities = visibleOpportunities();
  const excluded = Array.isArray(scan?.excluded) ? scan.excluded : [];
  const skipped = Array.isArray(scan?.skipped) ? scan.skipped : [];
  const showResults = !resultsCleared && Boolean(scan) && (allOpportunities().length > 0 || excluded.length > 0 || skipped.length > 0 || ["done", "cancelled", "interrupted"].includes(scan.status) || (active && (scan.checked > 0 || allOpportunities().length > 0)));
  results.hidden = !showResults;
  if (!showResults) return;
  const details = [];
  if (scan.checked) details.push(`${scan.checked} checked`);
  if (scan.decidedFromBrowse) details.push(`${scan.decidedFromBrowse} decided from browse (already have a 16-bit)`);
  if (scan.skippedCached) details.push(`${scan.skippedCached} checked in earlier runs`);
  details.push(`${opportunities.length} to transcode`);
  if (excluded.length) details.push(`${excluded.length} excluded`);
  if (skipped.length) details.push(`${skipped.length} skipped`);
  document.querySelector("#transcode-summary").textContent = details.join(" · ");
  document.querySelector("#transcode-items").innerHTML = opportunities.map(opportunityHtml).join("");
  const empty = document.querySelector("#transcode-empty");
  const finishedEmpty = !active && allOpportunities().length === 0;
  const filteredEmpty = allOpportunities().length > 0 && opportunities.length === 0;
  empty.hidden = !(finishedEmpty || filteredEmpty);
  empty.textContent = filteredEmpty
    ? "No opportunities match these filters."
    : emptyStateText(scan);
  const excludedBlock = document.querySelector("#transcode-excluded");
  excludedBlock.hidden = excluded.length === 0;
  document.querySelector("#transcode-excluded-summary").textContent = `Excluded (${excluded.length})`;
  document.querySelector("#transcode-excluded-items").innerHTML = excludedGroupsHtml(excluded);
  const skippedBlock = document.querySelector("#transcode-skipped");
  skippedBlock.hidden = skipped.length === 0;
  document.querySelector("#transcode-skipped-summary").textContent = `Skipped (${skipped.length})`;
  document.querySelector("#transcode-skipped-items").innerHTML = skipped.map(skippedHtml).join("");
  document.querySelector("#transcode-copy-all").hidden = opportunities.length === 0;
  document.querySelector("#transcode-copy-commands").hidden = opportunities.length === 0;
}

async function copyText(text, toast) {
  if (!text) {
    window.showToast?.("Nothing to copy.", null, 3000);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    window.showToast?.(toast, null, 4000);
  } catch {
    window.alert(`Copy this:\n${text}`);
  }
}

async function copyIds(ids) {
  const usable = ids.filter((id) => id !== null && id !== undefined && id !== "");
  if (!usable.length) {
    window.showToast?.("Nothing to copy.", null, 3000);
    return;
  }
  const text = usable.join("\n");
  await copyText(text, usable.length === 1 ? `Torrent ID ${text} copied.` : `${usable.length} torrent IDs copied.`);
}

async function copyCommands(ids) {
  const usable = ids.filter((id) => id !== null && id !== undefined && id !== "").map(commandFor);
  if (!usable.length) {
    window.showToast?.("Nothing to copy.", null, 3000);
    return;
  }
  await copyText(usable.join("\n"), usable.length === 1 ? "Command copied." : `${usable.length} commands copied.`);
}

async function poll(id, version = viewVersion) {
  clearTimeout(pollTimer);
  try {
    const next = await api(`/api/transcode/${encodeURIComponent(id)}`);
    if (version !== viewVersion) return;
    scan = next;
    render();
    if (scan.status === "running" || scan.status === "queued") {
      pollTimer = setTimeout(() => poll(id, version), 1500);
    }
  } catch {
    if (version === viewVersion) pollTimer = setTimeout(() => poll(id, version), 3000);
  }
}

function showError(error) {
  errorText.hidden = false;
  errorText.textContent = error.message || "The search could not be started.";
}

async function promptUploadId(sourceTorrentId, found) {
  return window.askText("RED torrent ID of the new 16-bit", {
    confirmLabel: "Mark as uploaded",
    hint: foundUploadText(found),
    validate(value) {
      const id = value.trim();
      if (!/^[1-9]\d*$/.test(id)) return "Enter the RED torrent ID of the new 16-bit.";
      if (id === String(sourceTorrentId)) return "Enter the torrent ID of the new 16-bit, not the 24-bit source.";
      return "";
    },
  });
}

async function markUploaded(sourceTorrentId, uploadedTorrentId) {
  scan = await api("/api/transcode/uploaded", {
    method: "POST",
    body: JSON.stringify({ sourceTorrentId, uploadedTorrentId }),
  });
  resultsCleared = false;
  render();
}

applyStoredControls();
applyStoredView();

form.addEventListener("change", () => {
  writeStoredControls();
  render();
});

for (const id of ["transcode-sort", "transcode-filter-have", "transcode-filter-requests", "transcode-filter-vinyl", "transcode-filter-warnings"]) {
  document.querySelector(`#${id}`)?.addEventListener("change", () => {
    writeStoredView();
    render();
  });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorText.hidden = true;
  writeStoredControls();
  if (!selectedSources().length) {
    render();
    return;
  }
  resultsCleared = false;
  viewVersion += 1;
  const version = viewVersion;
  try {
    const body = {
      sources: selectedSources(),
      media: document.querySelector("#transcode-media").value,
      year: document.querySelector("#transcode-year").value.trim(),
      maxGroups: Number(document.querySelector("#transcode-max").value) || 40,
      maxApiCalls: Number(document.querySelector("#transcode-calls").value) || 2000,
      background: document.querySelector("#transcode-background").checked,
    };
    scan = await api("/api/transcode", { method: "POST", body: JSON.stringify(body) });
    if (version !== viewVersion) return;
    render();
    poll(scan.id, version);
  } catch (error) {
    showError(error);
  }
});

resumeButton.addEventListener("click", async () => {
  if (!scan?.id) return;
  errorText.hidden = true;
  resultsCleared = false;
  viewVersion += 1;
  const version = viewVersion;
  try {
    scan = await api(`/api/transcode/${encodeURIComponent(scan.id)}/resume`, { method: "POST", body: "{}" });
    if (version !== viewVersion) return;
    render();
    poll(scan.id, version);
  } catch (error) {
    showError(error);
  }
});

stopButton.addEventListener("click", async () => {
  if (!scan?.id) return;
  try {
    scan = await api(`/api/transcode/${encodeURIComponent(scan.id)}/cancel`, { method: "POST", body: "{}" });
    render();
  } catch (error) {
    showError(error);
  }
});

document.querySelector("#transcode-clear").addEventListener("click", () => {
  resultsCleared = true;
  viewVersion += 1;
  clearTimeout(pollTimer);
  render();
});

document.querySelector("#transcode-reset").addEventListener("click", async () => {
  let backup = "";
  try {
    const saved = await api("/api/transcode/backup", { method: "POST", body: "{}" });
    backup = saved?.backup || "";
  } catch (error) {
    window.showMessage?.(error.message || "The checked-group backup could not be saved.");
    return;
  }
  const where = backup ? ` A backup is at ${backup}.` : "";
  const confirmed = await window.askConfirm?.(`Forget every group Gaplist has checked? The next run checks them again. Marked uploads and skips are kept.${where}`, {
    confirmLabel: "Reset checked groups",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api("/api/transcode/reset", { method: "POST", body: "{}" });
    window.showToast?.("Checked groups were reset.", null, 4000);
  } catch (error) {
    window.showMessage?.(error.message || "The checked groups could not be reset.");
  }
});

document.querySelector("#transcode-copy-all").addEventListener("click", () => {
  copyIds(visibleOpportunities().map((item) => String(item.torrentId)));
});

document.querySelector("#transcode-copy-commands").addEventListener("click", () => {
  copyCommands(visibleOpportunities().map((item) => String(item.torrentId)));
});

document.querySelector("#transcode-clear-skips").addEventListener("click", async () => {
  try {
    scan = await api("/api/transcode/clear-skips", { method: "POST", body: "{}" });
    render();
  } catch (error) {
    window.showMessage?.(error.message || "The skips could not be cleared.");
  }
});

document.querySelector("#transcode-items").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy-id]");
  if (copy) {
    copyIds([copy.dataset.copyId]);
    return;
  }
  const command = event.target.closest("[data-copy-command]");
  if (command) {
    copyCommands([command.dataset.copyCommand]);
    return;
  }
  const skip = event.target.closest("[data-skip-id]");
  if (skip) {
    const answer = await window.askText?.("Skip this opportunity", {
      confirmLabel: "Skip",
      options: [
        { value: "", label: "No reason" },
        { value: "bad spectrogram", label: "Bad spectrogram" },
        { value: "not interested", label: "Not interested" },
        { value: "other", label: "Other" },
      ],
    });
    if (!answer) return;
    try {
      scan = await api("/api/transcode/skip", {
        method: "POST",
        body: JSON.stringify({ sourceTorrentId: skip.dataset.skipId, reason: answer.value || "" }),
      });
      render();
    } catch (error) {
      window.showMessage?.(error.message || "The opportunity could not be skipped.");
    }
    return;
  }
  const mark = event.target.closest("[data-mark-uploaded]");
  if (!mark || !scan) return;
  const sourceTorrentId = mark.dataset.markUploaded;
  mark.disabled = true;
  try {
    const detected = await api("/api/transcode/detect-upload", {
      method: "POST",
      body: JSON.stringify({ sourceTorrentId }),
    });
    if (detected.marked && detected.uploadedTorrentId) {
      scan = detected.scan || scan;
      resultsCleared = false;
      render();
      window.showToast?.(`Found your 16-bit: torrent ${detected.uploadedTorrentId}`, null, 4000);
      return;
    }
    const answer = await promptUploadId(sourceTorrentId, detected.found);
    if (!answer?.value) {
      mark.disabled = false;
      return;
    }
    await markUploaded(sourceTorrentId, answer.value.trim());
    window.showToast?.(`Marked torrent ${sourceTorrentId} as uploaded.`, null, 4000);
  } catch (error) {
    mark.disabled = false;
    window.showMessage?.(error.message || "The upload could not be recorded.");
  }
});

document.querySelector("#transcode-skipped-items").addEventListener("click", async (event) => {
  const undo = event.target.closest("[data-undo-skip]");
  if (!undo) return;
  try {
    scan = await api("/api/transcode/unskip", {
      method: "POST",
      body: JSON.stringify({ sourceTorrentId: undo.dataset.undoSkip }),
    });
    render();
  } catch (error) {
    window.showMessage?.(error.message || "The skip could not be undone.");
  }
});

api("/api/transcode/latest").then((data) => {
  scan = data.scan;
  render();
  if (scan?.status === "running" || scan?.status === "queued") poll(scan.id);
}).catch(() => undefined);

render();
