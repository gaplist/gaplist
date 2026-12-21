function escapeTraceHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function lookupTraceHtml(trace, key, openTraces) {
  if (!trace || (!Array.isArray(trace.searches) && !Array.isArray(trace.groups))) return "";
  const searches = Array.isArray(trace.searches) ? trace.searches : [];
  const groups = Array.isArray(trace.groups) ? trace.groups.slice(0, 3) : [];
  if (!searches.length && !groups.length) return "";
  const open = openTraces && openTraces.has(key) ? " open" : "";
  const searchLines = searches.length
    ? searches.map((search) => {
      const kind = search.type === "artist" ? "artist" : "browse";
      const query = search.query ? ` ${escapeTraceHtml(search.query)}` : "";
      const count = Number(search.groups) || 0;
      const missingArtist = search.found === false ? " · artist not found" : "";
      return `<li>${escapeTraceHtml(kind)}${query} · ${count} ${count === 1 ? "group" : "groups"}${missingArtist}</li>`;
    }).join("")
    : "<li>No searches recorded</li>";
  const more = Number(trace.moreSearches) > 0
    ? `<li>${escapeTraceHtml(trace.moreSearches)} more searches</li>`
    : "";
  const groupLines = groups.length
    ? groups.map((group) => {
      const evidence = Array.isArray(group.evidence) && group.evidence.length
        ? ` · ${escapeTraceHtml(group.evidence.join(", "))}`
        : "";
      const year = group.year ? ` (${escapeTraceHtml(group.year)})` : "";
      return `<li>${escapeTraceHtml(group.groupId)} ${escapeTraceHtml(group.artist)} – ${escapeTraceHtml(group.title)}${year} · title ${escapeTraceHtml(group.titleScore ?? "none")} · artist ${escapeTraceHtml(group.artistScore ?? "none")}${evidence}</li>`;
    }).join("")
    : "<li>No close groups</li>";
  return `<details class="lookup-trace" data-trace-key="${escapeTraceHtml(key)}"${open}>
    <summary>Why is this missing?</summary>
    <div class="lookup-trace-body">
      <p>Searches</p>
      <ul>${searchLines}${more}</ul>
      <p>Closest groups</p>
      <ul>${groupLines}</ul>
    </div>
  </details>`;
}

function rememberLookupTraces(root, openTraces) {
  if (!root || !openTraces) return;
  root.addEventListener("toggle", (event) => {
    const details = event.target.closest?.(".lookup-trace");
    if (!details || !root.contains(details)) return;
    const key = details.dataset.traceKey;
    if (!key) return;
    if (details.open) openTraces.add(key);
    else openTraces.delete(key);
  }, true);
}
