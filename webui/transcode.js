const form = document.querySelector("#transcode-form");
const startButton = document.querySelector("#transcode-start");
const resumeButton = document.querySelector("#transcode-resume");
const stopButton = document.querySelector("#transcode-stop");
const browseFields = [...document.querySelectorAll("[data-browse-field]")];
const errorText = document.querySelector("#transcode-error");
const sourceHint = document.querySelector("#transcode-source-hint");
const STORAGE_KEY = "gaplist.transcode.controls";
const VIEW_KEY = "gaplist.transcode.view";

let scan = null;
let pollTimer = null;
let viewVersion = 0;
let resultsCleared = false;
const selected = new Set();
let lastSelectedId = "";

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

const MEDIA_OPTIONS = ["CD", "WEB", "Vinyl", "SACD", "DVD", "Blu-Ray", "Cassette", "Soundboard", "DAT"];
const MEDIA_LABELS = { "Blu-Ray": "Blu-ray" };

function mediaInputs() {
  return [...form.querySelectorAll('input[name="media"]')];
}

function selectedMedia() {
  return mediaInputs().filter((input) => input.checked).map((input) => input.value);
}

function mediaLabel(value) {
  return MEDIA_LABELS[value] || value;
}

function mediaSummary(values) {
  if (!values.length || values.length === MEDIA_OPTIONS.length) return "Any";
  return values.map(mediaLabel).join(", ");
}

function updateMediaSummary() {
  let values = selectedMedia();
  if (values.length === MEDIA_OPTIONS.length) {
    for (const input of mediaInputs()) input.checked = false;
    values = [];
  }
  const summary = document.querySelector("#transcode-media-summary");
  if (summary) {
    summary.textContent = mediaSummary(values);
    summary.title = summary.textContent;
  }
  const any = document.querySelector("#transcode-media-any");
  if (any) any.checked = values.length === 0;
}

function canonicalMedia(value) {
  const raw = String(value || "").trim();
  const compact = raw.toLowerCase().replace(/[\s_-]+/g, "");
  if (compact === "bluray") return "Blu-Ray";
  return MEDIA_OPTIONS.find((item) => item.toLowerCase() === raw.toLowerCase()) || "";
}

function applyMediaSelection(value) {
  const wanted = new Set(
    (Array.isArray(value) ? value : (value == null || value === "" ? [] : [value]))
      .map(canonicalMedia)
      .filter(Boolean),
  );
  for (const input of mediaInputs()) input.checked = wanted.has(input.value);
  updateMediaSummary();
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
    media: selectedMedia(),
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
  if (saved.media != null) applyMediaSelection(saved.media);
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
  const id = String(item.torrentId);
  const seeding = seedingText(item);
  const meta = [editionText(item), rateLine(item), seeding].filter(Boolean).join(" · ");
  const warnings = Array.isArray(item.warnings) && item.warnings.length
    ? `<div class="transcode-chips">${item.warnings.map((warning) => `<span class="transcode-chip">${escapeHtml(warning)}</span>`).join("")}</div>`
    : "";
  const requests = Array.isArray(item.openRequests) ? item.openRequests.map(requestText).join("") : "";
  return `<article class="card list-item transcode-card${selected.has(id) ? " selected" : ""}">
    <label class="select-release" title="Select opportunity">
      <input type="checkbox" class="release-checkbox" data-select-id="${escapeHtml(id)}" aria-label="Select ${escapeHtml(item.artist)} – ${escapeHtml(item.title)}" ${selected.has(id) ? "checked" : ""} />
    </label>
    <div class="card-body result-body">
      <div class="result-title"><a href="${escapeHtml(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</a> <span class="transcode-badge">${escapeHtml(runBadge(item))}</span></div>
      <div class="meta">${escapeHtml(meta)}</div>
      ${item.lineage ? `<div class="meta">Lineage ${escapeHtml(item.lineage)}</div>` : ""}
      ${warnings || requests ? `<div class="transcode-extra">${warnings}${requests}</div>` : ""}
      <div class="action-buttons">
        <button type="button" class="secondary" data-copy-id="${escapeHtml(id)}">Copy torrent ID</button>
        <button type="button" class="secondary" data-copy-command="${escapeHtml(id)}">Copy command</button>
        <button type="button" class="secondary" data-mark-uploaded="${escapeHtml(id)}">Mark as uploaded</button>
        <button type="button" class="link-button" data-skip-id="${escapeHtml(id)}">Skip</button>
      </div>
    </div>
  </article>`;
}

function selectedVisibleIds() {
  const visible = new Set(visibleOpportunities().map((item) => String(item.torrentId)));
  return [...selected].filter((id) => visible.has(id));
}

function pruneSelection() {
  const live = new Set(allOpportunities().map((item) => String(item.torrentId)));
  for (const id of [...selected]) {
    if (!live.has(id)) selected.delete(id);
  }
}

function renderSelection(opportunities) {
  const bar = document.querySelector("#transcode-selection-bar");
  const selectAll = document.querySelector("#transcode-select-all");
  const count = document.querySelector("#transcode-selection-count");
  const actions = document.querySelector("#transcode-selection-actions");
  if (!bar || !selectAll || !count || !actions) return;
  pruneSelection();
  const visibleIds = opportunities.map((item) => String(item.torrentId));
  const chosen = visibleIds.filter((id) => selected.has(id));
  bar.hidden = opportunities.length === 0;
  selectAll.checked = visibleIds.length > 0 && chosen.length === visibleIds.length;
  selectAll.indeterminate = chosen.length > 0 && chosen.length < visibleIds.length;
  count.hidden = chosen.length === 0;
  count.textContent = chosen.length === 1 ? "1 selected" : `${chosen.length} selected`;
  actions.hidden = chosen.length === 0;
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
  if (Number(job.hiddenByMedia) > 0) parts.push(`${job.hiddenByMedia} results hidden by the media filter`);
  const lastRun = lastRunMediaNote(job);
  if (lastRun) parts.push(lastRun);
  if (job.message && (job.status === "running" || job.status === "queued") && job.currentGroup?.title) parts.push(job.message);
  return parts.join(" · ");
}

function runMediaLabel(media) {
  const values = (Array.isArray(media) ? media : (media ? [media] : [])).map(canonicalMedia).filter(Boolean);
  return mediaSummary(values);
}

function lastRunMediaNote(job) {
  if (!job) return "";
  const shown = runMediaLabel(job.media);
  const selected = mediaSummary(selectedMedia());
  if (!shown || shown === selected) return "";
  return `Showing results from the last run (media: ${shown})`;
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
  for (const field of browseFields) field.hidden = !sources.includes("browse");
  sourceHint.hidden = sources.length > 0;
  for (const input of form.querySelectorAll("input, select")) input.disabled = active;
  const mediaDropdown = document.querySelector("#transcode-media");
  if (mediaDropdown) {
    mediaDropdown.classList?.toggle("disabled", active);
    if (active) mediaDropdown.open = false;
  }
  const mediaAny = document.querySelector("#transcode-media-any");
  if (mediaAny) mediaAny.disabled = active;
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
    const waiting = scan.waitMessage || "";
    const lastRun = lastRunMediaNote(scan);
    document.querySelector("#transcode-message").textContent = [waiting || statusMessage(scan), lastRun, ...notes].filter(Boolean).join(" ");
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
  renderSelection(opportunities);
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

async function confirmAction(text, confirmLabel) {
  return window.askConfirm?.(text, { confirmLabel }) ?? true;
}

async function skipIds(ids) {
  const usable = ids.map(String).filter(Boolean);
  if (!usable.length) return;
  scan = usable.length === 1
    ? await api("/api/transcode/skip", { method: "POST", body: JSON.stringify({ sourceTorrentId: usable[0] }) })
    : await api("/api/transcode/skip", { method: "POST", body: JSON.stringify({ sourceTorrentIds: usable }) });
  for (const id of usable) selected.delete(id);
  resultsCleared = false;
  render();
  window.showToast?.(usable.length === 1 ? "Skipped." : `${usable.length} skipped.`, null, 3000);
}

async function markUploadedIds(ids) {
  const usable = ids.map(String).filter(Boolean);
  if (!usable.length) return;
  const confirmed = await confirmAction(
    usable.length === 1 ? "Mark this opportunity as uploaded?" : `Mark ${usable.length} opportunities as uploaded?`,
    "Mark as uploaded",
  );
  if (!confirmed) return;
  scan = usable.length === 1
    ? await api("/api/transcode/uploaded", { method: "POST", body: JSON.stringify({ sourceTorrentId: usable[0] }) })
    : await api("/api/transcode/uploaded", { method: "POST", body: JSON.stringify({ sourceTorrentIds: usable }) });
  for (const id of usable) selected.delete(id);
  resultsCleared = false;
  render();
  window.showToast?.(usable.length === 1 ? "Marked as uploaded." : `${usable.length} marked as uploaded.`, null, 3000);
}

function toggleSelected(id, checked, shiftKey = false) {
  const visible = visibleOpportunities().map((item) => String(item.torrentId));
  if (shiftKey && lastSelectedId && visible.includes(lastSelectedId) && visible.includes(id)) {
    const start = visible.indexOf(lastSelectedId);
    const end = visible.indexOf(id);
    const [from, to] = start < end ? [start, end] : [end, start];
    for (const itemId of visible.slice(from, to + 1)) {
      if (checked) selected.add(itemId);
      else selected.delete(itemId);
    }
  } else if (checked) selected.add(id);
  else selected.delete(id);
  lastSelectedId = id;
}

applyStoredControls();
applyStoredView();
updateMediaSummary();

form.addEventListener("change", (event) => {
  const any = document.querySelector("#transcode-media-any");
  if (event.target === any) {
    if (any.checked) {
      for (const input of mediaInputs()) input.checked = false;
    } else if (!selectedMedia().length) {
      any.checked = true;
    }
  } else if (event.target?.name === "media" && any) {
    any.checked = selectedMedia().length === 0;
  }
  updateMediaSummary();
  writeStoredControls();
  render();
});

document.addEventListener("click", (event) => {
  const dropdown = document.querySelector("#transcode-media");
  if (dropdown?.open && !dropdown.contains(event.target)) dropdown.open = false;
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const dropdown = document.querySelector("#transcode-media");
  if (!dropdown?.open) return;
  dropdown.open = false;
  dropdown.querySelector("summary")?.focus();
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
  if (scan && (scan.status === "cancelled" || scan.status === "interrupted" || scan.status === "running")) {
    scan = { ...scan, waitMessage: "Waiting for the stopped search to finish" };
    render();
  }
  try {
    const body = {
      sources: selectedSources(),
      media: selectedMedia(),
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
  const chosen = selectedVisibleIds();
  copyIds((chosen.length ? chosen : visibleOpportunities().map((item) => String(item.torrentId))));
});

document.querySelector("#transcode-copy-commands").addEventListener("click", () => {
  const chosen = selectedVisibleIds();
  copyCommands((chosen.length ? chosen : visibleOpportunities().map((item) => String(item.torrentId))));
});

document.querySelector("#transcode-select-all")?.addEventListener("change", (event) => {
  const ids = visibleOpportunities().map((item) => String(item.torrentId));
  if (event.target.checked) ids.forEach((id) => selected.add(id));
  else ids.forEach((id) => selected.delete(id));
  lastSelectedId = "";
  render();
});

document.querySelector("#transcode-bulk-copy")?.addEventListener("click", () => {
  copyIds(selectedVisibleIds());
});

document.querySelector("#transcode-bulk-skip")?.addEventListener("click", async () => {
  const ids = selectedVisibleIds();
  if (!ids.length) return;
  const confirmed = await confirmAction(
    ids.length === 1 ? "Skip this opportunity?" : `Skip ${ids.length} opportunities?`,
    "Skip",
  );
  if (!confirmed) return;
  try {
    await skipIds(ids);
  } catch (error) {
    window.showMessage?.(error.message || "The opportunities could not be skipped.");
  }
});

document.querySelector("#transcode-bulk-uploaded")?.addEventListener("click", async () => {
  try {
    await markUploadedIds(selectedVisibleIds());
  } catch (error) {
    window.showMessage?.(error.message || "The uploads could not be recorded.");
  }
});

document.querySelector("#transcode-clear-skips").addEventListener("click", async () => {
  try {
    scan = await api("/api/transcode/clear-skips", { method: "POST", body: "{}" });
    render();
  } catch (error) {
    window.showMessage?.(error.message || "The skips could not be cleared.");
  }
});

document.querySelector("#transcode-items").addEventListener("change", (event) => {
  const box = event.target.closest("[data-select-id]");
  if (!box) return;
  toggleSelected(String(box.dataset.selectId), box.checked, event.shiftKey);
  render();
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
    try {
      await skipIds([skip.dataset.skipId]);
    } catch (error) {
      window.showMessage?.(error.message || "The opportunity could not be skipped.");
    }
    return;
  }
  const mark = event.target.closest("[data-mark-uploaded]");
  if (!mark || !scan) return;
  mark.disabled = true;
  try {
    await markUploadedIds([mark.dataset.markUploaded]);
  } catch (error) {
    window.showMessage?.(error.message || "The upload could not be recorded.");
  } finally {
    mark.disabled = false;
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
