const form = document.querySelector("#fillable-form");
const startButton = document.querySelector("#fillable-start");
const resumeButton = document.querySelector("#fillable-resume");
const stopButton = document.querySelector("#fillable-stop");
const errorText = document.querySelector("#fillable-error");
const STORAGE_KEY = "gaplist.fillable.controls";

let scan = null;
let pollTimer = null;
let viewVersion = 0;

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

function readStored() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

function writeStored() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      days: document.querySelector("#fillable-days").value,
      maxApiCalls: document.querySelector("#fillable-calls").value,
      requireAfterRequest: document.querySelector("#fillable-after").checked,
    }));
  } catch {
  }
}

function applyStored() {
  const saved = readStored();
  if (!saved) return;
  if (saved.days != null && saved.days !== "") document.querySelector("#fillable-days").value = saved.days;
  if (saved.maxApiCalls != null && saved.maxApiCalls !== "") document.querySelector("#fillable-calls").value = saved.maxApiCalls;
  if (saved.requireAfterRequest != null) document.querySelector("#fillable-after").checked = Boolean(saved.requireAfterRequest);
}

function canResume(job) {
  return job && ["cancelled", "interrupted", "error"].includes(job.status);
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
  if (job.apiCalls != null) parts.push(`${job.apiCalls} API calls`);
  if (job.currentGroup?.title && (job.status === "running" || job.status === "queued")) {
    const artist = job.currentGroup.artist ? `${job.currentGroup.artist} – ` : "";
    parts.push(`Checking: ${artist}${job.currentGroup.title}`);
  }
  return parts.join(" · ");
}

function showError(error) {
  errorText.hidden = false;
  errorText.textContent = error.message || "The search could not start.";
}

function rowHtml(item, almost = false) {
  const bounty = item.bountyText ? item.bountyText : "";
  const need = item.need || "";
  const missing = almost && item.missing ? `<div class="meta">${escapeHtml(item.missing)}</div>` : "";
  return `<article class="result fillable-card">
    <div class="result-body">
      <div class="result-title">${escapeHtml(item.title || `Request ${item.requestId}`)}</div>
      <div class="meta">${escapeHtml([bounty, need].filter(Boolean).join(" · "))}</div>
      <div class="meta">${escapeHtml(item.edition || "")}</div>
      ${missing}
      <div class="action-buttons">
        <a class="button-link" href="${escapeHtml(safeUrl(item.requestUrl))}" target="_blank" rel="noopener noreferrer">Open request</a>
        <button type="button" class="secondary" data-copy-permalink="${escapeHtml(item.permalink)}">Copy permalink</button>
      </div>
    </div>
  </article>`;
}

function render() {
  const active = scan?.status === "running" || scan?.status === "queued";
  startButton.disabled = active;
  resumeButton.hidden = active || !canResume(scan);
  resumeButton.textContent = scan?.status === "interrupted" ? "Resume to continue" : "Resume";
  stopButton.hidden = !active;

  const progress = document.querySelector("#fillable-progress");
  const results = document.querySelector("#fillable-results");
  if (!scan) {
    progress.hidden = true;
    results.hidden = true;
    return;
  }

  progress.hidden = false;
  document.querySelector("#fillable-message").textContent = scan.error || scan.message || "";
  document.querySelector("#fillable-count").textContent = scan.total ? `${scan.checked || 0} / ${scan.total}` : "";
  document.querySelector("#fillable-progress-detail").textContent = progressDetail(scan);
  const bar = document.querySelector("#fillable-bar");
  const ratio = scan.total ? Math.min(1, (scan.checked || 0) / scan.total) : (active ? 0.08 : 1);
  bar.style.width = `${Math.round(ratio * 100)}%`;

  const fillable = Array.isArray(scan.fillable) ? scan.fillable : [];
  const almost = Array.isArray(scan.almost) ? scan.almost : [];
  const showResults = fillable.length || almost.length || scan.status === "done" || scan.status === "cancelled" || scan.status === "interrupted";
  results.hidden = !showResults;
  document.querySelector("#fillable-summary").textContent = [
    `${fillable.length} fillable`,
    almost.length ? `${almost.length} almost` : "",
    scan.apiCalls != null ? `${scan.apiCalls} API calls` : "",
  ].filter(Boolean).join(" · ");
  document.querySelector("#fillable-items").innerHTML = fillable.map((item) => rowHtml(item)).join("");
  document.querySelector("#fillable-empty").hidden = fillable.length > 0 || active;
  const almostBox = document.querySelector("#fillable-almost");
  almostBox.hidden = almost.length === 0;
  document.querySelector("#fillable-almost-summary").textContent = `Almost (${almost.length})`;
  document.querySelector("#fillable-almost-items").innerHTML = almost.map((item) => rowHtml(item, true)).join("");
}

async function poll(id, version) {
  clearTimeout(pollTimer);
  try {
    const next = await api(`/api/fillable/${encodeURIComponent(id)}`);
    if (version !== viewVersion) return;
    scan = next;
    render();
    if (scan.status === "running" || scan.status === "queued") {
      pollTimer = setTimeout(() => poll(id, version), 700);
    }
  } catch (error) {
    if (version !== viewVersion) return;
    showError(error);
  }
}

applyStored();

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorText.hidden = true;
  writeStored();
  viewVersion += 1;
  const version = viewVersion;
  try {
    scan = await api("/api/fillable", {
      method: "POST",
      body: JSON.stringify({
        days: document.querySelector("#fillable-days").value === "" ? 90 : Number(document.querySelector("#fillable-days").value),
        maxApiCalls: Number(document.querySelector("#fillable-calls").value) || 300,
        requireAfterRequest: document.querySelector("#fillable-after").checked,
      }),
    });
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
  viewVersion += 1;
  const version = viewVersion;
  try {
    scan = await api(`/api/fillable/${encodeURIComponent(scan.id)}/resume`, { method: "POST", body: "{}" });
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
    scan = await api(`/api/fillable/${encodeURIComponent(scan.id)}/cancel`, { method: "POST", body: "{}" });
    render();
  } catch (error) {
    showError(error);
  }
});

document.querySelector("#fillable-results").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy-permalink]");
  if (!copy) return;
  try {
    await navigator.clipboard.writeText(copy.dataset.copyPermalink);
    window.showToast?.("Permalink copied.", null, 2500);
  } catch {
    window.showMessage?.(copy.dataset.copyPermalink);
  }
});

api("/api/fillable/latest").then((data) => {
  scan = data.scan;
  render();
  if (scan?.status === "running" || scan?.status === "queued") poll(scan.id, viewVersion);
}).catch(() => undefined);
