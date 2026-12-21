const form = document.querySelector("#discover-form");
const discoverButton = document.querySelector("#discover");
const stopButton = document.querySelector("#stop");
const progressPanel = document.querySelector("#progress-panel");
const resultsPanel = document.querySelector("#results-panel");
const threshold = document.querySelector("#threshold");
let currentJobId = null;
let currentJob = null;
let activeList = "new";
let pollTimer = null;

let hiddenLinkServices = new Set();
let tidalQualityAvailable = false;
const qualitySortOption = document.querySelector("#sort-quality");
qualitySortOption.remove();

const serviceNames = {
  deezer: "Deezer",
  tidal: "TIDAL",
  qobuz: "Qobuz",
  apple: "Apple Music",
  amazon: "Amazon Music",
  spotify: "Spotify",
};

const PAGE_SIZES = [10, 20, 50, 100];
let PAGE_SIZE = 20;
try {
  const savedSize = Number(localStorage.getItem("gaplist-page-size"));
  if (PAGE_SIZES.includes(savedSize)) PAGE_SIZE = savedSize;
} catch {
}
let currentPage = 1;
let viewMode = "list";
try {
  if (localStorage.getItem("gaplist-view") === "grid") viewMode = "grid";
} catch {
}
let lastListKey = "";

const linkLookups = new Set();
const linkFailures = new Set();
const LINK_CONCURRENCY = 3;
const manualLinkLookups = new Set();
let activeLinkLookups = 0;
const pendingLinkLookups = [];
const openMenus = new Set();
const openTraces = new Set();
const rightAlignedMenus = new Set();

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
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    return "#";
  }
  return "#";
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

threshold.addEventListener("change", () => {
  const value = Number(threshold.value);
  if (!Number.isFinite(value) || threshold.value.trim() === "") threshold.value = "88";
  else threshold.value = String(Math.min(100, Math.max(70, Math.round(value))));
});

function showTidalQualityControls(available) {
  tidalQualityAvailable = available;
  document.querySelector("#quality-field").hidden = !available;
  document.querySelector("#result-quality-field").hidden = !available;
  const sort = document.querySelector("#sort");
  if (available && !qualitySortOption.isConnected) sort.append(qualitySortOption);
  if (!available && qualitySortOption.isConnected) qualitySortOption.remove();
  qualitySortOption.hidden = false;
  if (!available) {
    document.querySelectorAll('input[name="quality"], input[name="resultQuality"]').forEach((box) => {
      box.checked = true;
    });
    if (sort.value === "quality") sort.value = "default";
  }
}

async function loadSettings() {
  try {
    const settings = await api("/api/settings");
    hiddenLinkServices = new Set(Array.isArray(settings.hiddenLinkServices) ? settings.hiddenLinkServices : []);
    showTidalQualityControls(Boolean(settings.tidalClientId?.saved && settings.tidalClientSecret?.saved));
    if (currentJob) renderList();
    for (const id of ["redacted", "orpheus", "dic"]) {
      const status = document.querySelector(`#status-${id}`);
      const checkbox = document.querySelector(`input[name="tracker"][value="${id}"]`);
      const choice = checkbox?.closest(".tracker-choice");
      if (settings[id]?.saved) {
        status.textContent = "";
        status.className = "key-status";
        status.removeAttribute("aria-label");
        status.hidden = true;
        if (checkbox) {
          if (checkbox.disabled) checkbox.checked = true;
          checkbox.disabled = false;
        }
        choice?.classList.remove("unavailable");
      } else {
        const missing = id === "dic" ? "No session cookie saved." : "No API key saved.";
        const name = { redacted: "Redacted", orpheus: "Orpheus", dic: "DIC" }[id];
        status.hidden = false;
        status.className = "key-status tracker-info";
        status.innerHTML = `<a href="/settings" aria-label="${escapeHtml(`${name}: ${missing} Open Settings to add one.`)}"><span aria-hidden="true">i</span><span class="tracker-info-tip" aria-hidden="true">${escapeHtml(missing)} <u>Add one in Settings</u></span></a>`;
        if (checkbox) {
          checkbox.checked = false;
          checkbox.disabled = true;
        }
        choice?.classList.add("unavailable");
      }
    }
  } catch (error) {
    for (const id of ["redacted", "orpheus", "dic"]) {
      const status = document.querySelector(`#status-${id}`);
      const checkbox = document.querySelector(`input[name="tracker"][value="${id}"]`);
      const failed = id === "dic" ? "Could not check the saved session cookie." : "Could not check the saved API key.";
      const name = { redacted: "Redacted", orpheus: "Orpheus", dic: "DIC" }[id];
      status.hidden = false;
      status.className = "key-status tracker-info";
      status.innerHTML = `<a href="/settings" aria-label="${escapeHtml(`${name}: ${failed} Open Settings.`)}"><span aria-hidden="true">i</span><span class="tracker-info-tip" aria-hidden="true">${escapeHtml(failed)} <u>Open Settings</u></span></a>`;
      if (checkbox) {
        checkbox.checked = false;
        checkbox.disabled = true;
      }
      checkbox?.closest(".tracker-choice")?.classList.add("unavailable");
    }
  }
}

function setRunning(running) {
  discoverButton.disabled = running;
  discoverButton.textContent = running ? "Discovering…" : "Discover";
  stopButton.hidden = !running;
}

function showBackgroundNote(job) {
  const note = document.querySelector("#background-note");
  const artist = document.querySelector("#artist").value.trim();
  const subject = artist ? ` for ${escapeHtml(artist)}` : "";
  const state = job.status === "queued"
    ? `The background search${subject} is queued.`
    : `The background search${subject} has started.`;
  note.innerHTML = `${state} You can follow it or stop it in <a href="/history">History</a>, or open <a href="/?run=${encodeURIComponent(job.id)}">this search</a>.`;
  note.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorBox = document.querySelector("#error");
  errorBox.hidden = true;
  const startError = document.querySelector("#start-error");
  startError.hidden = true;
  const previousRun = currentJob;
  const resultsWereHidden = resultsPanel.hidden;

  const trackers = [...document.querySelectorAll('input[name="tracker"]:checked')].map((box) => box.value);
  const recordTypes = [...document.querySelectorAll('input[name="recordType"]:checked')].map((box) => box.value);
  setRunning(true);
  progressPanel.hidden = false;
  resultsPanel.hidden = true;
  document.querySelector("#progress-message").textContent = "Starting discovery…";
  document.querySelector("#progress-bar").style.width = "2%";

  try {
    const job = await api("/api/discover", {
      method: "POST",
      body: JSON.stringify({
        artist: document.querySelector("#artist").value.trim(),
        count: document.querySelector("#count").value.trim(),
        threshold: Number(threshold.value),
        trackers,
        recordTypes: recordTypes.length ? recordTypes : ["album"],
        yearRange: document.querySelector("#year-range").value.trim(),
        skipPrevious: document.querySelector("#skip-previous").checked,
        excludeWords: document.querySelector("#exclude-words").value,
        qualities: tidalQualityAvailable
          ? [...document.querySelectorAll('input[name="quality"]:checked')].map((box) => box.value)
          : ["24-bit", "16-bit", "unknown"],
        background: document.querySelector("#run-background").checked,
      }),
    });
    if (document.querySelector("#run-background").checked) {
      setRunning(false);
      if (previousRun) {
        progressPanel.hidden = false;
        resultsPanel.hidden = resultsWereHidden;
        renderJob(previousRun);
        if (previousRun.status === "running" || previousRun.status === "queued") poll();
      } else {
        progressPanel.hidden = true;
        resultsPanel.hidden = resultsWereHidden;
      }
      showBackgroundNote(job);
      return;
    }
    currentJobId = job.id;
    history.replaceState(null, "", `/?run=${currentJobId}`);
    setSearchCollapsed(true);
    poll();
  } catch (error) {
    setRunning(false);
    startError.textContent = error.message;
    startError.hidden = false;
    if (previousRun) {
      progressPanel.hidden = false;
      resultsPanel.hidden = resultsWereHidden;
      renderJob(previousRun);
      if (previousRun.status === "running" || previousRun.status === "queued") poll();
    } else {
      progressPanel.hidden = true;
      resultsPanel.hidden = resultsWereHidden;
    }
  }
});

stopButton.addEventListener("click", async () => {
  if (!currentJobId) return;
  stopButton.disabled = true;
  try {
    await api(`/api/jobs/${currentJobId}/cancel`, { method: "POST" });
  } finally {
    stopButton.disabled = false;
  }
});

async function poll() {
  clearTimeout(pollTimer);
  if (!currentJobId) return;
  const requestedId = currentJobId;
  try {
    const job = await api(`/api/jobs/${requestedId}`);
    if (requestedId !== currentJobId) return;
    renderJob(job);
    if (job.status === "running" || job.status === "queued") {
      pollTimer = setTimeout(poll, 1000);
    } else {
      setRunning(false);
    }
  } catch (error) {
    if (requestedId !== currentJobId) return;
    document.querySelector("#error").textContent = error.message;
    document.querySelector("#error").hidden = false;
    setRunning(false);
  }
}

function renderJob(job) {
  currentJob = job;
  document.querySelector("#progress-message").textContent = String(job.message || "")
    .replace(/\b1 album\b/, "1 release")
    .replace(/\balbums\b/g, "releases");

  let percent = 0;
  if (job.phase === "discover") {
    percent = job.requested ? Math.min(45, (job.collected / job.requested) * 45) : 5;
    document.querySelector("#progress-count").textContent = `${job.collected} / ${job.requested} collected`;
  } else if (job.collected) {
    percent = 45 + (job.checked / job.collected) * 55;
    document.querySelector("#progress-count").textContent = `${job.checked} / ${job.collected} checked`;
  }
  if (job.status !== "running") percent = job.status === "done" ? 100 : percent;
  document.querySelector("#progress-bar").style.width = `${Math.max(2, percent)}%`;

  const note = document.querySelector("#note");
  const messageText = document.querySelector("#progress-message").textContent.trim();
  const noteText = String(job.note || "")
    .replace(/\d+ releases? (?:was|were) left out because [^.]+\./g, "")
    .replace(/\s+/g, " ")
    .trim();
  note.textContent = noteText;
  note.hidden = !noteText || noteText === messageText || messageText.includes(noteText);

  const errorBox = document.querySelector("#error");
  errorBox.textContent = job.error || "";
  errorBox.hidden = !job.error;

  const timing = document.querySelector("#run-timing");
  if (job.startedAt) {
    const started = `Started ${new Date(job.startedAt).toLocaleString()}`;
    const end = job.finishedAt || Date.now();
    const seconds = Math.max(0, Math.round((end - job.startedAt) / 1000));
    const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const active = job.status === "running" || job.status === "queued";
    timing.textContent = job.finishedAt
      ? `${started} · Finished ${new Date(job.finishedAt).toLocaleString()} · ${duration}`
      : active ? `${started} · ${duration} so far` : started;
    timing.hidden = false;
  } else {
    timing.hidden = true;
  }

  document.querySelector("#stat-checked").textContent = job.checked;
  document.querySelector("#stat-new").textContent = job.counts.new;
  document.querySelector("#stat-excluded").textContent = job.counts.excluded;
  const differenceCount = job.counts.differences || 0;
  document.querySelector("#stat-differences").textContent = differenceCount;
  document.querySelector("#stat-differences-box").hidden = differenceCount === 0;
  document.querySelector(".stats").classList.toggle("with-differences", differenceCount > 0);
  document.querySelector("#stat-unverified").textContent = job.counts.unverified;
  const possibleCount = job.counts.possibleDuplicates || 0;
  document.querySelector("#stat-possible").textContent = possibleCount;
  document.querySelector("#stat-possible-box").hidden = possibleCount === 0;
  document.querySelector("#tab-new").textContent = job.counts.new;
  document.querySelector("#tab-excluded").textContent = job.counts.excluded;
  document.querySelector("#tab-unverified").textContent = job.counts.unverified;
  updateOptionalTabs(job);

  const hasRows = job.counts.new + (job.counts.differences || 0) + job.counts.excluded + job.counts.unverified + possibleCount > 0;
  resultsPanel.hidden = !hasRows && job.status === "running";
  if (!resultsPanel.hidden) renderList();
}

const trackerNames = { redacted: "Redacted", orpheus: "Orpheus", dic: "DIC" };

function updateOptionalTabs(job) {
  const optional = [
    ["differences", job.counts.differences || 0, "#tab-differences"],
    ["missing-flac", job.counts.missingFlac || 0, "#tab-missing-flac"],
    ["possible-duplicates", job.counts.possibleDuplicates || 0, "#tab-possible"],
  ];
  for (const [list, count, countId] of optional) {
    const tab = document.querySelector(`.tab[data-list="${list}"]`);
    document.querySelector(countId).textContent = count;
    tab.hidden = count === 0;
    if (count === 0 && activeList === list) {
      activeList = "new";
      document.querySelectorAll(".tab").forEach((item) => {
        item.classList.toggle("active", item.dataset.list === "new");
        item.setAttribute("aria-selected", String(item.dataset.list === "new"));
      });
    }
  }

  const select = document.querySelector("#difference-filter");
  const ids = [...new Set((job.differences || []).flatMap((album) => (album.checks || []).filter((check) => check.status === "missing").map((check) => check.tracker)))];
  const previous = select.value;
  select.innerHTML = '<option value="all">Any checked tracker</option>' + ids
    .map((id) => {
      const check = (job.differences || []).flatMap((album) => album.checks || []).find((item) => item.tracker === id);
      return `<option value="${escapeHtml(id)}">${escapeHtml(check?.trackerName || trackerNames[id] || id)}</option>`;
    })
    .join("");
  select.value = [...select.options].some((option) => option.value === previous) ? previous : "all";
  document.querySelector("#difference-filter-wrap").hidden = activeList !== "differences" || ids.length < 2;
}

function rowsFor(job) {
  if (!job) return [];
  if (activeList === "excluded") return job.excluded;
  if (activeList === "unverified") return job.unverified;
  if (activeList === "differences") return job.differences || [];
  if (activeList === "missing-flac") return job.missingFlac || [];
  if (activeList === "possible-duplicates") return job.possibleDuplicates || [];
  return job.results;
}

const selectedReleases = new Set();
let savedLists = [];

function releaseKey(album) {
  return String(album.key || `${album.artist || ""}\u0000${album.title || ""}`.toLowerCase());
}

function releaseDetailsLine(album) {
  const year = album.year ? ` (${album.year})` : "";
  const barcode = album.upc ? ` · ${album.upc}` : "";
  return `${album.artist || ""} – ${album.title || ""}${year}${barcode}`;
}

document.addEventListener("change", async (event) => {
  const mark = event.target.closest(".not-duplicate-checkbox");
  if (!mark || !currentJobId) return;
  try {
    currentJob = await api(`/api/jobs/${encodeURIComponent(currentJobId)}/not-duplicate`, {
      method: "POST",
      body: JSON.stringify({ key: mark.dataset.releaseKey, tracker: mark.dataset.tracker, notDuplicate: mark.checked }),
    });
    renderJob(currentJob);
  } catch (error) {
    mark.checked = !mark.checked;
    window.showToast(error.message || "The mark could not be saved.", null, 3000);
  }
});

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
  const extra = [...(item.creditWarnings || []), ...(item.traitWarnings || [])]
    .map((text) => `<div class="upload-restriction upload-warning"><strong>Warning:</strong> ${escapeHtml(text)}</div>`)
    .join("");
  const hiddenLabel = item.hidden && blocked
    ? blocked.replace("<strong>Do Not Upload:</strong>", "<strong>Hidden:</strong>")
    : blocked;
  return `${hiddenLabel}${warning}${extra}`;
}

function cardHtml(album) {
  const cover = album.cover
    ? `<img class="cover" src="${escapeHtml(safeUrl(album.cover))}" alt="" loading="lazy" />`
    : `<div class="cover placeholder">♪</div>`;

  const staleDirect = album.directLinks && album.directLinksVersion !== 7 && album.partialLinksVersion === 7;
  const knownLinks = staleDirect
    ? { ...(album.directLinks || {}), ...(album.partialLinks || {}) }
    : { ...(album.partialLinks || {}), ...(album.directLinks || {}) };
  const directLinks = [];
  const searchLinks = [];
  for (const [key, name] of Object.entries(serviceNames)) {
    if (hiddenLinkServices.has(key)) continue;
    const deezerIsSearch = key === "deezer" && album.streamingSource && album.streamingSource !== "Deezer" && !knownLinks.deezer;
    const direct = key === "deezer" && !deezerIsSearch ? album.links?.deezer || knownLinks.deezer : knownLinks[key];
    if (direct) {
      directLinks.push(
        `<a class="confirmed" href="${escapeHtml(safeUrl(direct))}" target="_blank" rel="noopener noreferrer" title="Release page on ${name}">${name} ↗</a>`,
      );
    } else if (album.links?.[key]) {
      searchLinks.push(
        `<a href="${escapeHtml(safeUrl(album.links[key]))}" target="_blank" rel="noopener noreferrer">Search ${name}</a>`,
      );
    }
  }
  if (knownLinks.amazonStore && !hiddenLinkServices.has("amazon")) {
    searchLinks.push(
      `<a href="${escapeHtml(safeUrl(knownLinks.amazonStore))}" target="_blank" rel="noopener noreferrer">Amazon store page</a>`,
    );
  }
  if (knownLinks.discogs && !hiddenLinkServices.has("discogs")) {
    searchLinks.push(
      `<a href="${escapeHtml(safeUrl(knownLinks.discogs))}" target="_blank" rel="noopener noreferrer">Discogs release</a>`,
    );
  }

  const albumId = String(album.id);
  let lookupStatus = "";
  const savedPartial = album.partialLinks && album.partialLinksVersion === 7;
  const hasReleaseLink = directLinks.length > 0 || Boolean(knownLinks.discogs && !hiddenLinkServices.has("discogs"));
  if ((linkFailures.has(albumId) || savedPartial) && !hasReleaseLink && !(album.directLinks && album.directLinksVersion === 7) && !linkLookups.has(albumId)) {
    const retry = `<button type="button" class="link-button find-links" data-album="${escapeHtml(albumId)}">Retry link lookup</button>`;
    if (searchLinks.length) searchLinks.push(retry);
    else lookupStatus = retry;
  }

  if (lookupStatus) searchLinks.push(lookupStatus);
  const markActions = [
    album.mark === "uploaded"
      ? ""
      : `<button type="button" class="link-button mark-action" data-album="${escapeHtml(albumId)}" data-set-mark="uploaded">Mark as uploaded</button>`,
    album.mark === "skipped"
      ? ""
      : `<button type="button" class="link-button mark-action" data-album="${escapeHtml(albumId)}" data-set-mark="skipped">Mark as skipped</button>`,
    album.mark === "uploaded" || album.mark === "skipped"
      ? `<button type="button" class="link-button mark-action" data-album="${escapeHtml(albumId)}" data-set-mark="">Clear mark</button>`
      : "",
  ].filter(Boolean);
  const listActions = [
    openPossibleDuplicate(album)
      ? ""
      : `<button type="button" class="link-button list-action" data-album="${escapeHtml(albumId)}" data-release-key="${escapeHtml(releaseKey(album))}">Add to list</button>`,
    `<button type="button" class="link-button note-action" data-album="${escapeHtml(albumId)}" data-release-key="${escapeHtml(releaseKey(album))}">${album.note ? "Edit note" : "Add note"}</button>`,
    `<button type="button" class="link-button copy-details" data-details="${escapeHtml(releaseDetailsLine(album))}">Copy release details</button>`,
  ].filter(Boolean);
  const menuItems = [
    ...searchLinks,
    `<div class="menu-actions">${markActions.join("")}${listActions.join("")}</div>`,
  ];
  const menuOpen = openMenus.has(albumId) ? " open" : "";
  const alignRight = rightAlignedMenus.has(albumId) ? " align-right" : "";
  const moreLinks = `<details class="more-links${alignRight}" data-album="${escapeHtml(albumId)}"${menuOpen}>
        <summary aria-label="More links and options" title="More links and options">•••</summary>
        <div class="more-links-menu" popover="manual">${menuItems.join("")}</div>
      </details>`;

  const links = `${directLinks.join("")}${moreLinks}`;

  const checks = (album.checks || [])
    .map((check) => {
      if (check.status === "review") {
        const label = `${escapeHtml(decodeEntities(check.match.artist || ""))} – ${escapeHtml(decodeEntities(check.match.title || ""))}`;
        const link = check.match.url
          ? `<a href="${escapeHtml(safeUrl(check.match.url))}" target="_blank" rel="noopener noreferrer">${label}</a>`
          : label;
        const evidence = Array.isArray(check.evidence) && check.evidence.length
          ? ` · ${escapeHtml(check.evidence.join(", "))}`
          : "";
        const marked = check.notDuplicate ? " · checked, not a duplicate" : "";
        const mark = check.notDuplicate
          ? ""
          : ` <label class="check review-check"><input type="checkbox" class="not-duplicate-checkbox" data-release-key="${escapeHtml(releaseKey(album))}" data-tracker="${escapeHtml(check.tracker)}" /> Checked, not a duplicate</label>`;
        const trace = lookupTraceHtml(check.trace, `${releaseKey(album)}:${check.tracker}`, openTraces);
        return `<div class="possible-duplicate">Possible duplicate on ${escapeHtml(check.trackerName)}: ${link} (title ${check.titleScore}%, artist ${check.artistScore}%)${evidence}${marked}${mark}${trace}</div>`;
      }
      if (check.status === "found" && check.match) {
        const label = `${escapeHtml(decodeEntities(check.match.artist || ""))} – ${escapeHtml(decodeEntities(check.match.title || ""))}`;
        const link = check.match.url
          ? `<a href="${escapeHtml(safeUrl(check.match.url))}" target="_blank" rel="noopener noreferrer">${label}</a>`
          : label;
        const formats = Array.isArray(check.match.formats) && check.match.formats.length
          ? ` · ${escapeHtml(check.match.formats.join(", "))}`
          : "";
        const lacksFlac = Array.isArray(check.match.formats) && check.match.formats.length && !check.match.formats.some((format) => String(format).toUpperCase() === "FLAC");
        const flac = lacksFlac ? ` · <span class="missing-flac">Missing FLAC</span>` : "";
        const uncertain = uncertainCheck(check, album) ? ` · <span class="uncertain-match">Uncertain match</span>` : "";
        return `<div class="found">${escapeHtml(check.trackerName)}: matched ${link} (title ${check.titleScore}%, artist ${check.artistScore}%)${formats}${flac}${uncertain}</div>`;
      }
      if (check.status === "error") {
        return `<div class="failed">${escapeHtml(check.trackerName)}: ${escapeHtml(check.error || "check failed")}</div>`;
      }
      if (check.status === "skipped") {
        return `<div>${escapeHtml(check.trackerName)}: not checked because another checked tracker already matched</div>`;
      }
      const uncertain = uncertainCheck(check, album)
        ? ` · <span class="uncertain-match">Possible match (title ${check.titleScore}%, artist ${check.artistScore}%)</span>`
        : "";
      const trace = lookupTraceHtml(check.trace, `${releaseKey(album)}:${check.tracker}`, openTraces);
      return `<div class="missing">${escapeHtml(check.trackerName)}: no match${uncertain}${trace}</div>`;
    })
    .join("");

  const typeLabels = { album: "album", ep: "EP", single: "single", compile: "compilation", compilation: "compilation", soundtrack: "soundtrack", anthology: "anthology" };
  const releaseType = album.releaseType || album.recordType;
  const meta = [album.year, typeLabels[releaseType] || releaseType, album.tracks ? `${album.tracks} tracks` : null].filter(Boolean).join(" · ");
  const quality = album.tidalQuality === "24-bit" || album.tidalQuality === "16-bit"
    ? `<span class="quality-badge ${album.tidalQuality === "24-bit" ? "hires" : "lossless"}" title="TIDAL lists this release as ${album.tidalQuality === "24-bit" ? "HiRes Lossless (24-bit FLAC)" : "Lossless (16-bit FLAC)"}">TIDAL ${album.tidalQuality}</span>`
    : "";

  return `
    <article class="card${album.mark === "uploaded" ? " marked-uploaded" : album.mark === "skipped" ? " marked-skipped" : ""}${selectedReleases.has(releaseKey(album)) ? " selected" : ""}" data-release-key="${escapeHtml(releaseKey(album))}">
      ${openPossibleDuplicate(album) ? "" : `<label class="select-release" title="Select release">
        <input type="checkbox" class="release-checkbox" data-release-key="${escapeHtml(releaseKey(album))}" aria-label="Select ${escapeHtml(album.artist)} – ${escapeHtml(album.title)}" ${selectedReleases.has(releaseKey(album)) ? "checked" : ""} />
      </label>`}
      ${cover}
      <div class="card-body">
        <h3>${escapeHtml(album.title)}</h3>
        <div class="artist-name">${escapeHtml(album.artist)}</div>
        <div class="meta">
          ${quality}<span>${escapeHtml(meta)}</span>
          ${album.mark === "uploaded" ? '<span class="mark-badge uploaded">Uploaded</span>' : album.mark === "skipped" ? '<span class="mark-badge skipped">Skipped</span>' : ""}
        </div>
        <div class="links">${links}</div>
        ${checks || album.uploadRestriction?.length || album.uploadWarning?.length ? `<div class="match-info">${checks}${uploadRulesHtml(album)}</div>` : ""}
        ${album.recheckedAt ? `<div class="recheck-note">Checked again ${escapeHtml(new Date(album.recheckedAt).toLocaleString())}</div>` : ""}
        ${album.note ? `<p class="release-note">${escapeHtml(album.note)}</p>` : ""}
      </div>
    </article>`;
}

function uncertainCheck(check, album) {
  if (!check || (check.status !== "found" && check.status !== "missing")) return false;
  if (check.titleScore == null || check.artistScore == null) return false;
  const titleScore = Number(check.titleScore);
  const artistScore = Number(check.artistScore);
  if (!Number.isFinite(titleScore) || !Number.isFinite(artistScore) || artistScore < 82) return false;
  const threshold = Number(currentJob?.threshold ?? currentJob?.options?.threshold) || 88;
  const plainTitle = String(album?.title || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const cutoff = plainTitle.length > 0 && plainTitle.length <= 4 ? Math.max(threshold, 96) : threshold;
  if (check.status === "found") return titleScore >= cutoff && titleScore <= cutoff + 2;
  return titleScore >= cutoff - 4 && titleScore < cutoff;
}

function textFilteredRows() {
  const filter = document.querySelector("#filter").value.trim().toLowerCase();
  let rows = rowsFor(currentJob);
  if (filter) {
    rows = rows.filter((album) => `${album.artist} ${album.title}`.toLowerCase().includes(filter));
  }
  const missingFrom = document.querySelector("#difference-filter")?.value || "all";
  if (activeList === "differences" && missingFrom !== "all") {
    rows = rows.filter((album) => (album.checks || []).some((check) => check.tracker === missingFrom && check.status === "missing"));
  }
  return rows;
}

function selectedResultQualities() {
  return [...document.querySelectorAll('input[name="resultQuality"]:checked')].map((box) => box.value);
}

function resultQualityIsFiltered() {
  return tidalQualityAvailable && selectedResultQualities().length < 3;
}

function albumQuality(album) {
  return album.tidalQuality === "24-bit" || album.tidalQuality === "16-bit" ? album.tidalQuality : "unknown";
}

function filteredRows() {
  let rows = textFilteredRows();
  if (resultQualityIsFiltered()) {
    const selected = new Set(selectedResultQualities());
    rows = rows.filter((album) => selected.has(albumQuality(album)));
  }
  const markFilter = document.querySelector("#mark-filter")?.value || "all";
  if (markFilter === "unmarked") rows = rows.filter((album) => album.mark !== "uploaded" && album.mark !== "skipped");
  else if (markFilter === "uploaded" || markFilter === "skipped") rows = rows.filter((album) => album.mark === markFilter);
  return sortRows(rows);
}

function compareText(a, b) {
  return String(a || "").localeCompare(String(b || ""), undefined, { sensitivity: "base", numeric: true });
}

function sortRows(rows) {
  const sort = document.querySelector("#sort")?.value || "default";
  if (sort === "default") return rows;
  const sorted = [...rows];
  const year = (album) => {
    const value = Number(album.year);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const qualityRank = (album) => ({ "24-bit": 0, "16-bit": 1, unknown: 2 })[albumQuality(album)];
  sorted.sort((a, b) => {
    if (sort === "artist") return compareText(a.artist, b.artist) || compareText(a.title, b.title);
    if (sort === "title") return compareText(a.title, b.title) || compareText(a.artist, b.artist);
    if (sort === "year-desc" || sort === "year-asc") {
      const ay = year(a);
      const by = year(b);
      if (ay === null && by === null) return compareText(a.artist, b.artist);
      if (ay === null) return 1;
      if (by === null) return -1;
      return (sort === "year-desc" ? by - ay : ay - by) || compareText(a.artist, b.artist);
    }
    if (sort === "quality") return qualityRank(a) - qualityRank(b) || compareText(a.artist, b.artist);
    return 0;
  });
  return sorted;
}

function qualitySummary(values, allLabel) {
  if (values.length === 3) return allLabel;
  if (!values.length) return "None selected";
  const labels = { "24-bit": "24-bit", "16-bit": "16-bit", unknown: "Unknown" };
  return values.map((value) => labels[value] || value).join(", ");
}

function updateQualitySummaries() {
  const search = [...document.querySelectorAll('input[name="quality"]:checked')].map((box) => box.value);
  document.querySelector("#quality-summary").textContent = qualitySummary(search, "24-bit, 16-bit, and unknown");
  document.querySelector("#result-quality-summary").textContent = qualitySummary(selectedResultQualities(), "All");
}

function pageRows() {
  const rows = filteredRows();
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (currentPage > pages) currentPage = pages;
  const start = (currentPage - 1) * PAGE_SIZE;
  return rows.slice(start, start + PAGE_SIZE);
}

function renderPagination(total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const start = total ? (currentPage - 1) * PAGE_SIZE + 1 : 0;
  const end = Math.min(total, currentPage * PAGE_SIZE);
  const numbers = [];
  for (let page = 1; page <= pages; page++) {
    if (page === 1 || page === pages || Math.abs(page - currentPage) <= 1) numbers.push(page);
    else if (numbers[numbers.length - 1] !== "gap") numbers.push("gap");
  }
  const numberButtons = numbers
    .map((page) =>
      page === "gap"
        ? `<span class="page-gap" aria-hidden="true">…</span>`
        : `<button type="button" class="secondary page-button${page === currentPage ? " current" : ""}" data-page="${page}" aria-label="Page ${page}" ${page === currentPage ? 'aria-current="page"' : ""}>${page}</button>`,
    )
    .join("");
  const status = `<span class="page-status">Showing ${start}–${end} of ${total}</span>`;
  const controls =
    pages > 1
      ? `<span class="pagination-controls">
           <button type="button" class="secondary page-button" data-page="${currentPage - 1}" aria-label="Previous page" ${currentPage <= 1 ? "disabled" : ""}>Previous</button>
           <span class="page-numbers">${numberButtons}</span>
           <button type="button" class="secondary page-button" data-page="${currentPage + 1}" aria-label="Next page" ${currentPage >= pages ? "disabled" : ""}>Next</button>
         </span>`
      : "";
  for (const id of ["pagination-bottom"]) {
    const element = document.querySelector(`#${id}`);
    element.innerHTML = status + controls;
    element.classList.toggle("single-page", pages <= 1);
    element.hidden = total === 0;
  }
}

function renderList() {
  const rows = filteredRows();
  const listKey = `${currentJobId}|${activeList}|${document.querySelector("#filter").value.trim().toLowerCase()}|${selectedResultQualities().join(",")}|${document.querySelector("#sort").value}|${document.querySelector("#mark-filter").value}|${document.querySelector("#difference-filter").value}`;
  if (listKey !== lastListKey) {
    currentPage = 1;
    lastListKey = listKey;
  }
  const visible = pageRows();
  const results = document.querySelector("#results");
  results.classList.toggle("list-view", viewMode === "list");
  results.classList.toggle("grid-view", viewMode === "grid");
  document.querySelectorAll(".view-button").forEach((button) => {
    const active = button.dataset.view === viewMode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  results.innerHTML = orderedLinkDisplay(visible).map(cardHtml).join("");
  results.querySelectorAll(".more-links[open]").forEach((menu) => {
    const popup = menu.querySelector(".more-links-menu");
    if (popup && typeof popup.showPopover === "function" && !popup.matches(":popover-open")) popup.showPopover();
    const anchor = menu.querySelector("summary").getBoundingClientRect();
    if (popup) {
      const width = popup.offsetWidth;
      const height = popup.offsetHeight;
      let left = menu.classList.contains("align-right") ? anchor.right - width : anchor.left;
      left = Math.max(8, Math.min(left, document.documentElement.clientWidth - width - 8));
      const below = anchor.bottom + 4;
      const openUp = below + height > window.innerHeight - 8 && anchor.top - height - 4 >= 8;
      popup.style.left = `${left}px`;
      popup.style.top = `${openUp ? anchor.top - height - 4 : below}px`;
      popup.style.right = "auto";
      popup.style.bottom = "auto";
    }
  });
  renderPagination(rows.length);
  updateSelectionBar();
  if (!currentJob || currentJob.status !== "running") queueVisibleLinkLookups();
  updateLinksLoading(visible);

  // An empty tab has nothing to filter, lay out, or export, matching Lists and Compare.
  const tabHasReleases = (rowsFor(currentJob) || []).length > 0;
  document.querySelector(".results-tools").hidden = !tabHasReleases;
  document.querySelector(".results-view").hidden = !tabHasReleases;
  document.querySelector(".results-disclaimer").hidden = !tabHasReleases;
  document.querySelector("#selection-bar").hidden = !tabHasReleases;

  const empty = document.querySelector("#empty");
  if (!rows.length) {
    empty.hidden = false;
    const qualityPending = resultQualityIsFiltered()
      && textFilteredRows().some((album) => linkLookups.has(String(album.id)));
    empty.textContent = qualityPending
      ? "Checking TIDAL quality for the releases in this list…"
      : !selectedResultQualities().length
        ? "Select at least one TIDAL quality to show releases."
      : document.querySelector("#filter").value.trim() || resultQualityIsFiltered() || document.querySelector("#mark-filter").value !== "all"
        ? "No releases in this list match the filter."
      : currentJob?.status === "running"
        ? "Releases will appear here as they are checked."
        : "No releases in this list.";
  } else {
    empty.hidden = true;
  }

  if (currentJobId) {
    document.querySelector("#export-csv").href = `/api/jobs/${currentJobId}/export?format=csv&list=${activeList}`;
  }
}

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    activeList = tab.dataset.list;
    document.querySelectorAll(".tab").forEach((item) => item.classList.toggle("active", item === tab));
    document.querySelectorAll(".tab").forEach((item) => item.setAttribute("aria-selected", String(item === tab)));
    if (currentJob) updateOptionalTabs(currentJob);
    renderList();
  });
});

document.querySelector("#difference-filter").addEventListener("change", () => {
  currentPage = 1;
  renderList();
});

document.querySelector("#filter").addEventListener("input", renderList);

const sortSelect = document.querySelector("#sort");
try {
  const savedSort = localStorage.getItem("gaplist-sort");
  if (savedSort && [...sortSelect.options].some((option) => option.value === savedSort)) sortSelect.value = savedSort;
} catch {
}
sortSelect.addEventListener("change", () => {
  try {
    localStorage.setItem("gaplist-sort", sortSelect.value);
  } catch {
  }
  renderList();
});

document.querySelector("#mark-filter").addEventListener("change", renderList);

document.querySelector("#results").addEventListener("click", async (event) => {
  const button = event.target.closest(".mark-action");
  if (!button || !currentJobId) return;
  const albumId = button.dataset.album;
  const mark = button.dataset.setMark || null;
  button.disabled = true;
  try {
    const result = await api(`/api/jobs/${currentJobId}/marks/${encodeURIComponent(albumId)}`, {
      method: "POST",
      body: JSON.stringify({ mark }),
    });
    for (const album of albumsInJob()) {
      if (String(album.id) === String(albumId)) {
        album.mark = result.mark;
        selectedReleases.delete(releaseKey(album));
      }
    }
    openMenus.delete(albumId);
    renderList();
  } catch (error) {
    button.disabled = false;
    await showMessage(error.message || "The mark could not be saved.");
  }
});

document.querySelectorAll('input[name="resultQuality"]').forEach((box) => {
  box.addEventListener("change", () => {
    updateQualitySummaries();
    renderList();
  });
});
document.querySelectorAll('input[name="quality"]').forEach((box) => {
  box.addEventListener("change", updateQualitySummaries);
});

document.addEventListener("click", (event) => {
  document.querySelectorAll(".check-dropdown[open]").forEach((dropdown) => {
    if (!dropdown.contains(event.target)) dropdown.open = false;
  });
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".check-dropdown[open], #export-menu[open], .selection-menu[open]").forEach((dropdown) => {
    dropdown.open = false;
    dropdown.querySelector("summary")?.focus();
  });
  document.querySelectorAll(".more-links[open]").forEach((menu) => {
    menu.open = false;
    const popup = menu.querySelector(".more-links-menu");
    if (popup && typeof popup.hidePopover === "function" && popup.matches(":popover-open")) popup.hidePopover();
    openMenus.delete(menu.dataset.album);
    menu.querySelector("summary")?.focus();
  });
});

const pageSizeSelect = document.querySelector("#page-size");
pageSizeSelect.value = String(PAGE_SIZE);
pageSizeSelect.addEventListener("change", () => {
  const firstVisible = (currentPage - 1) * PAGE_SIZE;
  const nextSize = Number(pageSizeSelect.value);
  PAGE_SIZE = PAGE_SIZES.includes(nextSize) ? nextSize : 20;
  currentPage = Math.floor(firstVisible / PAGE_SIZE) + 1;
  try {
    localStorage.setItem("gaplist-page-size", String(PAGE_SIZE));
  } catch {
  }
  renderList();
});

document.addEventListener("click", (event) => {
  const pageButton = event.target.closest(".page-button");
  if (pageButton && !pageButton.disabled) {
    currentPage = Number(pageButton.dataset.page) || 1;
    renderList();
    document.querySelector("#results-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const viewButton = event.target.closest(".view-button");
  if (viewButton) {
    viewMode = viewButton.dataset.view;
    try {
      localStorage.setItem("gaplist-view", viewMode);
    } catch {
    }
    renderList();
  }
});

function albumsInJob() {
  if (!currentJob) return [];
  const albums = [
    ...(currentJob.results || []),
    ...(currentJob.differences || []),
    ...(currentJob.excluded || []),
    ...(currentJob.unverified || []),
    ...(currentJob.possibleDuplicates || []),
    ...(currentJob.missingFlac || []),
  ];
  const seen = new Set();
  return albums.filter((album) => {
    const key = releaseKey(album);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function runNextLinkLookup() {
  while (activeLinkLookups < LINK_CONCURRENCY && pendingLinkLookups.length) {
    const task = pendingLinkLookups.shift();
    activeLinkLookups += 1;
    task().finally(() => {
      activeLinkLookups -= 1;
      runNextLinkLookup();
    });
  }
}

function lookupLinks(albumId, runId) {
  pendingLinkLookups.push(async () => {
    if (runId !== currentJobId) {
      linkLookups.delete(albumId);
      return;
    }
    const qualityFiltered = resultQualityIsFiltered();
    if (!qualityFiltered && !pageRows().some((album) => String(album.id) === albumId) && !manualLinkLookups.has(albumId)) {
      linkLookups.delete(albumId);
      return;
    }
    const retry = manualLinkLookups.has(albumId) ? "?retry=1" : "";
    manualLinkLookups.delete(albumId);
    try {
      const { directLinks, incomplete, tidalQuality, linkServices, upc } = await api(`/api/jobs/${runId}/links/${albumId}${retry}`, { method: "POST" });
      for (const album of albumsInJob()) {
        if (String(album.id) !== albumId) continue;
        if (upc && !album.upc) album.upc = upc;
        if (tidalQuality) album.tidalQuality = tidalQuality;
        if (Array.isArray(linkServices)) album.linkServices = linkServices;
        if (incomplete) {
          album.partialLinks = directLinks;
          album.partialLinksVersion = 7;
        }
        else {
          album.directLinks = directLinks;
          album.directLinksVersion = 7;
          delete album.partialLinks;
        }
      }
      if (incomplete) linkFailures.add(albumId);
      else linkFailures.delete(albumId);
    } catch {
      linkFailures.add(albumId);
    } finally {
      linkLookups.delete(albumId);
      if (runId === currentJobId) renderList();
    }
  });
  runNextLinkLookup();
}

const linkBaselines = new Map();
let linkBaselineRun = null;
const LINK_DISPLAY_FIELDS = ["directLinks", "directLinksVersion", "partialLinks", "partialLinksVersion", "tidalQuality", "tidalUrl"];

function linkDisplayKey(album) {
  return `${album.streamingSource || "Deezer"}:${album.id}`;
}

function copyLinkDisplay(album) {
  const copy = {};
  for (const field of LINK_DISPLAY_FIELDS) {
    if (album[field] !== undefined) copy[field] = structuredClone(album[field]);
  }
  return copy;
}

function linkLookupSettled(album) {
  return linksAreCurrent(album) || linkFailures.has(String(album.id));
}

// Show newly loaded store links and TIDAL badges from the top of the visible list downward.
// A lower row keeps its earlier link details until every row above it has finished loading.
function orderedLinkDisplay(visible) {
  if (linkBaselineRun !== currentJobId) {
    linkBaselines.clear();
    linkBaselineRun = currentJobId;
  }
  for (const album of albumsInJob()) {
    const key = linkDisplayKey(album);
    if (!linkBaselines.has(key)) linkBaselines.set(key, copyLinkDisplay(album));
  }

  let waitingAbove = false;
  return visible.map((album) => {
    const key = linkDisplayKey(album);
    const baseline = linkBaselines.get(key) || {};
    let shown = album;
    if (waitingAbove) {
      shown = { ...album };
      for (const field of LINK_DISPLAY_FIELDS) {
        if (baseline[field] === undefined) delete shown[field];
        else shown[field] = baseline[field];
      }
    }
    if (!linkLookupSettled(album)) waitingAbove = true;
    return shown;
  });
}

// Saved links stay as they are when Apple Music or Discogs is turned on later.
// Check selected again on a saved run looks up those links.
function linksAreCurrent(album) {
  return Boolean(
    (album.directLinks && album.directLinksVersion === 7) ||
    (album.partialLinks && album.partialLinksVersion === 7),
  );
}

function updateLinksLoading(visible) {
  const indicator = document.querySelector("#links-loading");
  if (!indicator) return;
  if (!currentJob) {
    indicator.hidden = true;
    return;
  }
  const running = currentJob.status === "running" || currentJob.status === "queued";
  const waiting = visible.some((album) => {
    if (linksAreCurrent(album) || linkFailures.has(String(album.id))) return false;
    return running || linkLookups.has(String(album.id));
  });
  indicator.hidden = !waiting;
}

function queueVisibleLinkLookups() {
  if (!currentJobId || !currentJob) return;
  const candidates = resultQualityIsFiltered() ? textFilteredRows() : pageRows();
  for (const album of candidates) {
    const albumId = String(album.id);
    if ((album.directLinks && album.directLinksVersion === 7) || linkLookups.has(albumId) || linkFailures.has(albumId)) continue;
    if (album.partialLinks && album.partialLinksVersion === 7) {
      linkFailures.add(albumId);
      continue;
    }
    linkLookups.add(albumId);
    lookupLinks(albumId, currentJobId);
  }
}

document.querySelector("#results").addEventListener("click", (event) => {
  const button = event.target.closest(".find-links");
  if (!button || !currentJobId) return;
  const albumId = button.dataset.album;
  linkFailures.delete(albumId);
  linkLookups.add(albumId);
  manualLinkLookups.add(albumId);
  lookupLinks(albumId, currentJobId);
  renderList();
});

document.querySelector("#results").addEventListener(
  "toggle",
  (event) => {
    const menu = event.target.closest?.(".more-links");
    if (!menu) return;
    const popup = menu.querySelector(".more-links-menu");
    if (menu.open) {
      document.querySelectorAll(".more-links[open]").forEach((other) => {
        if (other === menu) return;
        other.open = false;
        openMenus.delete(other.dataset.album);
        const otherPopup = other.querySelector(".more-links-menu");
        if (otherPopup && typeof otherPopup.hidePopover === "function" && otherPopup.matches(":popover-open")) otherPopup.hidePopover();
      });
      openMenus.add(menu.dataset.album);
      if (popup && typeof popup.showPopover === "function" && !popup.matches(":popover-open")) popup.showPopover();
      menu.classList.remove("align-right");
      rightAlignedMenus.delete(menu.dataset.album);
      const anchor = menu.querySelector("summary").getBoundingClientRect();
      if (anchor.left + 180 > document.documentElement.clientWidth - 8) {
        menu.classList.add("align-right");
        rightAlignedMenus.add(menu.dataset.album);
      }
      if (popup) {
        const width = popup.offsetWidth;
        const height = popup.offsetHeight;
        let left = menu.classList.contains("align-right") ? anchor.right - width : anchor.left;
        left = Math.max(8, Math.min(left, document.documentElement.clientWidth - width - 8));
        const below = anchor.bottom + 4;
        const openUp = below + height > window.innerHeight - 8 && anchor.top - height - 4 >= 8;
        menu.classList.toggle("open-up", openUp);
        popup.style.left = `${left}px`;
        popup.style.top = `${openUp ? anchor.top - height - 4 : below}px`;
        popup.style.right = "auto";
        popup.style.bottom = "auto";
      }
    } else {
      openMenus.delete(menu.dataset.album);
      if (popup && typeof popup.hidePopover === "function" && popup.matches(":popover-open")) popup.hidePopover();
    }
  },
  true,
);

document.addEventListener("click", (event) => {
  if (!event.target.closest("#export-menu") && !event.target.closest(".export-options a")) {
    const exportMenu = document.querySelector("#export-menu");
    if (exportMenu?.open && !event.target.closest("#export-menu")) exportMenu.open = false;
  }
  if (event.target.closest(".more-links")) return;
  document.querySelectorAll(".more-links[open]").forEach((menu) => {
    menu.open = false;
    const popup = menu.querySelector(".more-links-menu");
    if (popup && typeof popup.hidePopover === "function" && popup.matches(":popover-open")) popup.hidePopover();
  });
});

window.addEventListener(
  "scroll",
  () => {
    document.querySelectorAll(".more-links[open]").forEach((menu) => {
      menu.open = false;
      const popup = menu.querySelector(".more-links-menu");
      if (popup && typeof popup.hidePopover === "function" && popup.matches(":popover-open")) popup.hidePopover();
      openMenus.delete(menu.dataset.album);
    });
  },
  true,
);

function showHistoryContext(fromHistory) {
  const params = new URLSearchParams(location.search);
  const openedFromHistory = fromHistory && params.get("from") === "history";
  const back = document.querySelector("#history-back");
  const title = document.querySelector("#controls-title");
  if (back) back.hidden = !openedFromHistory;
  if (title) title.textContent = openedFromHistory ? "Saved discovery run" : "Discover";
  if (!openedFromHistory) return;
  document.querySelectorAll(".nav a").forEach((link) => {
    const historyLink = link.getAttribute("href") === "/history";
    link.classList.toggle("active", historyLink);
    if (historyLink) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  document.title = "Saved discovery run · Gaplist";
  const subtitle = document.querySelector(".brand-subtitle");
  if (subtitle) subtitle.textContent = "History";
}

async function openRunFromAddress() {
  const runId = new URLSearchParams(location.search).get("run");
  if (!runId || !/^[a-f0-9-]{36}$/.test(runId)) return;
  showHistoryContext(true);
  try {
    const job = await api(`/api/jobs/${runId}`);
    currentJobId = runId;
    setSearchCollapsed(true);
    progressPanel.hidden = false;
    renderJob(job);
    if (job.status === "running" || job.status === "queued") {
      setRunning(true);
      poll();
    }
  } catch (error) {
    setSearchCollapsed(true);
    progressPanel.hidden = false;
    progressPanel.classList.add("saved-run-missing");
    document.querySelector("#progress-message").textContent = "Could not open that run.";
    const errorBox = document.querySelector("#error");
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  }
}

function setSearchCollapsed(collapsed) {
  const controls = document.querySelector("#controls");
  const toggle = document.querySelector("#toggle-search");
  controls.classList.toggle("collapsed", collapsed);
  toggle.hidden = false;
  toggle.textContent = collapsed ? "New search" : "Hide search options";
}

function clearPreviousResults() {
  clearTimeout(pollTimer);
  currentJobId = null;
  currentJob = null;
  currentPage = 1;
  lastListKey = "";
  activeList = "new";
  openMenus.clear();
  linkLookups.clear();
  linkFailures.clear();
  pendingLinkLookups.length = 0;
  selectedReleases.clear();
  document.querySelector("#selection-status").textContent = "";
  progressPanel.hidden = true;
  progressPanel.classList.remove("saved-run-missing");
  resultsPanel.hidden = true;
  document.querySelector("#results").innerHTML = "";
  document.querySelector("#background-note").hidden = true;
  document.querySelector("#start-error").hidden = true;
  document.querySelector("#error").hidden = true;
  document.querySelector("#filter").value = "";
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.list === "new");
    tab.setAttribute("aria-selected", String(tab.dataset.list === "new"));
  });
  setRunning(false);
  if (location.search) history.replaceState(null, "", "/");
  showHistoryContext(false);
  document.title = "Gaplist";
  const subtitle = document.querySelector(".brand-subtitle");
  if (subtitle) subtitle.textContent = "Find streamable releases that are missing from music trackers";
  document.querySelectorAll(".nav a").forEach((link) => {
    const discoverLink = link.getAttribute("href") === "/";
    link.classList.toggle("active", discoverLink);
    if (discoverLink) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

document.querySelector("#toggle-search").addEventListener("click", () => {
  const collapsed = document.querySelector("#controls").classList.contains("collapsed");
  if (collapsed) clearPreviousResults();
  setSearchCollapsed(!collapsed);
  if (collapsed) document.querySelector("#artist").focus();
});

function openPossibleDuplicate(album) {
  return (album?.checks || []).some((check) => check.status === "review" && !check.notDuplicate);
}

function selectedAlbums() {
  return albumsInJob().filter((album) => selectedReleases.has(releaseKey(album)) && !openPossibleDuplicate(album));
}

function updateSelectionBar() {
  const rows = filteredRows();
  const shownKeys = new Set(rows.map(releaseKey));
  for (const key of selectedReleases) {
    if (!shownKeys.has(key)) selectedReleases.delete(key);
  }
  const selectedShown = rows.filter((album) => selectedReleases.has(releaseKey(album))).length;
  const selectAll = document.querySelector("#select-all-filtered");
  selectAll.checked = rows.length > 0 && selectedShown === rows.length;
  selectAll.indeterminate = selectedShown > 0 && selectedShown < rows.length;
  selectAll.disabled = rows.length === 0;
  const count = selectedReleases.size;
  document.querySelector("#selection-count").textContent = `${count} selected`;
  document.querySelector("#selection-count").hidden = count === 0;
  document.querySelector("#selection-actions").hidden = count === 0;
  document.querySelector("#bulk-add-list").hidden = count === 0;
  const exportSelected = document.querySelector("#export-selected");
  exportSelected.disabled = count === 0;
  exportSelected.textContent = count > 0 ? `Export selected (${count})` : "Export selected";
  const recheck = document.querySelector("#recheck-run");
  recheck.hidden = count === 0 || !currentJobId || !currentJob || currentJob.status === "running" || currentJob.status === "queued";
}

document.querySelector("#export-selected").addEventListener("click", async () => {
  const keys = selectedAlbums().map(releaseKey);
  if (!currentJobId || !keys.length) return;
  document.querySelector("#export-menu").open = false;
  await downloadSelectedExport(`/api/jobs/${encodeURIComponent(currentJobId)}/export`, { list: activeList, keys }, "selected.csv");
});

async function downloadSelectedExport(url, body, fallbackName) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "The selected releases could not be exported.");
    }
    const disposition = response.headers.get("Content-Disposition") || "";
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    let filename = fallbackName;
    if (encoded) {
      try {
        filename = decodeURIComponent(encoded[1]);
      } catch {
        filename = fallbackName;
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
}

document.querySelector("#results").addEventListener("change", (event) => {
  const box = event.target.closest(".release-checkbox");
  if (!box) return;
  if (box.checked) selectedReleases.add(box.dataset.releaseKey);
  else selectedReleases.delete(box.dataset.releaseKey);
  box.closest(".card")?.classList.toggle("selected", box.checked);
  updateSelectionBar();
});

document.querySelector("#select-all-filtered").addEventListener("change", (event) => {
  if (!event.target.checked) selectedReleases.clear();
  for (const album of filteredRows()) {
    if (event.target.checked) selectedReleases.add(releaseKey(album));
  }
  renderList();
});

document.querySelector("#bulk-mark-menu").addEventListener("click", (event) => {
  if (event.target.closest(".selection-menu-options button")) {
    document.querySelector("#bulk-mark-menu").open = false;
  }
});

document.addEventListener("click", (event) => {
  document.querySelectorAll(".selection-menu[open]").forEach((menu) => {
    if (!menu.contains(event.target)) menu.open = false;
  });
});

function setSelectionStatus(message, kind = "") {
  const status = document.querySelector("#selection-status");
  status.textContent = message;
  status.className = `key-status ${kind}`.trim();
}

async function loadSavedLists() {
  const data = await api("/api/lists");
  savedLists = data.lists || [];
  return savedLists;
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
  const lists = await loadSavedLists();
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

async function addAlbumsToList(albums) {
  if (!albums.length) return;
  try {
    const listId = await chooseList();
    if (!listId) return;
    let result = await api(`/api/lists/${listId}/items`, {
      method: "POST",
      body: JSON.stringify({ albums, runId: currentJobId }),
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
        const again = await api(`/api/lists/${listId}/items`, {
          method: "POST",
          body: JSON.stringify({ albums: duplicates, runId: currentJobId, allowDuplicates: true }),
        });
        added += again.added;
      } else {
        declined = duplicates.length;
        declinedKeys = new Set(duplicates.map(releaseKey));
      }
    }
    const addedText = added === 0 && declined
      ? `${declined} ${declined === 1 ? "release was" : "releases were"} already on ${result.name} and ${declined === 1 ? "was" : "were"} not added again.`
      : `${added} ${added === 1 ? "release" : "releases"} added to ${result.name}.`;
    const skipped = declined && added > 0 ? ` ${declined} ${declined === 1 ? "release was" : "releases were"} already on that list and ${declined === 1 ? "was" : "were"} not added again.` : "";
    setSelectionStatus(`${addedText}${skipped}`, "ok");
    window.showToast(`${addedText}${skipped}`, `/lists?list=${encodeURIComponent(listId)}`, 15000);
    for (const album of albums) {
      if (!declinedKeys.has(releaseKey(album))) selectedReleases.delete(releaseKey(album));
    }
    renderList();
    document.querySelectorAll(".more-links[open]").forEach((menu) => { menu.open = false; });
  } catch (error) {
    await showMessage(error.message || "The releases could not be added to the list.");
  }
}

document.querySelector("#bulk-add-list").addEventListener("click", () => addAlbumsToList(selectedAlbums()));

async function markSelected(mark) {
  const albums = selectedAlbums();
  if (!albums.length) return;
  try {
    await api("/api/marks", { method: "POST", body: JSON.stringify({ albums, mark }) });
    const keys = new Set(albums.map(releaseKey));
    for (const album of albumsInJob()) {
      if (keys.has(releaseKey(album))) album.mark = mark;
    }
    setSelectionStatus(mark ? `${albums.length} ${albums.length === 1 ? "release" : "releases"} marked as ${mark}.` : `Mark cleared for ${albums.length} ${albums.length === 1 ? "release" : "releases"}.`, "ok");
    for (const key of keys) selectedReleases.delete(key);
    renderList();
  } catch (error) {
    await showMessage(error.message || "The marks could not be saved.");
  }
}

document.querySelector("#bulk-uploaded").addEventListener("click", () => markSelected("uploaded"));
document.querySelector("#bulk-skipped").addEventListener("click", () => markSelected("skipped"));
document.querySelector("#bulk-clear-mark").addEventListener("click", () => markSelected(null));

async function editNote(album) {
  const answer = await askText(`Note for ${album.artist} – ${album.title}`, noteDialogOptions(album.note || ""));
  if (!answer) return;
  try {
    const result = await api("/api/notes", {
      method: "POST",
      body: JSON.stringify({ album: { key: album.key, artist: album.artist, title: album.title }, note: answer.value }),
    });
    for (const item of albumsInJob()) {
      if (releaseKey(item) === releaseKey(album)) item.note = result.note;
    }
    renderList();
  } catch (error) {
    await showMessage(error.message || "The note could not be saved.");
  }
}

document.querySelector("#results").addEventListener("click", (event) => {
  const add = event.target.closest(".list-action");
  const note = event.target.closest(".note-action");
  if (!add && !note) return;
  const key = (add || note).dataset.releaseKey;
  const album = albumsInJob().find((item) => releaseKey(item) === key);
  if (!album) return;
  if (add) addAlbumsToList([album]);
  else editNote(album);
});

let recheckTimer = null;

async function followRecheck(id, onDone) {
  clearTimeout(recheckTimer);
  try {
    const status = await api(`/api/rechecks/${id}`);
    if (status.status === "queued" || status.status === "running") {
      setSelectionStatus(status.message || "Checking…");
      recheckTimer = setTimeout(() => followRecheck(id, onDone), 1500);
      return;
    }
    setSelectionStatus(status.message, status.status === "error" ? "bad" : "ok");
    await onDone(status);
  } catch (error) {
    if (!/not found/i.test(error.message || "")) {
      setSelectionStatus("The recheck status could not be loaded. Trying again…", "bad");
      recheckTimer = setTimeout(() => followRecheck(id, onDone), 3000);
      return;
    }
    setSelectionStatus(error.message, "bad");
    document.querySelector("#recheck-run").disabled = false;
  }
}

document.querySelector("#recheck-run").addEventListener("click", async () => {
  if (!currentJobId) return;
  const albums = selectedAlbums();
  if (!albums.length) return;
  const button = document.querySelector("#recheck-run");
  const listName = { new: "new", differences: "differences", excluded: "excluded", "missing-flac": "missing-flac", unverified: "unverified", "possible-duplicates": "possible-duplicates" }[activeList] || "new";
  const count = albums.length;
  if (!(await askConfirm(`Check ${count} selected ${count === 1 ? "release" : "releases"} against the trackers again? Releases are moved to the list that matches their new tracker results.`, { confirmLabel: "Check again" }))) return;
  button.disabled = true;
  try {
    const started = await api(`/api/history/${currentJobId}/recheck`, {
      method: "POST",
      body: JSON.stringify({ list: listName, keys: albums.map(releaseKey) }),
    });
    for (const album of albums) selectedReleases.delete(releaseKey(album));
    renderList();
    await followRecheck(started.id, async () => {
      const job = await api(`/api/jobs/${currentJobId}`);
      renderJob(job);
      button.disabled = false;
    });
  } catch (error) {
    button.disabled = false;
    setSelectionStatus(error.message, "bad");
  }
});

rememberLookupTraces(document.querySelector("#results"), openTraces);
loadSettings();
openRunFromAddress();
