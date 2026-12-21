function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function yearText(options = {}) {
  const from = options.yearFrom;
  const to = options.yearTo;
  if (!from && !to) return "Any";
  if (from && to) return from === to ? String(from) : `${from}-${to}`;
  return from ? `${from}-` : `-${to}`;
}

function trackerText(trackers = []) {
  if (!trackers.length) return "None";
  return trackers.map((id) => ({ redacted: "Redacted", orpheus: "Orpheus", dic: "DIC" })[id] || id).join(", ");
}

function durationText(run) {
  if (!run.startedAt || run.status === "queued") return "—";
  const end = run.finishedAt || (run.status === "running" ? Date.now() : null);
  if (!end || end < run.startedAt) return "—";
  const seconds = Math.round((end - run.startedAt) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}m ${rest}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function statusText(run) {
  if (run.status === "queued") return run.queuePosition ? `queued (${run.queuePosition})` : "queued";
  if (run.status === "cancelled" || run.status === "interrupted") return "stopped";
  if (run.status === "done") return "finished";
  if (run.status === "error") return "failed";
  return run.status;
}

let refreshTimer = null;
const PAGE_SIZES = [15, 25, 50, 100];
let pageSize = 15;
let currentPage = 1;
let allRuns = [];
let compareAvailable = false;
let searchText = "";
let typeFilter = "all";
let sortOrder = "newest";

function runSearchText(run) {
  const options = run.options || {};
  const compare = run.kind === "compare";
  const trackers = compare
    ? `${run.sourceName || ""} ${run.targetName || ""}`
    : trackerText(options.trackers);
  return [
    compare ? "Compare" : "Discover",
    options.artist || "Any artist",
    trackers,
    compare ? options.yearRange || "Any" : yearText(options),
    statusText(run),
    run.startedAt ? new Date(run.startedAt).toLocaleString() : "",
  ].join(" ").toLowerCase();
}

function visibleRuns() {
  const terms = searchText.toLowerCase().split(/\s+/).filter(Boolean);
  const runs = allRuns.filter((run) => {
    const compare = run.kind === "compare";
    if (compareAvailable && typeFilter === "compare" && !compare) return false;
    if (compareAvailable && typeFilter === "discover" && compare) return false;
    if (!terms.length) return true;
    const text = runSearchText(run);
    return terms.every((term) => text.includes(term));
  });
  return runs.sort((a, b) => sortOrder === "oldest" ? (a.startedAt || 0) - (b.startedAt || 0) : (b.startedAt || 0) - (a.startedAt || 0));
}

try {
  const savedSize = Number(localStorage.getItem("gaplist-history-page-size"));
  if (PAGE_SIZES.includes(savedSize)) pageSize = savedSize;
} catch {
}

function renderPagination(total) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (currentPage > pages) currentPage = pages;
  const start = total ? (currentPage - 1) * pageSize + 1 : 0;
  const end = Math.min(total, currentPage * pageSize);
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
  const controls = pages > 1
    ? `<span class="pagination-controls">
         <button type="button" class="secondary page-button" data-page="${currentPage - 1}" aria-label="Previous page" ${currentPage <= 1 ? "disabled" : ""}>Previous</button>
         <span class="page-numbers">${numberButtons}</span>
         <button type="button" class="secondary page-button" data-page="${currentPage + 1}" aria-label="Next page" ${currentPage >= pages ? "disabled" : ""}>Next</button>
       </span>`
    : "";
  const element = document.querySelector("#history-pagination-bottom");
  element.innerHTML = pages > 1 ? `<span class="page-status">Showing ${start}–${end} of ${total}</span>${controls}` : "";
  element.hidden = pages <= 1;
  document.querySelector("#history-page-size-field").hidden = allRuns.length <= 15;
  document.querySelector("#history-toolbar").hidden = allRuns.length === 0;
  document.querySelector("#history-type-filter").hidden = !compareAvailable;
}

function renderRuns() {
  const filtered = visibleRuns();
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (currentPage > pages) currentPage = pages;
  const start = (currentPage - 1) * pageSize;
  const runs = filtered.slice(start, start + pageSize);
  const showType = compareAvailable && allRuns.some((run) => run.kind === "compare");
  const typeHeader = document.querySelector("#history-type-heading");
  if (typeHeader) typeHeader.hidden = !showType;
  const resultsHeading = document.querySelector("#history-new-heading");
  if (resultsHeading) resultsHeading.textContent = showType ? "Results" : "New";
  document.querySelector("#history-empty").hidden = allRuns.length > 0;
  document.querySelector("#history-no-match").hidden = allRuns.length === 0 || filtered.length > 0;
  document.querySelector(".history-table-wrap").hidden = filtered.length === 0;
  renderPagination(filtered.length);
  document.querySelector("#history-rows").innerHTML = runs
    .map((run) => {
      const options = run.options || {};
      const counts = run.counts || {};
      const compare = run.kind === "compare";
      const href = compare ? `/compare?run=${encodeURIComponent(run.id)}&from=history` : `/?run=${encodeURIComponent(run.id)}&from=history`;
      const typeCell = showType ? `<td data-label="Type">${compare ? "Compare" : "Discover"}</td>` : "";
      const year = compare ? (options.yearRange || "Any") : yearText(options);
      const trackers = compare
        ? `${run.sourceName || "Source"}\u00a0→ ${run.targetName || "destination"}`
        : trackerText(options.trackers);
      const stopAttribute = compare ? `data-stop-compare="${escapeHtml(run.id)}"` : `data-stop="${escapeHtml(run.id)}"`;
      return `<tr${compare ? ' class="history-compare-row"' : ""}>
        <td data-label="Started"><a href="${href}">${escapeHtml(new Date(run.startedAt).toLocaleString())}</a></td>
        ${typeCell}
        <td data-label="Duration">${escapeHtml(durationText(run))}</td>
        <td data-label="Artist">${escapeHtml(options.artist || "Any artist")}</td>
        <td data-label="Release year">${escapeHtml(year)}</td>
        <td data-label="Trackers">${escapeHtml(trackers)}</td>
        <td class="history-number" data-label="Checked">${escapeHtml(run.checked ?? 0)}</td>
        <td class="history-number" data-label="${compare || showType ? "Results" : "New"}"${compare ? ' title="Comparison results"' : ""}>${escapeHtml(compare ? run.results ?? 0 : counts.new ?? 0)}</td>
        <td data-label="Differences" class="history-number${compare ? " history-compare-unused" : ""}">${compare ? "—" : escapeHtml(counts.differences ?? 0)}</td>
        <td data-label="Excluded" class="history-number${compare ? " history-compare-unused" : ""}">${compare ? "—" : escapeHtml(counts.excluded ?? 0)}</td>
        <td class="history-number" data-label="Unverified">${escapeHtml(compare ? run.unverified ?? 0 : counts.unverified ?? 0)}</td>
        <td data-label="Status" class="${run.status === "running" ? "history-status-running" : run.status === "queued" ? "history-status-queued" : ""}">${escapeHtml(statusText(run))}${run.background && (run.status === "running" || run.status === "queued") ? " · background" : ""}</td>
        <td data-label="Actions" class="history-actions">${
          run.status === "running" || run.status === "queued"
            ? `<button type="button" class="link-button" ${stopAttribute}>Stop</button>`
            : `<button type="button" class="link-button" data-delete="${escapeHtml(run.id)}">Delete</button>`
        }</td>
      </tr>`;
    })
    .join("");
}

let historyLoadSequence = 0;

async function load() {
  const sequence = ++historyLoadSequence;
  const response = await fetch("/api/history");
  if (!response.ok) throw new Error("History could not be loaded.");
  const data = await response.json();
  if (sequence !== historyLoadSequence) return;
  const runs = data.runs || [];
  allRuns = runs;
  compareAvailable = data.compareAvailable === true;
  const retention = Number(data.historyRetention);
  const note = document.querySelector("#history-retention-note");
  if (note && Number.isFinite(retention)) {
    note.textContent = retention === 0
      ? "History retention is set to 0, so finished and stopped runs are not kept."
      : data.compareAvailable === true
        ? `Finished and stopped runs. The latest ${retention} ${retention === 1 ? "discovery run and 1 comparison are" : `discovery runs and ${retention} comparisons are`} kept.`
        : `Finished and stopped runs. The latest ${retention} ${retention === 1 ? "run is" : "runs are"} kept.`;
  }
  renderRuns();

  clearTimeout(refreshTimer);
  if (runs.some((run) => run.status === "running" || run.status === "queued")) {
    refreshTimer = setTimeout(() => load().catch(() => undefined), 3000);
  }
}

document.querySelector("#history-rows").addEventListener("click", async (event) => {
  const compareStop = event.target.closest("[data-stop-compare]");
  const stop = compareStop || event.target.closest("[data-stop]");
  if (stop) {
    stop.disabled = true;
    stop.textContent = "Stopping…";
    try {
      const response = compareStop
        ? await fetch(`/api/compare/${compareStop.dataset.stopCompare}/cancel`, { method: "POST" })
        : await fetch(`/api/jobs/${stop.dataset.stop}/cancel`, { method: "POST" });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        await showMessage(data.error || "The search could not be stopped.");
      }
    } finally {
      load();
    }
    return;
  }
  const button = event.target.closest("[data-delete]");
  if (!button) return;
  if (!(await askConfirm("Delete this run from history?", { confirmLabel: "Delete", danger: true }))) return;
  const response = await fetch(`/api/history/${button.dataset.delete}`, { method: "DELETE" });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    await showMessage(data.error || "The run could not be deleted.");
  }
  load();
});

const pageSizeSelect = document.querySelector("#history-page-size");
pageSizeSelect.value = String(pageSize);
pageSizeSelect.addEventListener("change", () => {
  const firstVisible = (currentPage - 1) * pageSize;
  const nextSize = Number(pageSizeSelect.value);
  pageSize = PAGE_SIZES.includes(nextSize) ? nextSize : 15;
  currentPage = Math.floor(firstVisible / pageSize) + 1;
  try {
    localStorage.setItem("gaplist-history-page-size", String(pageSize));
  } catch {
  }
  renderRuns();
});

document.querySelector("#history-search").addEventListener("input", (event) => {
  searchText = event.target.value.trim();
  currentPage = 1;
  renderRuns();
});

document.querySelector("#history-type").addEventListener("change", (event) => {
  typeFilter = event.target.value;
  currentPage = 1;
  renderRuns();
});

document.querySelector("#history-sort").addEventListener("change", (event) => {
  sortOrder = event.target.value === "oldest" ? "oldest" : "newest";
  currentPage = 1;
  renderRuns();
});

document.addEventListener("click", (event) => {
  const button = event.target.closest(".pagination .page-button");
  if (!button || button.disabled) return;
  currentPage = Number(button.dataset.page) || 1;
  renderRuns();
  document.querySelector(".history-table-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
});

load().catch(() => {
  document.querySelector("#history-empty").hidden = false;
  document.querySelector("#history-empty").textContent = "History could not be loaded.";
});
