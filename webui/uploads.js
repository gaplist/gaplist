const form = document.querySelector("#uploads-form");
const startButton = document.querySelector("#uploads-start");
const resumeButton = document.querySelector("#uploads-resume");
const stopButton = document.querySelector("#uploads-stop");

let audit = null;
let pollTimer = null;
let viewVersion = 0;
let trackerAccess = {};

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

function selectedTrackers() {
  return [...form.querySelectorAll('input[name="tracker"]:checked')].map((input) => input.value);
}

function canResume(job) {
  return job && ["cancelled", "interrupted", "error"].includes(job.status);
}

function findingHtml(item) {
  const meta = [item.trackerName, item.year, item.media, item.encoding, item.label, item.editionYear].filter(Boolean).join(" · ");
  const evidence = Array.isArray(item.evidence) && item.evidence.length
    ? `<div class="possible-evidence">${escapeHtml(item.evidence.join(", "))}</div>`
    : "";
  const scores = item.kind === "other-group" && (item.titleScore != null || item.artistScore != null)
    ? `<div class="possible-scores">Title ${escapeHtml(item.titleScore ?? "none")} · artist ${escapeHtml(item.artistScore ?? "none")}</div>`
    : "";
  const other = item.kind === "in-group"
    ? `<div class="upload-duplicate-link">Same group: <a href="${escapeHtml(safeUrl(item.otherUrl))}" target="_blank" rel="noopener noreferrer">torrent ${escapeHtml(item.otherTorrentId)} ↗</a></div>`
    : `<div class="upload-duplicate-link">Other group: <a href="${escapeHtml(safeUrl(item.otherUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.otherArtist || "")} – ${escapeHtml(item.otherTitle || "release")} ↗</a></div>`;
  const kind = item.kind === "in-group" ? "In-group duplicate" : "Possible duplicate in another group";
  return `<article class="result">
    <div class="result-body">
      <div class="result-title"><a href="${escapeHtml(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</a></div>
      <div class="meta">${escapeHtml(meta)}</div>
      <div class="meta">${escapeHtml(kind)} · <a href="${escapeHtml(safeUrl(item.torrentUrl))}" target="_blank" rel="noopener noreferrer">your torrent ↗</a></div>
      ${other}
      ${scores}
      ${evidence}
    </div>
  </article>`;
}

function render() {
  const available = ["redacted", "orpheus"].filter((id) => trackerAccess[id]?.saved === true);
  for (const input of form.querySelectorAll('input[name="tracker"]')) {
    const saved = trackerAccess[input.value]?.saved === true;
    input.disabled = !saved || audit?.status === "running" || audit?.status === "queued";
    input.closest("label").hidden = trackerAccess[input.value] ? !saved : false;
  }
  const active = audit?.status === "running" || audit?.status === "queued";
  startButton.disabled = active || available.length === 0;
  resumeButton.hidden = active || !canResume(audit);
  stopButton.hidden = !active;
  startButton.hidden = active;

  const progress = document.querySelector("#uploads-progress");
  progress.hidden = !audit || (!active && !["error", "cancelled", "interrupted"].includes(audit.status));
  if (audit) {
    document.querySelector("#uploads-message").textContent = audit.error || audit.message || "";
    document.querySelector("#uploads-count").textContent = audit.total ? `${audit.checked} / ${audit.total}` : "";
    const percent = audit.total ? Math.min(100, Math.round((audit.checked / audit.total) * 100)) : (active ? 8 : 0);
    document.querySelector("#uploads-bar").style.width = `${audit.status === "done" ? 100 : percent}%`;
  }

  const results = document.querySelector("#uploads-results");
  const findings = Array.isArray(audit?.findings) ? audit.findings : [];
  const showResults = Boolean(audit) && (findings.length > 0 || ["done", "cancelled", "interrupted"].includes(audit.status));
  results.hidden = !showResults;
  if (!showResults) return;
  const details = [];
  if (audit.checked) details.push(`${audit.checked} checked`);
  if (audit.skippedCached) details.push(`${audit.skippedCached} already checked`);
  details.push(`${findings.length} flagged`);
  document.querySelector("#uploads-summary").textContent = details.join(" · ");
  document.querySelector("#uploads-items").innerHTML = findings.map(findingHtml).join("");
  document.querySelector("#uploads-empty").hidden = findings.length > 0 || active;
}

async function poll(id, version = viewVersion) {
  clearTimeout(pollTimer);
  try {
    const next = await api(`/api/uploads/${encodeURIComponent(id)}`);
    if (version !== viewVersion) return;
    audit = next;
    render();
    if (audit.status === "running" || audit.status === "queued") {
      pollTimer = setTimeout(() => poll(id, version), 1500);
    }
  } catch {
    if (version === viewVersion) pollTimer = setTimeout(() => poll(id, version), 3000);
  }
}

async function loadSettings() {
  try {
    trackerAccess = await api("/api/settings");
  } catch {
    trackerAccess = {};
  }
  render();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = document.querySelector("#uploads-error");
  error.hidden = true;
  const trackers = selectedTrackers();
  if (!trackers.length) {
    error.textContent = "Choose at least one tracker.";
    error.hidden = false;
    return;
  }
  startButton.disabled = true;
  const version = ++viewVersion;
  clearTimeout(pollTimer);
  try {
    audit = await api("/api/uploads", { method: "POST", body: JSON.stringify({ trackers }) });
    if (version !== viewVersion) return;
    render();
    poll(audit.id, version);
  } catch (failure) {
    if (version !== viewVersion) return;
    startButton.disabled = false;
    error.textContent = failure.message;
    error.hidden = false;
  }
});

resumeButton.addEventListener("click", async () => {
  if (!audit) return;
  const error = document.querySelector("#uploads-error");
  error.hidden = true;
  resumeButton.disabled = true;
  const version = ++viewVersion;
  clearTimeout(pollTimer);
  try {
    audit = await api(`/api/uploads/${encodeURIComponent(audit.id)}/resume`, { method: "POST" });
    if (version !== viewVersion) return;
    render();
    poll(audit.id, version);
  } catch (failure) {
    if (version !== viewVersion) return;
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    resumeButton.disabled = false;
  }
});

stopButton.addEventListener("click", async () => {
  if (!audit) return;
  stopButton.disabled = true;
  const version = ++viewVersion;
  clearTimeout(pollTimer);
  try {
    audit = await api(`/api/uploads/${encodeURIComponent(audit.id)}/cancel`, { method: "POST" });
    if (version !== viewVersion) return;
    render();
  } catch (error) {
    if (version === viewVersion) document.querySelector("#uploads-error").textContent = error.message;
  } finally {
    stopButton.disabled = false;
  }
});

loadSettings().then(async () => {
  try {
    const latest = await api("/api/uploads/latest");
    audit = latest.audit;
    render();
    if (audit?.status === "running" || audit?.status === "queued") poll(audit.id);
  } catch {
    render();
  }
});
