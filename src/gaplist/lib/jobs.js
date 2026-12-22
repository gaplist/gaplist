import { randomUUID } from "node:crypto";
import { discoverAlbums, abortError } from "./deezer.js";
import { discoverFromTidal, discoverFromDiscogs } from "./fallback.js";
import { lookupTidalAlbum } from "./links.js";
import { prefetchJobLinks } from "./prefetch-links.js";
import { GazelleClient } from "./gazelle.js";
import { findBestMatch, normalizeArtist, normalizeTitle, dupeCheckSearchStrings, stripCreditedPrefix } from "./match.js";
import { distinctiveTrackNames } from "./torrent-download.js";
import { saveRun, readRun, listRuns } from "./history.js";
import { previousNewAlbumKeys } from "./history.js";
import { readMarks, markKey } from "./marks.js";
import { classifyChecks, isTrackerDifference, isUncertainCheck, resultViews } from "./results.js";
import { startLookupTrace, traceForResult } from "./lookup-trace.js";
import { checkGeneratedContent } from "./generated-content.js";
import { ruleTrackers, uploadDestinations } from "./upload-rules.js";
import { log, logError, shortId, duration, count } from "./log.js";

function discoveryDescription(job) {
  const artist = String(job.options?.artist || "").trim();
  const trackers = (job.trackers || []).map((id) => ({ redacted: "Redacted", orpheus: "Orpheus", dic: "DIC" })[id] || id);
  const years = job.options?.yearFrom || job.options?.yearTo
    ? `, years ${job.options.yearFrom || "any"}-${job.options.yearTo || "any"}`
    : "";
  return `${artist ? `artist "${artist}"` : "any artist"}, ${count(job.requested, "release")} requested${years}, trackers: ${trackers.length ? trackers.join(", ") : "none"}`;
}

function logDiscoveryFinished(job) {
  const id = shortId(job.id);
  const elapsed = duration(job.startedAt, job.finishedAt);
  if (job.status === "cancelled") {
    log(`[discovery ${id}] Stopped after checking ${job.checked} of ${job.candidates.length} releases (${elapsed}).`);
  } else if (job.status === "error") {
    logError(`[discovery ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
  } else {
    const views = resultViews(job);
    const missingFlac = Array.isArray(views.missingFlac) ? views.missingFlac.length : 0;
    const checkErrors = [...job.results, ...job.differences, ...job.excluded, ...job.unverified, ...(job.possibleDuplicates || [])]
      .flatMap((album) => album.checks || [])
      .filter((check) => check.status === "error").length;
    log(`[discovery ${id}] Finished in ${elapsed}. Checked ${job.checked} ${job.checked === 1 ? "release" : "releases"} from ${job.source || "Deezer"}: ${views.results.length} new, ${views.differences.length} tracker differences, ${views.excluded.length} excluded, ${missingFlac} missing FLAC, ${views.unverified.length} unverified.`);
    if (checkErrors) logError(`[discovery ${id}] ${count(checkErrors, "tracker check")} failed. Those releases are listed as unverified or include the error.`);
  }
}

const ALL_QUALITIES = ["24-bit", "16-bit", "unknown"];

function qualityKey(album) {
  return album.tidalQuality === "24-bit" || album.tidalQuality === "16-bit" ? album.tidalQuality : "unknown";
}

function createQualityFilter(options, job) {
  const selected = new Set(Array.isArray(options.qualities) && options.qualities.length ? options.qualities : ALL_QUALITIES);
  const filtering = ALL_QUALITIES.some((quality) => !selected.has(quality));
  let unavailable = false;
  const cache = new Map();

  const accept = async (album) => {
    const key = `${album.streamingSource || "Deezer"}:${album.id}`;
    // When every quality is selected, the store-link lookup supplies the TIDAL quality later.
    if (!filtering && album.streamingSource !== "TIDAL") {
      return true;
    }
    if (!album.tidalQualityChecked) {
      if (cache.has(key)) {
        Object.assign(album, cache.get(key));
      } else if (!unavailable || album.streamingSource === "TIDAL") {
        if (job) job.message = `Checking TIDAL quality: ${album.artist} – ${album.title}`;
        const result = await lookupTidalAlbum(album);
        if (result.unavailable) unavailable = true;
        album.tidalQuality = result.quality || null;
        album.tidalQualityChecked = !result.unavailable;
        if (result.url) album.tidalUrl = result.url;
        cache.set(key, {
          tidalQuality: album.tidalQuality,
          tidalQualityChecked: album.tidalQualityChecked,
          tidalUrl: album.tidalUrl,
        });
      } else {
        album.tidalQuality = null;
        album.tidalQualityChecked = false;
      }
    }
    if (!filtering) return true;
    return selected.has(qualityKey(album));
  };

  return {
    accept,
    filtering,
    unavailable: () => unavailable,
    selected: [...selected],
  };
}

export function splitArtistNames(value) {
  return [...new Set(String(value || "").split(";").map((name) => name.trim()).filter(Boolean))];
}

async function collectCandidates(job, options, quality) {
  const names = splitArtistNames(options.artist);
  if (names.length <= 1) {
    return collectForArtist(job, { ...options, artist: names[0] || "" }, quality);
  }

  const groups = [];
  const notes = [];
  const sources = new Set();
  const missing = [];

  for (const name of names) {
    if (job.controller.signal.aborted) throw abortError();
    job.message = `Looking for releases by ${name}…`;
    const result = await collectForArtist(job, { ...options, artist: name, count: options.count }, quality);
    const albums = result.albums || [];
    groups.push(albums);
    if (!albums.length) missing.push(name);
    for (const source of String(result.source || "").split(",").map((item) => item.trim()).filter(Boolean)) {
      if (albums.length) sources.add(source);
    }
  }

  const combined = [];
  const keys = new Set();
  let index = 0;
  let added = true;
  while (combined.length < options.count && added) {
    added = false;
    for (const albums of groups) {
      if (combined.length >= options.count) break;
      const album = albums[index];
      if (!album) continue;
      added = true;
      if (keys.has(album.key)) continue;
      keys.add(album.key);
      combined.push(album);
    }
    index += 1;
  }

  if (missing.length) {
    notes.push(`No matching releases were found for ${missing.join(", ")}.`);
  }
  if (combined.length < options.count) {
    notes.push(`Found ${combined.length} release${combined.length === 1 ? "" : "s"} for these artists, fewer than the ${options.count} requested.`);
  }

  return {
    albums: combined,
    artistName: names.join("; "),
    note: notes.length ? notes.join(" ") : null,
    source: [...sources].join(", ") || "Deezer",
  };
}

async function collectForArtist(job, options, quality) {
  const signal = job.controller.signal;
  const shared = {
    count: options.count,
    artist: options.artist,
    recordTypes: options.recordTypes,
    yearFrom: options.yearFrom,
    yearTo: options.yearTo,
    skipKeys: options.skipKeys,
    skipMarked: Boolean(options.skipMarked),
    skipPrevious: Boolean(options.skipPrevious),
    excludeWords: options.excludeWords,
    qualityAccept: quality.filtering ? quality.accept : null,
    signal,
    onProgress: ({ message }) => {
      job.message = message;
    },
  };

  const failures = [];
  let discovery = null;
  try {
    discovery = await discoverAlbums(shared);
    if (discovery.unavailable) failures.push("Deezer");
  } catch (error) {
    if (error.name === "AbortError" || signal.aborted) throw abortError();
    failures.push("Deezer");
  }

  if (discovery?.albums?.length >= options.count || (discovery?.albums?.length && options.artist?.trim())) {
    return { ...discovery, source: "Deezer" };
  }

  const combined = [...(discovery?.albums || [])];
  const combinedKeys = new Set(combined.map((album) => album.key));
  const sources = combined.length ? ["Deezer"] : [];
  let fallbackNote = null;
  let fallbackArtist = null;

  const fallbacks = [
    ["TIDAL", discoverFromTidal],
    ["Discogs", discoverFromDiscogs],
  ];
  for (const [name, discover] of fallbacks) {
    if (signal.aborted) throw abortError();
    job.message = `Looking for releases on ${name}…`;
    try {
      const result = await discover({
        ...shared,
        count: Math.max(1, options.count - combined.length),
        skipKeys: new Set([...(options.skipKeys instanceof Set ? options.skipKeys : []), ...combinedKeys, ...combined.flatMap((album) => (album.id ? [`id:${album.id}`] : []))]),
      });
      if (result.albums.length) {
        const before = combined.length;
        for (const album of result.albums) {
          if (combined.length >= options.count) break;
          if (combinedKeys.has(album.key)) continue;
          combinedKeys.add(album.key);
          combined.push(album);
        }
        if (combined.length > before) {
          sources.push(name);
          if (!fallbackNote) fallbackNote = result.note;
          if (!fallbackArtist) fallbackArtist = result.artistName;
        }
        if (combined.length >= options.count) break;
      }
    } catch (error) {
      if (error.name === "AbortError" || signal.aborted) throw abortError();
      failures.push(name);
    }
  }

  if (combined.length) {
    let reason = null;
    if (!sources.includes("Deezer")) {
      reason = failures.length
        ? `${failures.join(" and ")} ${failures.length === 1 ? "was" : "were"} unavailable, so candidates came from ${sources.join(" and ")}.`
        : `Deezer returned no matching releases, so candidates came from ${sources.join(" and ")}.`;
    } else if (sources.length > 1) {
      reason = `Candidates came from ${sources.join(", ")}.`;
    }
    const deezerNote = sources.includes("Deezer") && combined.length < options.count ? discovery?.note : null;
    const reached = combined.length >= options.count;
    return {
      albums: combined,
      artistName: discovery?.artistName || fallbackArtist || null,
      note: [reason, reached ? null : deezerNote, reached ? null : fallbackNote].filter(Boolean).join(" ") || null,
      source: sources.join(", "),
    };
  }

  if (failures.length >= 3 || (failures.includes("Deezer") && !discovery?.albums?.length && failures.length > 1)) {
    return {
      albums: discovery?.albums || [],
      artistName: discovery?.artistName || null,
      note: `No releases could be collected. Unavailable sources: ${failures.join(", ")}.`,
      source: discovery?.source || "Deezer",
    };
  }
  return discovery || { albums: [], artistName: null, note: "No releases were found.", source: "Deezer" };
}

const jobs = new Map();
const queue = [];
let activeJobId = null;

function publicJob(job) {
  const views = resultViews(job);
  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    message: job.message,
    error: job.error,
    note: job.note,
    source: job.source || "Deezer",
    artistName: job.artistName,
    requested: job.requested,
    trackers: job.trackers,
    threshold: job.threshold,
    collected: job.candidates.length,
    checked: job.checked,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    background: Boolean(job.background),
    queuePosition: job.status === "queued" ? job.queuePosition || null : null,
    counts: {
      new: views.results.length,
      differences: views.differences.length,
      excluded: views.excluded.length,
      missingFlac: views.missingFlac.length,
      unverified: views.unverified.length,
      possibleDuplicates: views.possibleDuplicates.length,
    },
    results: views.results,
    differences: views.differences,
    excluded: views.excluded,
    missingFlac: views.missingFlac,
    unverified: views.unverified,
    possibleDuplicates: views.possibleDuplicates,
  };
}

export function getJob(id) {
  const job = jobs.get(id);
  return job ? publicJob(job) : null;
}

export async function getJobOrHistory(id) {
  return getJob(id) || (await readRun(id));
}

export function applyRecheckToJob(id, updates, apply) {
  const job = jobs.get(id);
  if (!job || job.status === "running" || job.status === "queued") return;
  apply(job, updates);
}

function albumKey(album) {
  return String(album?.key || `${album?.artist || ""}\u0000${album?.title || ""}`.toLowerCase());
}

export async function markDiscoveryNotDuplicate(id, key, tracker, notDuplicate) {
  const live = jobs.get(id);
  const run = live || await readRun(id);
  if (!run) return null;
  const lists = [run.results, run.differences, run.excluded, run.unverified, run.possibleDuplicates, run.missingFlac];
  let found = null;
  for (const list of lists) {
    for (const album of list || []) {
      if (albumKey(album) === String(key) || String(album.id) === String(key)) found = album;
    }
  }
  if (!found) return null;
  const check = (found.checks || []).find((entry) => entry.tracker === tracker && entry.status === "review");
  if (!check) return null;
  check.notDuplicate = Boolean(notDuplicate);
  if (live) await saveSnapshot(live);
  else await saveRun(run, run.options || {});
  return live ? publicJob(live) : run;
}

export function findAlbumInJob(id, albumId) {
  const job = jobs.get(id);
  if (!job) return null;
  for (const list of [job.results, job.differences, job.excluded, job.unverified, job.possibleDuplicates]) {
    const album = (list || []).find((item) => String(item.id) === String(albumId));
    if (album) return album;
  }
  return null;
}

export function hasRunningJob() {
  const job = activeJobId ? jobs.get(activeJobId) : null;
  return Boolean(job && job.status === "running");
}

export function hasPendingJobs() {
  return hasRunningJob() || queue.length > 0;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued") {
    const index = queue.indexOf(id);
    if (index >= 0) queue.splice(index, 1);
    job.status = "cancelled";
    job.phase = "done";
    job.message = "Queued search stopped before it started.";
    job.finishedAt = Date.now();
    updateQueuePositions();
    log(`[discovery ${shortId(job.id)}] Queued search stopped before it started.`);
    saveSnapshot(job).catch(() => undefined);
    return true;
  }
  if (job.status === "running") {
    job.controller.abort();
    job.message = "Stopping…";
    log(`[discovery ${shortId(job.id)}] Stop requested.`);
  }
  return true;
}

export function isJobActive(id) {
  const job = jobs.get(id);
  return Boolean(job && (job.status === "running" || job.status === "queued"));
}

export function listActiveJobs() {
  return [...jobs.values()]
    .filter((job) => job.status === "running" || job.status === "queued")
    .map((job) => ({
      ...publicJob(job),
      options: savedOptions(job.options),
      results: undefined,
      excluded: undefined,
      unverified: undefined,
    }));
}

function savedOptions(options = {}) {
  return {
    artist: options.artist || "",
    count: options.count,
    yearFrom: options.yearFrom ?? null,
    yearTo: options.yearTo ?? null,
    recordTypes: options.recordTypes,
    trackers: options.trackers,
    threshold: options.threshold,
    skipPrevious: Boolean(options.skipPrevious),
    excludeWords: options.excludeWords || [],
    qualities: options.qualities || ["24-bit", "16-bit", "unknown"],
    background: Boolean(options.background),
  };
}

const snapshotWrites = new Map();

function saveSnapshot(job) {
  const previous = snapshotWrites.get(job.id) || Promise.resolve();
  const write = previous
    .catch(() => undefined)
    .then(() => {
      const snapshot = { ...publicJob(job), background: Boolean(job.background), queuePosition: job.queuePosition || null };
      delete snapshot.missingFlac;
      return saveRun(snapshot, job.options);
    });
  snapshotWrites.set(job.id, write);
  return write;
}

function updateQueuePositions() {
  queue.forEach((id, index) => {
    const job = jobs.get(id);
    if (!job) return;
    job.queuePosition = index + 1;
    job.message = index === 0
      ? "Queued. This search starts when the current search finishes."
      : `Queued. ${index} ${index === 1 ? "search is" : "searches are"} ahead of this one.`;
  });
}

function matchGroups(album, groups, threshold) {
  const expanded = groups.map((group) => ({
    ...group,
    artist: group.artist || (group.artists || []).join(", "),
  }));
  return findBestMatch(album, expanded, threshold);
}

function matchParts(match) {
  if (!match) return { best: null, review: null, differentMedia: null };
  if (match.review) return { best: match.closest || null, review: match, differentMedia: null };
  if (match.differentMedia && !match.matched) return { best: match.closest || null, review: null, differentMedia: match };
  return { best: match, review: null, differentMedia: null };
}

function betterBest(best, candidate) {
  if (!candidate) return best;
  if (!best) return candidate;
  const betterTie =
    candidate.combined === best.combined &&
    ((candidate.exactTitle && !best.exactTitle) ||
      (candidate.exactTitle === best.exactTitle && candidate.literalDistance < best.literalDistance));
  if ((candidate.matched && !best.matched) || (candidate.matched === best.matched && (candidate.combined > best.combined || betterTie))) {
    return candidate;
  }
  return best;
}

function betterReview(review, candidate) {
  if (!candidate) return review;
  if (review?.releaseTypeReview && !candidate.releaseTypeReview) return review;
  if (!review?.releaseTypeReview && candidate.releaseTypeReview) return candidate;
  if (!review || candidate.combined > review.combined) return candidate;
  return review;
}

function betterMedia(current, candidate) {
  if (!candidate) return current;
  if (!current || candidate.combined > current.combined) return candidate;
  return current;
}

function finishMatch(best, review, differentMedia) {
  if (review && !best?.matched) {
    const identifierReview = Array.isArray(review.evidence) && review.evidence.some((entry) => entry === "same catalogue number" || entry === "same UPC");
    if (!best || review.artistScore >= 82 || identifierReview || review.creditPrefix || review.releaseTypeReview) return { ...review, closest: best };
  }
  if (differentMedia && !best?.matched) return { ...differentMedia, closest: best || differentMedia.closest };
  return best;
}

function createMatcher(album, threshold) {
  let best = null;
  let review = null;
  let differentMedia = null;
  return {
    add(groups) {
      if (!groups?.length) return finishMatch(best, review, differentMedia);
      const parts = matchParts(matchGroups(album, groups, threshold));
      best = betterBest(best, parts.best);
      review = betterReview(review, parts.review);
      differentMedia = betterMedia(differentMedia, parts.differentMedia);
      return finishMatch(best, review, differentMedia);
    },
    get current() {
      return finishMatch(best, review, differentMedia);
    },
  };
}

export function catalogueSearchValues(catalogueNumber) {
  const given = String(catalogueNumber || "").trim();
  if (!given) return [];
  const normalized = given.replace(/[\s-]+/g, "");
  return [...new Set([given, normalized].filter(Boolean))];
}

const SKIP_TITLE_WORDS = new Set(["a", "an", "the", "presents", "music", "vol", "volume"]);

function usableFragment(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const words = text.split(" ").filter(Boolean);
  if (words.length < 2 || text.length < 6) return "";
  return text;
}

export function titleFragments(title) {
  const text = String(title || "").trim();
  const fragments = [];
  const split = text.match(/^(.*?)(?::|\s-\s)(.+)$/);
  if (split) {
    fragments.push(usableFragment(split[1]), usableFragment(split[2]));
  }
  const distinctive = text
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.trim())
    .filter((word) => word && !SKIP_TITLE_WORDS.has(word.toLowerCase()));
  if (distinctive.length >= 3) fragments.push(usableFragment(distinctive.slice(0, 3).join(" ")));
  if (distinctive.length >= 4) fragments.push(usableFragment(distinctive.slice(0, 4).join(" ")));
  const seen = new Set([text.toLowerCase()]);
  return fragments.filter((fragment) => {
    const key = fragment.toLowerCase();
    if (!fragment || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function creditedNames(list) {
  return (Array.isArray(list) ? list : []).map((entry) => String(entry?.name || entry || "").trim()).filter(Boolean);
}

export function creditedSearchArtists(musicInfo, limit = 4) {
  const composers = creditedNames(musicInfo?.composers);
  const performers = creditedNames(musicInfo?.artists);
  const conductors = creditedNames(musicInfo?.conductor || musicInfo?.conductors);
  const others = [
    ...performers.slice(1),
    ...creditedNames(musicInfo?.with),
  ];
  const ordered = [];
  const seen = new Set();
  for (const name of [...composers, performers[0], ...conductors, ...others]) {
    const key = normalizeArtist(name || "");
    if (!name || !key || seen.has(key) || key === "various artists") continue;
    seen.add(key);
    ordered.push(name);
    if (ordered.length >= limit) break;
  }
  return ordered;
}

export function labelYearSearch(album) {
  const label = String(album?.label || "").trim();
  const year = Number(album?.year);
  if (!label || !year || /^self[- ]released$/i.test(label)) return null;
  return { recordlabel: label, year };
}

function isDefiniteMatch(album, match, threshold) {
  if (!match?.matched) return false;
  return !isUncertainCheck(
    {
      status: "found",
      titleScore: match.titleScore ?? null,
      artistScore: match.artistScore ?? null,
    },
    album,
    threshold,
  );
}

export function identitySearchParams(album) {
  const params = [];
  for (const value of catalogueSearchValues(album?.catalogueNumber)) {
    params.push({ cataloguenumber: value });
    params.push({ remastercataloguenumber: value });
  }
  const names = Array.isArray(album?.fileNames) && album.fileNames.length
    ? album.fileNames
    : distinctiveTrackNames(album?.fileList);
  for (const name of names.slice(0, 2)) {
    if (name) params.push({ filelist: name });
  }
  return params;
}

export async function lookupAlbumWithTrace(client, album, threshold, signal) {
  const session = startLookupTrace(client);
  try {
    const match = await lookupAlbum(client, album, threshold, signal);
    return { match, trace: session.finish(album, match?.group || null) };
  } finally {
    session.stop();
  }
}

export async function lookupAlbum(client, album, threshold, signal) {
  const artist = album.artist.trim();
  const matcher = createMatcher(album, threshold);
  const isVarious = normalizeArtist(artist) === "various artists";
  let artistFound = false;
  const searchedArtists = new Set();
  const searchArtist = async (name) => {
    const key = normalizeArtist(name);
    if (!key || searchedArtists.has(key)) return null;
    searchedArtists.add(key);
    const releases = await client.artistReleases(name, signal);
    if (releases.found) artistFound = true;
    const match = matcher.add(releases.groups);
    if (isDefiniteMatch(album, match, threshold)) return match;
    if (!releases.found) {
      const browseMatch = matcher.add(await client.browse({ artistname: name }, signal, 2));
      if (isDefiniteMatch(album, browseMatch, threshold)) return browseMatch;
    }
    return null;
  };

  if (artist && !isVarious) {
    const releases = await client.artistReleases(artist, signal);
    searchedArtists.add(normalizeArtist(artist));
    artistFound = releases.found;
    const match = matcher.add(releases.groups);
    if (isDefiniteMatch(album, match, threshold)) return match;

    if (!releases.found) {
      const browseMatch = matcher.add(await client.browse({ artistname: artist }, signal, 2));
      if (isDefiniteMatch(album, browseMatch, threshold)) return browseMatch;
    }

    const contributors = Array.isArray(album.contributors) ? album.contributors : [];
    for (const contributor of contributors) {
      if (normalizeArtist(contributor) === normalizeArtist(artist)) continue;
      searchedArtists.add(normalizeArtist(contributor));
      const contributorReleases = await client.artistReleases(contributor, signal);
      if (contributorReleases.found) artistFound = true;
      const contributorMatch = matcher.add(contributorReleases.groups);
      if (isDefiniteMatch(album, contributorMatch, threshold)) return contributorMatch;
    }
  }

  if (isVarious || !artistFound) {
    for (const credited of creditedSearchArtists(album.musicInfo)) {
      const creditedMatch = await searchArtist(credited);
      if (creditedMatch) return creditedMatch;
    }
  }

  let incomplete = false;
  for (const params of identitySearchParams(album)) {
    if (signal.aborted) throw abortError();
    const search = await client.browse(params, signal, 2);
    if (params.filelist && Array.isArray(search)) {
      for (const group of search) group.matchedFileName = params.filelist;
    }
    if (!artistFound) incomplete = incomplete || Boolean(search.incomplete);
    const identityMatch = matcher.add(search);
    if (isDefiniteMatch(album, identityMatch, threshold)) return identityMatch;
  }

  const title = album.title.trim();
  const searchedTitles = new Set();
  const browseTitle = async (groupname) => {
    const key = String(groupname || "").trim().toLowerCase();
    if (!key || searchedTitles.has(key)) return [];
    searchedTitles.add(key);
    return client.browse({ groupname }, signal, 2);
  };
  if (title && normalizeTitle(title)) {
    // Search by title first. When that search returns every page, it already includes
    // the releases an artist-and-title search would return, so that request is skipped.
    const titleOnly = await browseTitle(title);
    const withoutPrefix = stripCreditedPrefix(title, [artist, ...(Array.isArray(album.contributors) ? album.contributors : [])]);
    if (withoutPrefix !== title && normalizeTitle(withoutPrefix)) {
      matcher.add(await browseTitle(withoutPrefix));
    }
    matcher.add(titleOnly);
    incomplete = Boolean(titleOnly.incomplete);
    let match = matcher.current;
    if (isDefiniteMatch(album, match, threshold)) return match;

    if (!isVarious && titleOnly.incomplete) {
      try {
        const search = await client.browse({ artistname: artist, groupname: title }, signal, 1);
        match = matcher.add(search);
        if (isDefiniteMatch(album, match, threshold)) return match;
      } catch (error) {
        if (!/bad artistname/i.test(error.message || "")) throw error;
      }
    }

    const baseTitle = title.replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, " ").replace(/\s+/g, " ").trim();
    if (baseTitle && normalizeTitle(baseTitle) && baseTitle !== title) {
      const baseSearch = await browseTitle(baseTitle);
      if (!artistFound) incomplete = incomplete || Boolean(baseSearch.incomplete);
      const baseMatch = matcher.add(baseSearch);
      if (isDefiniteMatch(album, baseMatch, threshold)) return baseMatch;
    }

    for (const fragment of titleFragments(title)) {
      if (signal.aborted) throw abortError();
      const fragmentSearch = await browseTitle(fragment);
      if (!artistFound) incomplete = incomplete || Boolean(fragmentSearch.incomplete);
      const fragmentMatch = matcher.add(fragmentSearch);
      if (isDefiniteMatch(album, fragmentMatch, threshold)) return fragmentMatch;
    }
  }
  let match = matcher.current;

  if (!isDefiniteMatch(album, match, threshold)) {
    for (const searchstr of dupeCheckSearchStrings(album).slice(0, 3)) {
      if (signal.aborted) throw abortError();
      const search = await client.browse({ searchstr }, signal, 2);
      if (!artistFound) incomplete = incomplete || Boolean(search.incomplete);
      match = matcher.add(search);
      if (isDefiniteMatch(album, match, threshold)) return match;
    }
  }

  if (!isDefiniteMatch(album, match, threshold)) {
    const labelSearch = labelYearSearch(album);
    if (labelSearch) {
      if (signal.aborted) throw abortError();
      const search = await client.browse(labelSearch, signal, 2);
      if (!artistFound) incomplete = incomplete || Boolean(search.incomplete);
      match = matcher.add(search);
      if (isDefiniteMatch(album, match, threshold)) return match;
    }
  }

  if (!match?.matched && incomplete) {
    const error = new Error(
      `${client.tracker.name} returned more title-search pages than were checked, so this release could not be confirmed as missing.`,
    );
    error.incomplete = true;
    throw error;
  }
  return match;
}

export function startJob(options) {
  for (const [id, job] of jobs) {
    if (job.status !== "running" && job.status !== "queued" && Date.now() - (job.finishedAt || job.startedAt) > 6 * 60 * 60 * 1000) {
      jobs.delete(id);
      snapshotWrites.delete(id);
    }
  }

  const queued = Boolean(options.background) && hasPendingJobs();
  const job = {
    id: randomUUID(),
    status: queued ? "queued" : "running",
    phase: queued ? "queued" : "discover",
    message: queued ? "Queued." : "Starting discovery…",
    error: null,
    note: null,
    artistName: null,
    requested: options.count,
    trackers: options.trackers,
    threshold: options.threshold,
    candidates: [],
    checked: 0,
    results: [],
    differences: [],
    excluded: [],
    unverified: [],
    possibleDuplicates: [],
    startedAt: Date.now(),
    finishedAt: null,
    controller: new AbortController(),
    background: Boolean(options.background),
    options,
    queuePosition: null,
  };
  jobs.set(job.id, job);

  if (queued) {
    queue.push(job.id);
    updateQueuePositions();
    log(`[discovery ${shortId(job.id)}] Queued at position ${job.queuePosition || queue.length}: ${discoveryDescription(job)}.`);
    saveSnapshot(job).catch((error) => logError(`Could not save run history: ${error.message}`));
    return publicJob(job);
  }

  launchJob(job);
  return publicJob(job);
}

function launchJob(job) {
  const options = job.options;
  job.status = "running";
  job.phase = "discover";
  job.message = "Starting discovery…";
  job.queuePosition = null;
  activeJobId = job.id;
  log(`[discovery ${shortId(job.id)}] Started: ${discoveryDescription(job)}.`);
  saveSnapshot(job).catch((error) => logError(`Could not save run history: ${error.message}`));

  const snapshotTimer = setInterval(() => {
    if (job.status === "running") saveSnapshot(job).catch(() => undefined);
  }, 5000);
  snapshotTimer.unref?.();

  const prepare = async () => {
    if (options.skipPrevious) {
      options.skipKeys = await previousNewAlbumKeys();
    }
    if (options.hideMarkedReleases) {
      const marks = await readMarks();
      const skipKeys = options.skipKeys instanceof Set ? options.skipKeys : new Set();
      for (const [key, mark] of Object.entries(marks)) {
        if (mark === "uploaded" || mark === "skipped") skipKeys.add(key);
      }
      options.skipKeys = skipKeys;
      options.skipMarked = true;
    }
    if (job.controller.signal.aborted) throw abortError();
    await runJob(job, options);
  };

  prepare()
    .catch((error) => {
      if (error.name === "AbortError" || job.controller.signal.aborted) {
        job.status = "cancelled";
        job.message = "Discovery stopped. Results checked so far are shown below.";
      } else {
        job.status = "error";
        job.error = error.message || "Discovery failed.";
        job.message = job.error;
      }
      job.finishedAt = Date.now();
    })
    .finally(async () => {
      clearInterval(snapshotTimer);
      if (activeJobId === job.id) activeJobId = null;
      logDiscoveryFinished(job);
      try {
        await saveSnapshot(job);
        log(`[discovery ${shortId(job.id)}] Saved to history.`);
      } catch (error) {
        logError(`[discovery ${shortId(job.id)}] Could not save run history: ${error.message}`);
      }
      startNextQueued();
    });
}

function startNextQueued() {
  if (hasRunningJob()) return;
  while (queue.length) {
    const id = queue.shift();
    const next = jobs.get(id);
    if (!next || next.status !== "queued") continue;
    updateQueuePositions();
    launchJob(next);
    return;
  }
}

export async function markInterruptedRuns() {
  const runs = await listRuns();
  let interrupted = 0;
  for (const summary of runs) {
    if (summary.status !== "running" && summary.status !== "queued") continue;
    if (jobs.has(summary.id)) continue;
    const run = await readRun(summary.id);
    if (!run) continue;
    run.status = "interrupted";
    run.message = "This search stopped because Gaplist was restarted.";
    run.finishedAt = run.finishedAt || Date.now();
    await saveRun(run, run.options || {});
    interrupted += 1;
    log(`[discovery ${shortId(run.id)}] Marked as interrupted because Gaplist restarted while it was ${summary.status}.`);
  }
  return interrupted;
}

async function checkUploadRules(job, candidates, signal) {
  let checked = 0;
  for (const album of candidates) {
    if (signal.aborted) throw abortError();
    checked += 1;
    job.phase = "rules";
    job.message = `Checking upload rules ${checked} of ${candidates.length}: ${album.artist} – ${album.title}`;
    try {
      const generated = await checkGeneratedContent(album, signal);
      album.generatedContent = {
        checked: generated.checked,
        matched: generated.matched,
        quote: generated.quote,
        url: generated.url,
      };
      if (generated.labels?.length) {
        album.labels = [...new Set([...(album.label ? [album.label] : []), ...(album.labels || []), ...generated.labels])];
      }
      if (generated.store) album.store = generated.store;
      if (generated.discography) album.discography = generated.discography;
    } catch (error) {
      if (error.name === "AbortError" || signal.aborted) throw error;
    }
  }
}

async function runJob(job, options) {
  const signal = job.controller.signal;
  const quality = createQualityFilter(options, job);
  const discovery = await collectCandidates(job, options, quality);

  job.candidates = discovery.albums;
  log(`[discovery ${shortId(job.id)}] Found ${count(job.candidates.length, "release")} on ${discovery.source || "Deezer"}${job.candidates.length && options.trackers.length ? " to check on the selected trackers" : ""}.`);
  if (discovery.note) log(`[discovery ${shortId(job.id)}] ${discovery.note}`);
  // Store links load alongside the tracker checks and do not hold up the end of the run.
  void prefetchJobLinks(job, () => [...jobs.values()].some((other) => other !== job && (other.status === "running" || other.status === "queued"))).catch((error) => {
    logError(`Could not look up store links: ${error.message}`);
  });
  job.artistName = discovery.artistName;
  job.note = discovery.note;
  job.source = discovery.source || "Deezer";
  if (quality.filtering && quality.unavailable()) {
    const unavailableNote = "TIDAL quality could not be checked for some releases, so those releases were treated as unknown quality.";
    job.note = job.note ? `${job.note} ${unavailableNote}` : unavailableNote;
  }

  if (!job.candidates.length) {
    job.status = "done";
    job.phase = "done";
    job.message = discovery.note || "No releases were found.";
    job.finishedAt = Date.now();
    return;
  }

  const clients = options.trackers.map((id) => new GazelleClient(id, options.keys[id]));

  if (!clients.length) {
    job.results = job.candidates.map((album) => ({ ...album, checks: [] }));
    job.checked = job.candidates.length;
    await checkUploadRules(job, job.results, signal);
    if (signal.aborted) throw abortError();
    job.status = "done";
    job.phase = "done";
    const restricted = resultViews(job).excluded.filter((album) => album.uploadRestriction?.length).length;
    job.message = restricted
      ? `Found ${job.results.length} streamable releases. No tracker was selected. ${restricted} ${restricted === 1 ? "release was" : "releases were"} excluded by upload rules.`
      : `Found ${job.results.length} streamable releases. No tracker was selected, so none were excluded.`;
    job.finishedAt = Date.now();
    return;
  }

  job.phase = "check";
  const names = clients.map((client) => client.tracker.name).join(" and ");

  const ordered = [...job.candidates].sort((a, b) => normalizeArtist(a.artist).localeCompare(normalizeArtist(b.artist)));

  for (const album of ordered) {
    if (signal.aborted) throw abortError();
    job.message = `Checking ${job.checked + 1} of ${ordered.length} against ${names}: ${album.artist} – ${album.title}`;

    const checks = [];

    // Each tracker has its own request limit, so the selected trackers are checked at the same time.
    const outcomes = await Promise.all(clients.map(async (client) => {
      try {
        const lookedUp = await lookupAlbumWithTrace(client, album, options.threshold, signal);
        return { client, match: lookedUp.match, trace: lookedUp.trace };
      } catch (error) {
        return { client, error };
      }
    }));

    for (const { client, match, error, trace } of outcomes) {
      if (error) {
        if (error.name === "AbortError") throw error;
        if (error.auth) throw error;
        checks.push({
          tracker: client.tracker.id,
          trackerName: client.tracker.name,
          status: "error",
          error: error.message,
        });
        continue;
      }
      const review = Boolean(match?.review && !match?.matched);
      const status = match?.matched ? "found" : review ? "review" : "missing";
      checks.push({
          tracker: client.tracker.id,
          trackerName: client.tracker.name,
          status,
          titleScore: match?.titleScore ?? null,
          artistScore: match?.artistScore ?? null,
          evidence: review ? (match.evidence || []) : undefined,
          trace: traceForResult(status, trace),
          match: match?.matched || review
            ? {
                title: match.group.title,
                artist: match.group.artist || (match.group.artists || []).join(", "),
                year: match.group.year,
                url: match.group.url || null,
                groupId: match.group.groupId,
                formats: Array.isArray(match.group.formats) ? match.group.formats : null,
              }
            : null,
        });
    }

    const entry = { ...album, checks };
    const category = classifyChecks(checks, entry, options.threshold);
    if (category === "possibleDuplicate") {
      job.possibleDuplicates.push(entry);
    } else if (category === "unverified") {
      job.unverified.push(entry);
    } else if (category === "excluded" && isTrackerDifference(entry)) {
      job.differences.push(entry);
    } else if (category === "excluded") {
      job.excluded.push(entry);
    } else {
      job.results.push(entry);
    }
    job.checked += 1;
  }

  if (ruleTrackers(options.trackers).length) {
    const candidates = [...job.results, ...job.differences, ...job.unverified, ...job.excluded, ...(job.possibleDuplicates || []), ...(job.missingFlac || [])].filter(
      (album, index, all) => all.indexOf(album) === index && uploadDestinations(album, options.trackers).length,
    );
    await checkUploadRules(job, candidates, signal);
  }

  job.status = "done";
  job.phase = "done";
  job.finishedAt = Date.now();
  const views = resultViews(job);
  job.message = `Finished. ${views.results.length} release${views.results.length === 1 ? "" : "s"} had no fuzzy match on ${names}.`;
}