import { musicBrainz, sameRelease } from "./links.js";
import { titleSimilarity, artistSimilarity, normalizeTitle, stripCreditedPrefix } from "./match.js";
import { readConfig } from "./config.js";
import { discogsThrottle, DISCOGS_USER_AGENT, CLIENT_USER_AGENT } from "./throttle.js";

const PHYSICAL = /^(cd|vinyl|cassette|sacd|dvd|blu-ray|bluray|dvd-r|cd-r)$/i;
const DAY = 24 * 60 * 60 * 1000;

function plain(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function creditName(credit) {
  return (credit || []).map((entry) => `${entry.name || entry.artist?.name || ""}${entry.joinphrase || ""}`).join("");
}

export function isWebRelease(item) {
  return ["WEB", "DIGITAL", "DOWNLOAD"].includes(String(item.media || "").trim().toUpperCase());
}

export function needsCatalogueCheck(item) {
  return isWebRelease(item) && Number(item.year) >= 2023;
}

export function sourceCatalogueLinks(item) {
  const links = Array.isArray(item.storeLinks) ? item.storeLinks : [];
  return {
    discogs: [links.find((url) => /discogs\.com\/(?:[a-z]{2}\/)?(?:release|master)\/\d+/i.test(url)), item.discogsUrl]
      .find((url) => /discogs\.com\/(?:[a-z]{2}\/)?(?:release|master)\/\d+/i.test(String(url || ""))) || "",
    musicbrainz: links.find((url) => /musicbrainz\.org\/(?:release|release-group)\//i.test(url)) || "",
  };
}

async function findMusicBrainz(item, signal) {
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const query = `release:"${String(title).replace(/"/g, "")}" AND artist:"${String(item.artist || "").replace(/"/g, "")}"`;
  if (signal?.aborted) throw Object.assign(new Error("Stopped."), { name: "AbortError" });
  const search = await musicBrainz(`/release?query=${encodeURIComponent(query)}&fmt=json&limit=10&inc=media`, { timeoutMs: 8000 });
  const releases = (search.releases || []).filter((release) => sameRelease(
    { artist: item.artist, title, contributors: item.contributors },
    creditName(release["artist-credit"]),
    release.title,
  ));
  if (!releases.length) return { found: false, physical: false, url: "" };
  const physical = releases.some((release) => (release.media || []).some((media) => PHYSICAL.test(String(media.format || "").trim())));
  return { found: true, physical, url: `https://musicbrainz.org/release/${releases[0].id}` };
}

async function findDiscogs(item, token) {
  if (!token) return { checked: false, found: false, physical: false, url: "" };
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const params = new URLSearchParams({ artist: item.artist || "", release_title: title, type: "release", per_page: "10" });
  const response = await discogsThrottle.schedule(() => fetch(`https://api.discogs.com/database/search?${params}`, {
    headers: { Authorization: `Discogs token=${token}`, "User-Agent": DISCOGS_USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  }));
  if (!response.ok) throw new Error(`Discogs returned HTTP ${response.status}.`);
  const json = await response.json();
  const matches = (json.results || []).filter((result) => {
    const text = String(result.title || "");
    const split = text.indexOf(" - ");
    const artist = split > 0 ? text.slice(0, split) : "";
    const releaseTitle = split > 0 ? text.slice(split + 3) : text;
    return titleSimilarity(title, releaseTitle) >= 92 && artistSimilarity(item.artist, artist.replace(/\s+\(\d+\)$/, "")) >= 88;
  });
  if (!matches.length) return { checked: true, found: false, physical: false, url: "" };
  const physical = matches.some((result) => (result.format || []).some((format) => PHYSICAL.test(String(format).trim()) || /^(vinyl|cd|cassette)$/i.test(format)));
  const uri = String(matches[0].uri || "");
  return {
    checked: true,
    found: true,
    physical,
    url: uri.startsWith("http") ? uri : uri ? `https://www.discogs.com${uri}` : "",
  };
}

export async function checkCatalogue(item, { discogsToken = "", signal, musicBrainzLookup = findMusicBrainz, discogsLookup = findDiscogs } = {}) {
  const linked = sourceCatalogueLinks(item);
  const result = {
    checked: false,
    discogs: linked.discogs || "",
    musicbrainz: linked.musicbrainz || "",
    physical: !isWebRelease(item) && Boolean(item.media),
    discogsChecked: false,
    musicbrainzChecked: false,
  };
  if (result.physical || result.discogs || result.musicbrainz || !needsCatalogueCheck(item)) {
    result.checked = true;
    return result;
  }
  try {
    const found = await musicBrainzLookup(item, signal);
    result.musicbrainzChecked = true;
    if (found.found) result.musicbrainz = found.url;
    if (found.physical) result.physical = true;
  } catch (error) {
    if (error.name === "AbortError" && signal?.aborted) throw error;
  }
  if (!result.musicbrainz && discogsToken) {
    try {
      const found = await discogsLookup(item, discogsToken);
      result.discogsChecked = found.checked;
      if (found.found) result.discogs = found.url || "https://www.discogs.com/";
      if (found.physical) result.physical = true;
    } catch (error) {
      if (error.name === "AbortError" && signal?.aborted) throw error;
      result.discogsUnavailable = true;
    }
  }
  result.checked = result.musicbrainzChecked || result.discogsChecked || Boolean(result.musicbrainz || result.discogs);
  return result;
}

export function catalogueWarning(item) {
  if (!needsCatalogueCheck(item)) return "";
  const catalogue = item.catalogue;
  if (!catalogue) return "";
  if (catalogue.physical || catalogue.discogs || catalogue.musicbrainz) return "";
  if (!catalogue.checked) return "";
  let unchecked = "";
  if (!catalogue.discogsChecked) {
    unchecked = catalogue.discogsUnavailable
      ? " Discogs could not be checked."
      : " Discogs was not checked because no Discogs token is saved.";
  }
  return `This WEB release from ${item.year} has no Discogs or MusicBrainz entry and no physical release was found.${unchecked}`;
}

export function summarizeArtistHistory(releases, item, found) {
  if (!found) return { found: false, releases: 0, older: 0, earliestYear: null };
  const groups = Array.isArray(releases) ? releases : [];
  const targetId = String(item.targetUrl || "").match(/[?&]id=(\d+)/)?.[1] || "";
  const names = [item.artist, ...(Array.isArray(item.contributors) ? item.contributors : [])];
  const titleKey = (title) => normalizeTitle(stripCreditedPrefix(title, names));
  const sameTitle = (group) => titleKey(group.title) === titleKey(item.title)
    || (item.targetTitle && titleKey(group.title) === titleKey(item.targetTitle));
  const destinationHasRelease = item.destination === "missing-flac" || Boolean(item.targetUrl);
  const others = groups.filter((group) => {
    if (targetId && String(group.groupId ?? "") === targetId) return false;
    if (destinationHasRelease && sameTitle(group)) {
      const groupYear = Number(group.year);
      const itemYear = Number(item.year);
      if (!groupYear || !itemYear || groupYear === itemYear) return false;
    }
    return true;
  });
  const years = others.map((group) => Number(group.year)).filter((year) => year > 0);
  const releaseYear = Number(item.year) || 9999;
  const older = others.filter((group) => {
    const year = Number(group.year);
    return year > 0 && (year < 2023 || year < releaseYear);
  }).length;
  return {
    found: true,
    releases: others.length,
    older,
    earliestYear: years.length ? Math.min(...years) : null,
  };
}

export function artistHistoryNote(item, trackerName = "Redacted") {
  const history = item.artistHistory;
  if (!history) return null;
  if (!history.found || history.releases === 0) {
    const high = isWebRelease(item) && Number(item.year) >= 2023;
    return {
      level: high ? "high" : "info",
      text: high
        ? `${trackerName} has no other releases by ${item.artist}. This artist is new to ${trackerName} and this is a WEB release from ${item.year}, so treat it as high risk.`
        : `${trackerName} has no other releases by ${item.artist}.`,
    };
  }
  if (history.older > 0) {
    return {
      level: "low",
      text: `${item.artist} already has ${history.older} older ${history.older === 1 ? "release" : "releases"} on ${trackerName}${history.earliestYear ? `, going back to ${history.earliestYear}` : ""}. Low risk.`,
    };
  }
  return {
    level: "info",
    text: `${item.artist} has ${history.releases} other ${history.releases === 1 ? "release" : "releases"} on ${trackerName}.`,
  };
}

export function sourceAgeNote(item, sourceName = "the source tracker", now = Date.now()) {
  const uploaded = Number(item.uploadedAt);
  const snatches = Number(item.snatches);
  const hasAge = Number.isFinite(uploaded) && uploaded > 0;
  const hasSnatches = item.snatches !== null && item.snatches !== undefined && Number.isFinite(snatches);
  if (!hasAge && !hasSnatches) return null;
  const ageDays = hasAge ? Math.max(0, Math.floor((now - uploaded) / DAY)) : null;
  const parts = [];
  if (hasAge) {
    if (ageDays >= 365) parts.push(`on ${sourceName} for ${Math.floor(ageDays / 365)} ${Math.floor(ageDays / 365) === 1 ? "year" : "years"}`);
    else if (ageDays >= 30) parts.push(`on ${sourceName} for ${Math.floor(ageDays / 30)} ${Math.floor(ageDays / 30) === 1 ? "month" : "months"}`);
    else parts.push(`on ${sourceName} for ${ageDays} ${ageDays === 1 ? "day" : "days"}`);
  }
  if (hasSnatches) parts.push(`${snatches} ${snatches === 1 ? "snatch" : "snatches"}`);
  let level = "info";
  if (hasAge && ageDays >= 365 && hasSnatches && snatches >= 10) level = "low";
  if (hasAge && ageDays <= 7) level = "recent";
  const suffix = level === "low"
    ? " It has been available long enough for many people to check it."
    : level === "recent" ? " It was uploaded recently, so fewer people have checked it." : "";
  return { level, text: `Source torrent: ${parts.join(", ")}.${suffix}` };
}

function requestArtists(request) {
  const names = [];
  for (const group of Array.isArray(request.artists) ? request.artists : []) {
    for (const artist of Array.isArray(group) ? group : [group]) {
      if (artist?.name) names.push(String(artist.name));
    }
  }
  return names;
}

export function matchingRequests(item, requests, baseUrl = "https://redacted.sh") {
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const names = [item.artist, ...(item.contributors || [])].filter(Boolean);
  const matches = [];
  for (const request of Array.isArray(requests) ? requests : []) {
    if (request.isFilled) continue;
    if (titleSimilarity(title, request.title) < 92 && titleSimilarity(item.title, request.title) < 92) continue;
    const artists = requestArtists(request);
    if (artists.length && !artists.some((artist) => names.some((name) => artistSimilarity(name, artist) >= 82))) continue;
    const year = Number(request.year);
    if (year && Number(item.year) && Math.abs(year - Number(item.year)) > 1) continue;
    matches.push({
      requestId: request.requestId,
      title: request.title,
      bounty: Number(request.bounty ?? request.totalBounty) || 0,
      url: `${baseUrl}/requests.php?action=view&id=${encodeURIComponent(request.requestId)}`,
    });
  }
  return matches;
}

export async function findOpenRequests(client, item, signal) {
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const response = await client.request({ action: "requests", search: title, show_filled: "false" }, signal);
  return matchingRequests(item, response?.results, client.tracker.baseUrl);
}

export function formatBounty(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value} B`;
}

export async function discogsToken() {
  const config = await readConfig();
  return String(config.keys?.discogs || "").trim();
}

export { CLIENT_USER_AGENT };
export function trustRisks(item) {
  const risks = [];
  if (catalogueWarning(item)) risks.push("No catalogue entry");
  const artist = artistHistoryNote(item);
  if (artist?.level === "high") risks.push("Artist new to RED");
  const age = sourceAgeNote(item);
  if (age?.level === "recent") risks.push("Recent source upload");
  return risks;
}

export function trustSignals(item) {
  const signals = [];
  if (item.catalogue?.musicbrainz || item.catalogue?.discogs) signals.push("Catalogue entry");
  if (item.catalogue?.physical) signals.push("Physical release");
  if (artistHistoryNote(item)?.level === "low") signals.push("Artist known on RED");
  if (sourceAgeNote(item)?.level === "low") signals.push("Established source torrent");
  if (Array.isArray(item.openRequests) && item.openRequests.length) signals.push("Open RED request");
  return signals;
}

export { plain };
