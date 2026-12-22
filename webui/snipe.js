const form = document.querySelector("#snipe-form");
const startButton = document.querySelector("#snipe-start");
const resumeButton = document.querySelector("#snipe-resume");
const topButton = document.querySelector("#snipe-top");
const stopButton = document.querySelector("#snipe-stop");
const errorText = document.querySelector("#snipe-error");
const STORAGE_KEY = "gaplist.snipe.controls";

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

function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    const name = body.toLowerCase();
    if (name === "amp") return "&";
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "quot") return "\"";
    if (name === "apos" || name === "#39") return "'";
    if (name.startsWith("#x")) {
      const code = parseInt(name.slice(2), 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    if (name.startsWith("#")) {
      const code = Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return entity;
  });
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
      order: document.querySelector("#snipe-order").value,
      minBountyGib: document.querySelector("#snipe-bounty").value,
      media: document.querySelector("#snipe-media").value,
      format: document.querySelector("#snipe-format").value,
      graceHours: document.querySelector("#snipe-grace").value,
      requestsToCheck: document.querySelector("#snipe-requests").value,
      maxApiCalls: document.querySelector("#snipe-calls").value,
      requireAfterRequest: document.querySelector("#snipe-after").checked,
      recheck: document.querySelector("#snipe-recheck").checked,
    }));
  } catch {
  }
}

function applyStored() {
  const saved = readStored();
  if (!saved) return;
  if (saved.order) document.querySelector("#snipe-order").value = saved.order;
  if (saved.minBountyGib != null && saved.minBountyGib !== "") document.querySelector("#snipe-bounty").value = saved.minBountyGib;
  if (saved.media != null) document.querySelector("#snipe-media").value = saved.media;
  if (saved.format != null) document.querySelector("#snipe-format").value = saved.format;
  if (saved.graceHours != null && saved.graceHours !== "") document.querySelector("#snipe-grace").value = saved.graceHours;
  if (saved.requestsToCheck != null && saved.requestsToCheck !== "") document.querySelector("#snipe-requests").value = saved.requestsToCheck;
  if (saved.maxApiCalls != null && saved.maxApiCalls !== "") document.querySelector("#snipe-calls").value = saved.maxApiCalls;
  if (saved.requireAfterRequest != null) document.querySelector("#snipe-after").checked = Boolean(saved.requireAfterRequest);
  if (saved.recheck != null) document.querySelector("#snipe-recheck").checked = Boolean(saved.recheck);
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
  if (job.currentRequest?.title && (job.status === "running" || job.status === "queued")) {
    parts.push(`Checking: ${job.currentRequest.title}`);
  }
  return parts.join(" · ");
}

function showError(error) {
  errorText.hidden = false;
  errorText.textContent = error.message || "The search could not start.";
}

function rowHtml(item, wait = false) {
  const bounty = item.bountyText ? item.bountyText : "";
  const need = item.need || "";
  const waitLine = wait && item.waitText ? `<div class="meta">${escapeHtml(item.waitText)}</div>` : "";
  return `<article class="result fillable-card">
    <div class="result-body">
      <div class="result-title">${escapeHtml(decodeEntities(item.title || `Request ${item.requestId}`))}</div>
      <div class="meta">${escapeHtml(decodeEntities([bounty, need].filter(Boolean).join(" · ")))}</div>
      <div class="meta">${escapeHtml(decodeEntities(item.edition || ""))}</div>
      <div class="meta">${escapeHtml(decodeEntities([item.uploader, item.ageText].filter(Boolean).join(" · ")))}</div>
      ${waitLine}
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
  topButton.disabled = active;
  stopButton.hidden = !active;

  const progress = document.querySelector("#snipe-progress");
  const results = document.querySelector("#snipe-results");
  if (!scan) {
    progress.hidden = true;
    results.hidden = true;
    return;
  }

  progress.hidden = false;
  document.querySelector("#snipe-message").textContent = scan.error || scan.message || "";
  document.querySelector("#snipe-count").textContent = scan.requestsToCheck ? `${scan.checked || 0} / ${scan.requestsToCheck}` : "";
  document.querySelector("#snipe-progress-detail").textContent = scan.currentRequest?.title && active
    ? `Checking: ${scan.currentRequest.title}`
    : progressDetail(scan);
  const bar = document.querySelector("#snipe-bar");
  const ratio = scan.total ? Math.min(1, (scan.checked || 0) / scan.total) : (active ? 0.08 : 1);
  bar.style.width = `${Math.round(ratio * 100)}%`;

  const snipeable = Array.isArray(scan.snipeable) ? scan.snipeable : [];
  const wait = Array.isArray(scan.wait) ? scan.wait : [];
  const showResults = snipeable.length || wait.length || active || scan.status === "done" || scan.status === "cancelled" || scan.status === "interrupted";
  results.hidden = !showResults;
  document.querySelector("#snipe-summary").textContent = [
    `${snipeable.length} snipeable`,
    wait.length ? `${wait.length} waiting` : "",
    scan.apiCalls != null ? `${scan.apiCalls} API calls` : "",
  ].filter(Boolean).join(" · ");
  document.querySelector("#snipe-items").innerHTML = snipeable.map((item) => rowHtml(item)).join("");
  document.querySelector("#snipe-empty").hidden = snipeable.length > 0 || active;
  const waitBox = document.querySelector("#snipe-wait");
  waitBox.hidden = wait.length === 0;
  document.querySelector("#snipe-wait-summary").textContent = `Wait (${wait.length})`;
  document.querySelector("#snipe-wait-items").innerHTML = wait.map((item) => rowHtml(item, true)).join("");
}

async function poll(id, version) {
  clearTimeout(pollTimer);
  try {
    const next = await api(`/api/snipe/${encodeURIComponent(id)}`);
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
  const bountyGib = document.querySelector("#snipe-bounty").value;
  try {
    scan = await api("/api/snipe", {
      method: "POST",
      body: JSON.stringify({
        order: document.querySelector("#snipe-order").value,
        minBounty: bountyGib === "" ? 0 : Number(bountyGib) * 1024 ** 3,
        media: document.querySelector("#snipe-media").value,
        format: document.querySelector("#snipe-format").value,
        graceHours: document.querySelector("#snipe-grace").value === "" ? 24 : Number(document.querySelector("#snipe-grace").value),
        requestsToCheck: Number(document.querySelector("#snipe-requests").value) || 100,
        maxApiCalls: Number(document.querySelector("#snipe-calls").value) || 400,
        requireAfterRequest: document.querySelector("#snipe-after").checked,
        recheck: document.querySelector("#snipe-recheck").checked,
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
    scan = await api(`/api/snipe/${encodeURIComponent(scan.id)}/resume`, { method: "POST", body: "{}" });
    if (version !== viewVersion) return;
    render();
    poll(scan.id, version);
  } catch (error) {
    showError(error);
  }
});

topButton.addEventListener("click", async () => {
  errorText.hidden = true;
  try {
    await api("/api/snipe/reset", { method: "POST", body: "{}" });
    window.showToast?.("Next search starts from the top.", null, 2500);
  } catch (error) {
    showError(error);
  }
});

stopButton.addEventListener("click", async () => {
  if (!scan?.id) return;
  try {
    scan = await api(`/api/snipe/${encodeURIComponent(scan.id)}/cancel`, { method: "POST", body: "{}" });
    render();
  } catch (error) {
    showError(error);
  }
});

document.querySelector("#snipe-results").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy-permalink]");
  if (!copy) return;
  try {
    await navigator.clipboard.writeText(copy.dataset.copyPermalink);
    window.showToast?.("Permalink copied.", null, 2500);
  } catch {
    window.showMessage?.(copy.dataset.copyPermalink);
  }
});

api("/api/snipe/latest").then((data) => {
  scan = data.scan;
  render();
  if (scan?.status === "running" || scan?.status === "queued") poll(scan.id, viewVersion);
}).catch(() => undefined);
