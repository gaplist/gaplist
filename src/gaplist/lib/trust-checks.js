import { musicBrainz, sameRelease } from "./links.js";
import { titleSimilarity, artistSimilarity, normalizeTitle, stripCreditedPrefix, labelsMatch, sameCatalogue } from "./match.js";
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
  const groups = Array.isArray(request.artists)
    ? request.artists
    : Array.isArray(request.musicInfo?.artists)
      ? request.musicInfo.artists
      : [];
  for (const group of groups) {
    for (const artist of Array.isArray(group) ? group : [group]) {
      if (artist?.name) names.push(String(artist.name));
    }
  }
  return names;
}

function isVariousArtists(name) {
  return /^various( artists)?$/i.test(String(name || "").trim());
}

function releaseCreditNames(item) {
  const names = [];
  const add = (value) => {
    if (!value) return;
    if (typeof value === "string") {
      const name = value.trim();
      if (name && !isVariousArtists(name)) names.push(name);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) add(entry);
      return;
    }
    if (typeof value === "object") {
      if (value.name) add(value.name);
      for (const entry of Object.values(value)) add(entry);
    }
  };
  if (!isVariousArtists(item.artist)) add(item.artist);
  add(item.contributors);
  add(item.musicInfo);
  return [...new Set(names)];
}

function requestFilled(request) {
  return request?.isFilled === true || request?.isFilled === 1 || request?.isFilled === "1";
}

function requestIdOf(request) {
  return request?.requestId ?? request?.id ?? request?.requestID ?? null;
}

function requestBounty(request) {
  return Number(request?.bounty ?? request?.totalBounty ?? request?.total_bounty) || 0;
}

function listText(value) {
  const items = (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  return items.join(", ");
}

export function requestNeedText(request) {
  const parts = [];
  const formats = listText(request?.formatList);
  const encodings = listText(request?.bitrateList || request?.encodingList);
  const media = listText(request?.mediaList);
  if (formats) parts.push(formats);
  if (encodings) parts.push(encodings);
  if (media) parts.push(media);
  if (request?.needLog) parts.push(request.needLogChecksum ? "log with checksum" : "log");
  else if (request?.logCue && /log/i.test(String(request.logCue))) parts.push(String(request.logCue));
  if (request?.needCue) parts.push("cue");
  if (request?.needLog && Number(request.minLogScore) > 0) parts.push(`log score ${request.minLogScore}+`);
  return parts.join(" · ");
}

export function destinationId(item) {
  const value = typeof item === "string" ? item : item?.compareTarget || item?.target || "";
  return value === "orpheus" ? "orpheus" : "redacted";
}

export function destinationName(item) {
  return destinationId(item) === "orpheus" ? "Orpheus" : "Redacted";
}

export function destinationAcronym(item) {
  return destinationId(item) === "orpheus" ? "OPS" : "RED";
}

export function openRequestLabel(item) {
  const count = Array.isArray(item?.openRequests) ? item.openRequests.length : 0;
  const acronym = destinationAcronym(item);
  return count === 1 ? `Open ${acronym} request` : `Open ${acronym} requests`;
}

export function matchingRequests(item, requests, baseUrl = "https://redacted.sh") {
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const various = isVariousArtists(item.artist);
  const names = releaseCreditNames(item);
  const matches = [];
  for (const request of Array.isArray(requests) ? requests : []) {
    if (requestFilled(request)) continue;
    if (request.categoryId != null && Number(request.categoryId) !== 1) continue;
    const requestId = requestIdOf(request);
    if (requestId === null || requestId === undefined || requestId === "") continue;
    if (titleSimilarity(title, request.title) < 92 && titleSimilarity(item.title, request.title) < 92) continue;
    const artists = requestArtists(request);
    let weak = false;
    if (artists.length) {
      if (names.length) {
        if (!artists.some((artist) => names.some((name) => artistSimilarity(name, artist) >= 82))) continue;
      } else if (!various) {
        continue;
      }
    } else {
      weak = true;
    }
    const year = Number(request.year);
    if (year && Number(item.year) && Math.abs(year - Number(item.year)) > 1) continue;
    const need = requestNeedText(request);
    matches.push({
      requestId,
      title: request.title,
      bounty: requestBounty(request),
      url: `${baseUrl}/requests.php?action=view&id=${encodeURIComponent(requestId)}`,
      ...(need ? { need } : {}),
      ...(weak ? { weak: true } : {}),
    });
  }
  return matches;
}

export async function findOpenRequests(client, item, signal) {
  const title = stripCreditedPrefix(item.title, [item.artist, ...(item.contributors || [])]);
  const response = typeof client.requestsSearch === "function"
    ? await client.requestsSearch(title, signal)
    : await client.request({ action: "requests", search: title, show_filled: "false" }, signal);
  return matchingRequests(item, response?.results, client.tracker.baseUrl);
}

function flagOn(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function listItems(value) {
  return (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
}

function allowedValue(list, value) {
  const items = listItems(list);
  if (!items.length || items.some((item) => /^any$/i.test(item))) return true;
  const needle = String(value || "").trim().toLowerCase();
  return items.some((item) => item.toLowerCase() === needle);
}

function catalogueKey(value) {
  return String(value ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

function parseTime(value) {
  const text = String(value || "").trim();
  if (!text || text.startsWith("0000-00-00")) return null;
  const iso = text.includes("T") ? text : text.replace(" ", "T");
  const stamped = /Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const time = Date.parse(stamped);
  return Number.isFinite(time) ? time : null;
}

function requestLogNeeds(request) {
  const logCue = String(request?.logCue || "");
  const needLog = Boolean(request?.needLog) || /log/i.test(logCue);
  const needHundred = Number(request?.minLogScore) >= 100 || /100\s*%/.test(logCue);
  const needCue = Boolean(request?.needCue) || /cue/i.test(logCue);
  const needChecksum = Boolean(request?.needLogChecksum) || /checksum/i.test(logCue);
  return { needLog: needLog || needHundred, needHundred, needCue, needChecksum };
}

function torrentHasLog(torrent) {
  return flagOn(torrent?.hasLog) || Number(torrent?.logScore) > 0;
}

function torrentHasCue(torrent) {
  return flagOn(torrent?.hasCue);
}

function torrentHasChecksum(torrent) {
  return flagOn(torrent?.logChecksum);
}

function editionYear(torrent, group) {
  const remaster = Number(torrent?.remasterYear);
  if (Number.isFinite(remaster) && remaster > 0) return remaster;
  const year = Number(group?.year);
  return Number.isFinite(year) && year > 0 ? year : 0;
}

function editionLabel(torrent, group) {
  return String(torrent?.remasterRecordLabel || group?.recordLabel || "").trim();
}

function editionCatalogue(torrent, group) {
  return String(torrent?.remasterCatalogueNumber || group?.catalogueNumber || "").trim();
}

function releaseTypeOf(group) {
  return String(group?.releaseTypeName || group?.releaseType || "").trim();
}

function requestAllows(request, names) {
  return names.some((name) => flagOn(request?.[name]));
}

function torrentFlags(torrent) {
  const entries = Object.entries(torrent || {});
  const flagged = (pattern) => entries.some(([key, value]) => pattern.test(key) && flagOn(value));
  return {
    reported: flagged(/^reported$/i),
    trumpable: flagged(/^(?:trumpable|canBeTrumped)$/i),
    lossyMaster: flagged(/lossy.?master/i),
    lossyWeb: flagged(/lossy.?web/i),
  };
}

function named(value) {
  const text = String(value || "").trim();
  return text && !/^any$/i.test(text) ? text : "";
}

function namedLabel(value) {
  const text = named(value);
  if (!text || /^(?:not on label|unknown|none|n\/a)$/i.test(text)) return "";
  return text;
}

function requestReleaseType(request) {
  const name = named(request?.releaseTypeName);
  if (name) return name;
  const value = named(request?.releaseType);
  if (!value || /^\d+$/.test(value)) return "";
  return value;
}

function cdTorrent(torrent) {
  return /^cd$/i.test(String(torrent?.media || "").trim());
}

export function requestFillCheck(request, torrent, group, options = {}) {
  const reasons = [];
  const requireAfterRequest = options.requireAfterRequest !== false;

  if (!allowedValue(request?.formatList, torrent?.format)) {
    reasons.push(`request needs ${listItems(request.formatList).join(", ")}; torrent is ${torrent?.format || "unknown"}`);
  }
  const encodings = request?.bitrateList || request?.encodingList;
  if (!allowedValue(encodings, torrent?.encoding)) {
    reasons.push(`request needs ${listItems(encodings).join(", ")}; torrent is ${torrent?.encoding || "unknown"}`);
  }
  if (!allowedValue(request?.mediaList, torrent?.media)) {
    reasons.push(`request needs ${listItems(request.mediaList).join(", ")}; torrent is ${torrent?.media || "unknown"}`);
  }

  const logs = requestLogNeeds(request);
  const score = Number(torrent?.logScore) || 0;
  const minScore = Number(request?.minLogScore) || 0;
  if (cdTorrent(torrent)) {
    if (logs.needHundred) {
      if (score !== 100) reasons.push(`request needs 100% log; torrent has ${score}%`);
    } else if (logs.needLog && !torrentHasLog(torrent)) {
      reasons.push("request needs a log; torrent has none");
    } else if (minScore > 0 && score < minScore) {
      reasons.push(`request needs log score ${minScore}+; torrent has ${score}%`);
    }
    if (logs.needCue && !torrentHasCue(torrent)) {
      reasons.push("request needs a cue; torrent has none");
    }
    if (logs.needChecksum && !torrentHasChecksum(torrent)) {
      reasons.push("request needs a checksum; torrent log has no valid checksum");
    }
  }

  const wantedLabel = namedLabel(request?.recordLabel);
  if (wantedLabel && !labelsMatch(wantedLabel, editionLabel(torrent, group))) {
    reasons.push(`request needs label ${wantedLabel}; torrent is ${editionLabel(torrent, group) || "unlabeled"}`);
  }
  const wantedCatalogue = named(request?.catalogueNumber);
  if (wantedCatalogue) {
    const have = editionCatalogue(torrent, group);
    const same = sameCatalogue(wantedCatalogue, have);
    const matched = same === true || (same === null && catalogueKey(wantedCatalogue) && catalogueKey(wantedCatalogue) === catalogueKey(have));
    if (!matched) reasons.push(`request needs catalogue ${wantedCatalogue}; torrent is ${have || "none"}`);
  }
  const wantedYear = Number(request?.year);
  if (Number.isFinite(wantedYear) && wantedYear > 0) {
    const year = editionYear(torrent, group);
    if (year !== wantedYear) reasons.push(`request needs year ${wantedYear}; torrent is ${year || "unknown"}`);
  }

  const wantedType = requestReleaseType(request);
  if (wantedType && wantedType.toLowerCase() !== releaseTypeOf(group).toLowerCase()) {
    reasons.push(`request needs ${wantedType}; torrent is ${releaseTypeOf(group) || "unknown"}`);
  }

  const flags = torrentFlags(torrent);
  if (flags.reported && !requestAllows(request, ["allowReported", "reportedAllowed"])) {
    reasons.push("torrent is reported");
  }
  if (flags.trumpable && !requestAllows(request, ["allowTrumpable", "trumpableAllowed"])) {
    reasons.push("torrent is trumpable");
  }
  if (flags.lossyMaster && !requestAllows(request, ["allowLossyMaster", "lossyMasterAllowed"])) {
    reasons.push("torrent is marked lossy master");
  }
  if (flags.lossyWeb && !requestAllows(request, ["allowLossyWeb", "lossyWebAllowed"])) {
    reasons.push("torrent is marked lossy web");
  }

  if (requireAfterRequest) {
    const uploaded = parseTime(torrent?.time || torrent?.uploadedAt);
    const created = parseTime(request?.timeAdded);
    if (uploaded != null && created != null && uploaded <= created) {
      reasons.push("torrent was uploaded before the request was created");
    }
  }

  return { fills: reasons.length === 0, reasons };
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
  const artist = artistHistoryNote(item, destinationName(item));
  if (artist?.level === "high") risks.push(`Artist new to ${destinationAcronym(item)}`);
  const age = sourceAgeNote(item);
  if (age?.level === "recent") risks.push("Recent source upload");
  return risks;
}

export function trustSignals(item) {
  const signals = [];
  const acronym = destinationAcronym(item);
  if (item.catalogue?.musicbrainz || item.catalogue?.discogs) signals.push("Catalogue entry");
  if (item.catalogue?.physical) signals.push("Physical release");
  if (artistHistoryNote(item, destinationName(item))?.level === "low") signals.push(`Artist known on ${acronym}`);
  if (sourceAgeNote(item)?.level === "low") signals.push("Established source torrent");
  if (Array.isArray(item.openRequests) && item.openRequests.length) signals.push(`Open ${acronym} request`);
  return signals;
}

export function webStoreSoldAtRate(item, rate) {
  const text = `${item?.description || ""}\n${(Array.isArray(item?.storeLinks) ? item.storeLinks : []).join("\n")}`;
  if (/\b(?:upsamp|up[\s-]?convert|converted from|transcod)/i.test(text)) return false;
  const ratePattern = rate === 48 ? "48" : "44(?:\\.1)?";
  return new RegExp(`24\\s*(?:bit)?\\s*[/\\-]\\s*${ratePattern}|24\\s*-?\\s*bit[^\\n]{0,48}${ratePattern}\\s*k`, "i").test(text);
}

export function cdRipNeedsEdition(item) {
  if (!/^cd$/i.test(String(item?.media || "").trim())) return false;
  const year = Number(item?.year);
  if (!Number.isFinite(year) || year <= 0 || year >= 1983) return false;
  const edition = String(item?.edition || item?.remasterTitle || "");
  if (/unknown release/i.test(edition)) return false;
  const remasterYear = Number(item?.editionYear || item?.remasterYear);
  const label = String(item?.label || item?.remasterRecordLabel || "").trim();
  return !(remasterYear > 0) || !label;
}

export { plain };
