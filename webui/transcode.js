const form = document.querySelector("#transcode-form");
const startButton = document.querySelector("#transcode-start");
const resumeButton = document.querySelector("#transcode-resume");
const stopButton = document.querySelector("#transcode-stop");
const browseFields = document.querySelector("#transcode-browse");
const errorText = document.querySelector("#transcode-error");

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

function selectedSources() {
  return [...form.querySelectorAll('input[name="source"]:checked')].map((input) => input.value);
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

function requestText(request) {
  const need = request.need ? ` · ${request.need}` : "";
  const weak = request.weak ? " (title only, no artist listed)" : "";
  const bounty = request.bountyText ? ` · ${request.bountyText}` : "";
  return `<div class="possible-evidence">Request <a href="${escapeHtml(safeUrl(request.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(request.title || request.requestId)} ↗</a>${escapeHtml(bounty + need + weak)}</div>`;
}

function checklist(item) {
  const rate = item.targetText || "the expected sample rate";
  const steps = [
    "Convert it with caesura.",
    `Confirm the output is 16-bit at ${rate === "the expected sample rate" ? rate : rate.replace(/^16-bit at /, "")} (sox --i or metaflac).`,
    "Run a spectral check and caesura's verify step.",
    "Confirm the tags carried over and the paths are under 180 characters.",
    "Upload it to the same RED group and edition with Add Format, and note the conversion in the release description.",
    "Add the new torrent to the client, pointed at the converted files.",
  ];
  return `<ol class="transcode-steps">${steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>`;
}

function opportunityHtml(item) {
  const seeding = seedingText(item);
  const meta = [editionText(item), item.sampleRateText || "Sample rate not listed", item.targetText, seeding].filter(Boolean).join(" · ");
  const names = [
    item.folder ? `Folder ${item.folder}` : "",
    item.longestPath ? `Longest path ${item.longestPath} (${item.longestLength} characters)` : "",
  ].filter(Boolean).join(" · ");
  const warnings = Array.isArray(item.warnings) && item.warnings.length
    ? `<ul class="warning-group">${item.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>`
    : "";
  const requests = Array.isArray(item.openRequests) ? item.openRequests.map(requestText).join("") : "";
  return `<article class="result">
    <div class="result-body">
      <div class="result-title"><a href="${escapeHtml(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.artist)} – ${escapeHtml(item.title)}</a></div>
      <div class="meta">${escapeHtml(meta)}</div>
      ${names ? `<div class="meta">${escapeHtml(names)}</div>` : ""}
      <div class="meta">RED torrent ${escapeHtml(item.torrentId)}</div>
      ${warnings}
      ${requests}
      ${checklist(item)}
      <div class="action-buttons">
        <button type="button" class="secondary" data-copy-id="${escapeHtml(item.torrentId)}">Copy torrent ID</button>
        <button type="button" class="secondary" data-mark-uploaded="${escapeHtml(item.torrentId)}">Mark as uploaded</button>
      </div>
    </div>
  </article>`;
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

function render() {
  const active = scan?.status === "running" || scan?.status === "queued";
  const sources = selectedSources();
  startButton.disabled = active || sources.length === 0;
  resumeButton.hidden = active || !canResume(scan);
  stopButton.hidden = !active;
  startButton.hidden = active;
  browseFields.hidden = !sources.includes("browse");
  for (const input of form.querySelectorAll("input, select")) input.disabled = active;

  const progress = document.querySelector("#transcode-progress");
  progress.hidden = !scan || (!active && !["error", "cancelled", "interrupted", "done"].includes(scan.status));
  if (scan) {
    const notes = Array.isArray(scan.notes) ? scan.notes.filter(Boolean) : [];
    document.querySelector("#transcode-message").textContent = [scan.error || scan.message || "", ...notes].filter(Boolean).join(" ");
    document.querySelector("#transcode-count").textContent = scan.total ? `${scan.checked} / ${scan.total}` : "";
    const percent = scan.total ? Math.min(100, Math.round((scan.checked / scan.total) * 100)) : (active ? 8 : 0);
    document.querySelector("#transcode-bar").style.width = `${scan.status === "done" ? 100 : percent}%`;
  }

  const results = document.querySelector("#transcode-results");
  const opportunities = Array.isArray(scan?.opportunities) ? scan.opportunities : [];
  const excluded = Array.isArray(scan?.excluded) ? scan.excluded : [];
  const showResults = Boolean(scan) && (opportunities.length > 0 || excluded.length > 0 || ["done", "cancelled", "interrupted"].includes(scan.status));
  results.hidden = !showResults;
  if (!showResults) return;
  const details = [];
  if (scan.checked) details.push(`${scan.checked} checked`);
  if (scan.skippedCached) details.push(`${scan.skippedCached} already checked`);
  details.push(`${opportunities.length} to transcode`);
  if (excluded.length) details.push(`${excluded.length} excluded`);
  document.querySelector("#transcode-summary").textContent = details.join(" · ");
  document.querySelector("#transcode-items").innerHTML = opportunities.map(opportunityHtml).join("");
  document.querySelector("#transcode-empty").hidden = opportunities.length > 0 || active;
  const excludedBlock = document.querySelector("#transcode-excluded");
  excludedBlock.hidden = excluded.length === 0;
  document.querySelector("#transcode-excluded-summary").textContent = `Excluded (${excluded.length})`;
  document.querySelector("#transcode-excluded-items").innerHTML = excluded.map(excludedHtml).join("");
  document.querySelector("#transcode-copy-all").hidden = opportunities.length === 0;
}

async function copyIds(ids) {
  const usable = ids.filter((id) => id !== null && id !== undefined && id !== "");
  if (!usable.length) {
    window.showToast?.("Nothing to copy.", null, 3000);
    return;
  }
  const text = usable.join("\n");
  try {
    await navigator.clipboard.writeText(text);
    window.showToast?.(usable.length === 1 ? `Torrent ID ${text} copied.` : `${usable.length} torrent IDs copied.`, null, 4000);
  } catch {
    window.alert(`Copy the torrent ${usable.length === 1 ? "ID" : "IDs"}:\n${text}`);
  }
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

form.addEventListener("change", render);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorText.hidden = true;
  viewVersion += 1;
  const version = viewVersion;
  try {
    const body = {
      sources: selectedSources(),
      media: document.querySelector("#transcode-media").value,
      year: document.querySelector("#transcode-year").value.trim(),
      maxGroups: Number(document.querySelector("#transcode-max").value) || 40,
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

document.querySelector("#transcode-copy-all").addEventListener("click", () => {
  const ids = Array.isArray(scan?.copyTorrentIds)
    ? scan.copyTorrentIds
    : (scan?.opportunities || []).filter((item) => !item.blocked && !item.hidden).map((item) => item.torrentId);
  copyIds(ids.map(String));
});

document.querySelector("#transcode-items").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy-id]");
  if (copy) {
    copyIds([copy.dataset.copyId]);
    return;
  }
  const mark = event.target.closest("[data-mark-uploaded]");
  if (!mark || !scan) return;
  const sourceTorrentId = mark.dataset.markUploaded;
  const answer = await window.askText("RED torrent ID of the new 16-bit", {
    confirmLabel: "Mark as uploaded",
    validate(value) {
      const id = value.trim();
      if (!/^[1-9]\d*$/.test(id)) return "Enter the RED torrent ID of the new 16-bit.";
      if (id === String(sourceTorrentId)) return "Enter the torrent ID of the new 16-bit, not the 24-bit source.";
      return "";
    },
  });
  if (!answer?.value) return;
  mark.disabled = true;
  try {
    scan = await api("/api/transcode/uploaded", {
      method: "POST",
      body: JSON.stringify({ sourceTorrentId, uploadedTorrentId: answer.value.trim() }),
    });
    render();
    window.showToast?.(`Marked torrent ${sourceTorrentId} as uploaded.`, null, 4000);
  } catch (error) {
    mark.disabled = false;
    window.showMessage?.(error.message || "The upload could not be recorded.");
  }
});

api("/api/transcode/latest").then((data) => {
  scan = data.scan;
  render();
  if (scan?.status === "running" || scan?.status === "queued") poll(scan.id);
}).catch(() => undefined);
