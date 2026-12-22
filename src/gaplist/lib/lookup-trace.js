import { findBestMatch, reviewEvidence, sameReleaseDetails } from "./match.js";

const SECRET_KEY = /^(passkey|authkey|auth_key|torrent_pass|torrentpass|announce|announceurl|announce_url|userid|user_id|userids|uploaderid|uploader_id|api_?key|authorization|cookie|session)$/i;
const ANNOUNCE_URL = /https?:\/\/[^\s"'<>]*(?:announce|\/[a-f0-9]{32}\/)[^\s"'<>]*/gi;
const PASSKEY_QUERY = /([?&](?:passkey|authkey|torrent_pass)=)[^&\s"'<>]*/gi;
const NAMED_ENTITIES = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
const MAX_SEARCHES = 30;
const MAX_GROUPS = 3;
const SKIP_QUERY_KEYS = new Set(["action", "page", "format", "group_results"]);

function decodeTraceText(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    const name = body.toLowerCase();
    const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : name.startsWith("#") ? Number(name.slice(1)) : NaN;
    if (Number.isFinite(code)) {
      return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
    }
    return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : entity;
  });
}

export function stripTraceSecrets(value) {
  if (Array.isArray(value)) return value.map(stripTraceSecrets);
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      copy[key] = stripTraceSecrets(entry);
    }
    return copy;
  }
  if (typeof value === "string") {
    return value.replace(ANNOUNCE_URL, "[removed announce URL]").replace(PASSKEY_QUERY, "$1[removed]");
  }
  return value;
}

function compactQuery(params) {
  return Object.entries(params || {})
    .filter(([key, value]) => !SKIP_QUERY_KEYS.has(key) && !SECRET_KEY.test(key) && value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key} ${stripTraceSecrets(decodeTraceText(value))}`)
    .join(" · ");
}

function compactSearch(search) {
  const query = stripTraceSecrets(decodeTraceText(search.query || "")).slice(0, 180);
  return {
    type: search.type === "artist" ? "artist" : "browse",
    query,
    groups: Number.isFinite(Number(search.groups)) ? Number(search.groups) : 0,
    ...(search.found === false ? { found: false } : {}),
  };
}

export function scoreTraceGroups(album, groups) {
  const unique = [];
  const seen = new Set();
  for (const group of groups || []) {
    const id = String(group?.groupId ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const scored = findBestMatch(album, [group], 1);
    const decided = findBestMatch(album, [group], 88);
    unique.push({
      groupId: group.groupId,
      title: stripTraceSecrets(decodeTraceText(group.title || "")),
      artist: stripTraceSecrets(decodeTraceText(group.artist || (group.artists || []).join(", ") || "")),
      year: group.year ?? null,
      titleScore: scored?.titleScore ?? 0,
      artistScore: scored?.artistScore ?? 0,
      sameReleaseDetails: sameReleaseDetails(album, group) === true,
      evidence: reviewEvidence(album, group),
      matched: Boolean(decided?.matched),
      review: Boolean(decided?.review),
      combined: scored?.combined ?? 0,
    });
  }
  return unique.sort((left, right) => right.combined - left.combined || right.titleScore - left.titleScore);
}

export function compactLookupTrace(album, searches, groups, focusGroup = null) {
  const scored = scoreTraceGroups(album, focusGroup ? [...(groups || []), focusGroup] : groups);
  const focusId = String(focusGroup?.groupId ?? "");
  const focused = focusId ? scored.find((group) => String(group.groupId) === focusId) : null;
  const ranked = focused
    ? [focused, ...scored.filter((group) => String(group.groupId) !== focusId)]
    : scored;
  const compactGroups = ranked.slice(0, MAX_GROUPS).map((group) => ({
    groupId: group.groupId,
    artist: group.artist,
    title: group.title,
    year: group.year,
    titleScore: group.titleScore,
    artistScore: group.artistScore,
    evidence: group.evidence,
  }));
  const compactSearches = (searches || []).map(compactSearch);
  const kept = compactSearches.slice(0, MAX_SEARCHES);
  return stripTraceSecrets({
    searches: kept,
    groups: compactGroups,
    ...(compactSearches.length > kept.length ? { moreSearches: compactSearches.length - kept.length } : {}),
  });
}

export function startLookupTrace(client) {
  const searches = [];
  const seen = [];
  const originalBrowse = typeof client.browse === "function" ? client.browse : null;
  const originalArtist = typeof client.artistReleases === "function" ? client.artistReleases : null;

  if (originalBrowse) {
    client.browse = async (params, signal, maxPages) => {
      const groups = await originalBrowse.call(client, params, signal, maxPages);
      searches.push({
        type: "browse",
        query: compactQuery(params),
        groups: Array.isArray(groups) ? groups.length : 0,
      });
      if (Array.isArray(groups)) seen.push(...groups);
      return groups;
    };
  }

  if (originalArtist) {
    client.artistReleases = async (name, signal) => {
      const releases = await originalArtist.call(client, name, signal);
      searches.push({
        type: "artist",
        query: String(name || ""),
        groups: Array.isArray(releases?.groups) ? releases.groups.length : 0,
        found: Boolean(releases?.found),
      });
      if (Array.isArray(releases?.groups)) seen.push(...releases.groups);
      return releases;
    };
  }

  return {
    finish(album, focusGroup = null) {
      return compactLookupTrace(album, searches, seen, focusGroup);
    },
    stop() {
      if (originalBrowse) client.browse = originalBrowse;
      if (originalArtist) client.artistReleases = originalArtist;
    },
  };
}

export function traceForResult(status, trace) {
  if (!trace) return undefined;
  if (status === "missing" || status === "review" || status === "missing-flac" || status === "add-format") return trace;
  return undefined;
}
