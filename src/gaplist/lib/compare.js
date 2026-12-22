import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient, TRACKERS } from "./gazelle.js";
import { lookupAlbumWithTrace, hasPendingJobs, splitArtistNames } from "./jobs.js";
import { basicNormalize, decodeEntities, releaseStats } from "./match.js";
import { PATH_LIMIT, longestPath } from "./path-limit.js";
import { traceForResult } from "./lookup-trace.js";
import { distinctiveTrackNames, parseTorrentFileList } from "./torrent-download.js";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { isUncertainCheck } from "./results.js";
import { yearInRange } from "./deezer.js";
import { comparisonRestriction } from "./upload-rules.js";
import { checkGeneratedContent, sourceStoreLinks } from "./generated-content.js";
import { annotateUploadChecks, compareSourceRules, destinationRuleBlock, MQA_REVIEW, slotsConflict, torrentSlot } from "./upload-checks.js";
import { blocklistMatches, ensureBlocklistFile } from "./upload-blocklist.js";
import {
  checkCatalogue,
  discogsToken,
  findOpenRequests,
  needsCatalogueCheck,
  summarizeArtistHistory,
} from "./trust-checks.js";
import { log, logError, shortId, duration, count } from "./log.js";
const RESULT_FILE = path.join(DATA_DIR, "tracker-comparison.json");
const CHECKED_FILE = path.join(DATA_DIR, "tracker-comparison-checked.json");
const COMPARE_HISTORY_DIR = path.join(DATA_DIR, "compare-history");

function compareHistoryFile(id) {
  if (!/^[a-f0-9-]{36}$/.test(String(id || ""))) return null;
  return path.join(COMPARE_HISTORY_DIR, `${id}.json`);
}

let historyWriteQueue = Promise.resolve();
let importedLatest = false;

export function saveComparisonHistory(snapshot) {
  const file = compareHistoryFile(snapshot?.id);
  if (!file) return Promise.resolve();
  const record = { ...snapshot, kind: "compare" };
  historyWriteQueue = historyWriteQueue
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(COMPARE_HISTORY_DIR, { recursive: true });
      const temporary = `${file}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(record, null, 2));
      await fs.rename(temporary, file);
    })
    .catch((error) => {
      logError(`Could not save the comparison in history: ${error.message}`);
    });
  return historyWriteQueue;
}

async function importLatestComparison() {
  if (importedLatest) return;
  importedLatest = true;
  try {
    const latest = JSON.parse(await fs.readFile(RESULT_FILE, "utf8"));
    const file = compareHistoryFile(latest?.id);
    if (!file || !Array.isArray(latest.results)) return;
    const marker = path.join(COMPARE_HISTORY_DIR, ".imported-latest");
    try {
      await fs.access(marker);
      return;
    } catch {
    }
    await fs.mkdir(COMPARE_HISTORY_DIR, { recursive: true });
    await fs.writeFile(marker, latest.id);
    try {
      await fs.access(file);
    } catch {
      const copy = { ...latest, kind: "compare" };
      if (copy.status === "running" || copy.status === "queued") {
        copy.status = "interrupted";
        log(`[compare ${shortId(copy.id)}] Marked as interrupted because Gaplist restarted.`);
        copy.message = "This comparison stopped because Gaplist was restarted.";
      }
      const temporary = `${file}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(copy, null, 2));
      await fs.rename(temporary, file);
    }
  } catch {
  }
}

export async function readComparisonHistory(id) {
  await historyWriteQueue;
  await importLatestComparison();
  const file = compareHistoryFile(id);
  if (!file) return null;
  try {
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    if (saved.status === "running" || saved.status === "queued") {
      const live = comparisons.get(id);
      if (!live) {
        saved.status = "interrupted";
        saved.message = "This comparison stopped because Gaplist was restarted.";
      }
    }
    return saved;
  } catch {
    return null;
  }
}

export async function listComparisonHistory() {
  await historyWriteQueue;
  await importLatestComparison();
  let files = [];
  try {
    files = (await fs.readdir(COMPARE_HISTORY_DIR)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const runs = [];
  for (const name of files) {
    const stored = await readComparisonHistory(name.slice(0, -5));
    if (!stored || !isSupportedComparison(stored)) continue;
    const saved = filterComparisonReleaseTypes(stored);
    runs.push({
      id: saved.id,
      kind: "compare",
      status: saved.status,
      startedAt: saved.startedAt,
      finishedAt: saved.finishedAt,
      source: saved.source || saved.options?.source,
      sourceName: saved.sourceName || TRACKERS[saved.options?.source]?.name,
      target: saved.target || saved.options?.target,
      targetName: saved.targetName || TRACKERS[saved.options?.target]?.name,
      options: saved.options,
      checked: saved.checked || 0,
      results: Array.isArray(saved.results) ? saved.results.length : 0,
      unverified: Array.isArray(saved.unverified) ? saved.unverified.length : 0,
      possibleDuplicates: Array.isArray(saved.possibleDuplicates) ? saved.possibleDuplicates.length : 0,
      present: saved.present || 0,
    });
  }
  return runs;
}

export function deleteComparisonHistory(id) {
  const file = compareHistoryFile(id);
  if (!file) return Promise.resolve(false);
  const removal = historyWriteQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await fs.unlink(file);
        return true;
      } catch {
        return false;
      }
    });
  historyWriteQueue = removal.catch(() => undefined);
  return removal;
}

async function readComparisonHistoryFiles() {
  let files = [];
  try {
    files = (await fs.readdir(COMPARE_HISTORY_DIR)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const entries = [];
  for (const name of files) {
    const file = path.join(COMPARE_HISTORY_DIR, name);
    let startedAt = 0;
    let active = false;
    try {
      const saved = JSON.parse(await fs.readFile(file, "utf8"));
      startedAt = Number(saved.startedAt) || 0;
      active = (saved.status === "running" || saved.status === "queued") && comparisons.has(saved.id);
    } catch {
    }
    if (!startedAt) {
      try {
        startedAt = (await fs.stat(file)).mtimeMs;
      } catch {
      }
    }
    entries.push({ file, id: name.slice(0, -5), time: startedAt, active, compare: true });
  }
  return entries;
}

export function clearComparisonHistory() {
  const removal = historyWriteQueue
    .catch(() => undefined)
    .then(async () => {
      await importLatestComparison();
      const entries = await readComparisonHistoryFiles();
      let removed = 0;
      for (const entry of entries) {
        if (entry.active) continue;
        try {
          await fs.unlink(entry.file);
          removed += 1;
        } catch {
        }
      }
      return removed;
    });
  historyWriteQueue = removal.catch(() => undefined);
  return removal;
}
export function pruneComparisonHistoryFiles(keep) {
  const removal = historyWriteQueue
    .catch(() => undefined)
    .then(async () => {
      await importLatestComparison();
      const entries = await readComparisonHistoryFiles();
      if (entries.length <= keep) return 0;
      const finished = entries
        .filter((entry) => !entry.active)
        .sort((a, b) => a.time - b.time);
      const remove = finished.slice(0, Math.max(0, entries.length - keep));
      let removed = 0;
      for (const entry of remove) {
        try {
          await fs.unlink(entry.file);
          removed += 1;
        } catch {
        }
      }
      return removed;
    });
  historyWriteQueue = removal.catch(() => undefined);
  return removal;
}

const comparisons = new Map();
let activeId = null;
let starting = false;

const ACRONYMS = { redacted: "RED", orpheus: "OPS" };
export const COMPARE_TRACKERS = ["redacted", "orpheus"];

export function isSupportedComparison(comparison) {
  const source = comparison?.source || comparison?.options?.source;
  const target = comparison?.target || comparison?.options?.target;
  return COMPARE_TRACKERS.includes(source) && COMPARE_TRACKERS.includes(target) && source !== target;
}
const MEDIA = ["WEB", "CD", "Vinyl", "Cassette", "SACD", "DVD", "Blu-Ray"];
const UNITS = { days: 1, weeks: 7, months: 30 };

export function trackerAcronym(id) {
  return ACRONYMS[id] || String(id || "").toUpperCase();
}

function abortError() {
  const error = new Error("Comparison stopped.");
  error.name = "AbortError";
  return error;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function parseUploadTime(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const time = Date.parse(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
  return Number.isFinite(time) ? time : null;
}

function torrentsOf(item) {
  if (Array.isArray(item?.torrents)) return item.torrents;
  if (Array.isArray(item?.torrent)) return item.torrent;
  return [];
}

export function chooseFlacTorrent(item, { media = "", cutoff = null } = {}) {
  const flac = torrentsOf(item).filter((torrent) => String(torrent?.format || "").trim().toUpperCase() === "FLAC");
  const matchingMedia = media ? flac.filter((torrent) => String(torrent?.media || "").toLowerCase() === media.toLowerCase()) : flac;
  if (!matchingMedia.length) return { torrent: null, recent: false, unknownTime: false };

  const dated = matchingMedia.map((torrent) => ({ torrent, time: parseUploadTime(torrent.time) }));
  if (cutoff === null) {
    const chosen = [...dated].sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity))[0];
    return { torrent: chosen.torrent, recent: false, unknownTime: false };
  }

  const oldEnough = dated.filter((entry) => entry.time !== null && entry.time <= cutoff);
  if (oldEnough.length) {
    const chosen = [...oldEnough].sort((a, b) => a.time - b.time)[0];
    return { torrent: chosen.torrent, recent: false, unknownTime: false };
  }
  if (dated.some((entry) => entry.time === null)) return { torrent: null, recent: false, unknownTime: true };
  return { torrent: null, recent: true, unknownTime: false };
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    message: job.message,
    error: job.error,
    source: job.options.source,
    sourceName: TRACKERS[job.options.source]?.name,
    target: job.options.target,
    targetName: TRACKERS[job.options.target]?.name,
    sourceLabel: job.options.sourceLabel,
    targetLabel: job.options.targetLabel,
    options: job.options,
    checked: job.checked,
    total: job.options.count,
    skippedRecent: job.skippedRecent,
    skippedUnknownTime: job.skippedUnknownTime,
    skippedYear: job.skippedYear,
    skippedPrevious: job.skippedPrevious,
    present: job.present,
    unverified: filterComparisonReleaseTypes(job).unverified,
    possibleDuplicates: filterComparisonReleaseTypes(job).possibleDuplicates,
    results: filterComparisonReleaseTypes(job).results,
    hidden: filterComparisonReleaseTypes(job).hidden,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

let saveQueue = Promise.resolve();

function saveLatest(job) {
  const newest = [...comparisons.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
  if (newest && newest.id !== job.id) return saveQueue;
  const current = publicJob(job);
  const snapshot = JSON.stringify(current, null, 2);
  saveComparisonHistory(current);
  saveQueue = saveQueue
    .then(async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const temporary = `${RESULT_FILE}.tmp`;
      await fs.writeFile(temporary, snapshot);
      await fs.rename(temporary, RESULT_FILE);
    })
    .catch((error) => {
      logError(`Could not save the tracker comparison: ${error.message}`);
    });
  return saveQueue;
}

function comparisonPair(source, target) {
  return `${source}:${target}`;
}

function groupKey(item) {
  return String(item.groupId ?? "") || `${item.artist}\u0000${item.title}`;
}

async function readCheckedGroups() {
  let saved = {};
  try {
    const parsed = JSON.parse(await fs.readFile(CHECKED_FILE, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed;
  } catch {
    saved = {};
  }
  try {
    const latest = JSON.parse(await fs.readFile(RESULT_FILE, "utf8"));
    if (latest?.options?.source && latest?.options?.target) {
      const pair = comparisonPair(latest.options.source, latest.options.target);
      const previous = Array.isArray(saved[pair]) ? saved[pair] : [];
      const known = [...(latest.results || []), ...(latest.unverified || []), ...(latest.possibleDuplicates || [])].map(groupKey);
      saved[pair] = [...new Set([...previous, ...known])];
    }
  } catch {
  }
  return saved;
}

let checkedWriteQueue = Promise.resolve();

function rememberCheckedGroups(job) {
  const pair = comparisonPair(job.options.source, job.options.target);
  const groups = [...job.checkedGroups];
  checkedWriteQueue = checkedWriteQueue
    .catch(() => undefined)
    .then(async () => {
      const saved = await readCheckedGroups();
      const previous = Array.isArray(saved[pair]) ? saved[pair] : [];
      saved[pair] = [...new Set([...previous, ...groups])];
      await fs.mkdir(DATA_DIR, { recursive: true });
      const temporary = `${CHECKED_FILE}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(saved, null, 2));
      await fs.rename(temporary, CHECKED_FILE);
    })
    .catch((error) => {
      logError(`Could not save previously checked comparison releases: ${error.message}`);
    });
  return checkedWriteQueue;
}

async function comparisonRemovedFromHistory(comparison) {
  if (!comparison?.id || comparison.status === "running" || comparison.status === "queued") return false;
  await historyWriteQueue;
  await importLatestComparison();
  const file = compareHistoryFile(comparison.id);
  if (!file) return false;
  try {
    await fs.access(file);
    return false;
  } catch {
    return true;
  }
}

export async function latestComparison() {
  let latest = null;
  if (activeId && comparisons.has(activeId)) latest = publicJob(comparisons.get(activeId));
  else {
    const memory = [...comparisons.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
    if (memory) latest = publicJob(memory);
  }
  if (!latest) {
    try {
      const saved = JSON.parse(await fs.readFile(RESULT_FILE, "utf8"));
      if (saved && typeof saved === "object" && Array.isArray(saved.results)) {
        if (saved.status === "running" || saved.status === "queued") {
          saved.status = "interrupted";
          saved.message = "This comparison stopped because Gaplist was restarted.";
        }
        latest = saved;
      }
    } catch {
      return null;
    }
  }
  if (latest && await comparisonRemovedFromHistory(latest)) return null;
  if (latest && !isSupportedComparison(latest)) return null;
  return filterComparisonReleaseTypes(latest);
}

export function listActiveComparisons() {
  return [...comparisons.values()]
    .filter((job) => job.status === "running" || job.status === "queued")
    .filter((job) => isSupportedComparison(publicJob(job)))
    .map((job) => {
      const saved = publicJob(job);
      return {
        id: saved.id,
        kind: "compare",
        status: saved.status,
        startedAt: saved.startedAt,
        finishedAt: saved.finishedAt,
        source: saved.source,
        sourceName: saved.sourceName,
        target: saved.target,
        targetName: saved.targetName,
        options: saved.options,
        checked: saved.checked || 0,
        results: Array.isArray(saved.results) ? saved.results.length : 0,
        unverified: Array.isArray(saved.unverified) ? saved.unverified.length : 0,
        possibleDuplicates: Array.isArray(saved.possibleDuplicates) ? saved.possibleDuplicates.length : 0,
        present: saved.present || 0,
      };
    });
}

export function getComparison(id) {
  const job = comparisons.get(id);
  return job ? publicJob(job) : null;
}

export async function savedComparison(id) {
  const comparison = getComparison(id) || (await readComparisonHistory(id));
  if (comparison && await comparisonRemovedFromHistory(comparison)) return null;
  if (comparison && !isSupportedComparison(comparison)) return null;
  return filterComparisonReleaseTypes(comparison);
}

function comparisonItemKey(item) {
  return `${item.groupId || ""}:${item.torrentId}`;
}

export async function markComparisonNotDuplicate(id, key, notDuplicate) {
  const live = comparisons.get(id);
  const saved = live || await readComparisonHistory(id);
  if (!saved) return null;
  const item = (saved.possibleDuplicates || []).find((entry) => comparisonItemKey(entry) === String(key))
    || (saved.unverified || []).find((entry) => comparisonItemKey(entry) === String(key) && (entry.review || entry.dupeUncertain));
  if (!item) return null;
  item.notDuplicate = Boolean(notDuplicate);
  item.review = true;
  if (!Array.isArray(saved.possibleDuplicates)) saved.possibleDuplicates = [];
  if (!saved.possibleDuplicates.includes(item)) {
    saved.possibleDuplicates.push(item);
    saved.unverified = (saved.unverified || []).filter((entry) => entry !== item);
  }
  if (live) await saveLatest(live);
  else await saveComparisonHistory(saved);
  return savedComparison(id);
}

export function cancelComparison(id) {
  const job = comparisons.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.message = `Stopped after checking ${job.checked} of ${job.options.count}.`;
    job.finishedAt = Date.now();
    log(`[compare ${shortId(job.id)}] Stop requested.`);
  }
  return true;
}

export function comparisonRunning() {
  return Boolean(activeId && comparisons.get(activeId) && ["queued", "running"].includes(comparisons.get(activeId).status));
}

function normalizeOptions(input) {
  const source = String(input.source || "");
  const target = String(input.target || "");
  if (!COMPARE_TRACKERS.includes(source) || !COMPARE_TRACKERS.includes(target)) throw new Error("Compare supports Redacted and Orpheus.");
  if (source === target) throw new Error("Choose two different trackers.");

  const countNumber = input.count === "" || input.count === undefined || input.count === null ? 25 : Number(input.count);
  if (!Number.isInteger(countNumber) || countNumber < 1 || countNumber > 100) {
    throw new Error("Releases to check must be a whole number from 1 to 100.");
  }

  const excludeAmount = input.excludeAmount === "" || input.excludeAmount === undefined || input.excludeAmount === null ? 1 : Number(input.excludeAmount);
  if (!Number.isFinite(excludeAmount) || excludeAmount < 0 || excludeAmount > 1000) {
    throw new Error("The recent-upload period must be from 0 to 1000.");
  }
  const excludeUnit = UNITS[input.excludeUnit] ? input.excludeUnit : "weeks";

  let yearFrom = null;
  let yearTo = null;
  const yearRange = String(input.yearRange ?? "").trim();
  if (yearRange) {
    const currentYear = new Date().getFullYear();
    const match = yearRange.match(/^(\d{4})?\s*(?:[-–—]|to)\s*(\d{4})?$|^(\d{4})$/i);
    if (!match || (!match[1] && !match[2] && !match[3])) {
      throw new Error("Enter the release year as a range such as 2000-2026, or as a single year such as 1999.");
    }
    if (match[3]) {
      yearFrom = Number(match[3]);
      yearTo = Number(match[3]);
    } else {
      yearFrom = match[1] ? Number(match[1]) : null;
      yearTo = match[2] ? Number(match[2]) : null;
    }
    for (const year of [yearFrom, yearTo]) {
      if (year !== null && (year < 1000 || year > currentYear + 1)) {
        throw new Error(`Release years must be from 1000 to ${currentYear + 1}.`);
      }
    }
    if (yearFrom && yearTo && yearFrom > yearTo) {
      throw new Error("The first year in the range must be the same as or earlier than the second year.");
    }
  }
  const artistNames = splitArtistNames(input.artist);
  if (artistNames.length > 20) {
    throw new Error("Enter up to 20 artist names, separated by semicolons.");
  }

  const media = MEDIA.includes(input.media) ? input.media : "";
  const requestedTypes = Array.isArray(input.recordTypes)
    ? input.recordTypes
    : typeof input.recordTypes === "string" && input.recordTypes
      ? [input.recordTypes]
      : null;
  const recordTypes = requestedTypes
    ? COMPARE_RELEASE_TYPES.filter((type) => requestedTypes.includes(type))
    : [...COMPARE_RELEASE_TYPES];
  if (!recordTypes.length) throw new Error("Choose at least one release type.");
  const order = "random";
  const label = (value, fallback) => {
    const text = String(value ?? "").trim();
    if (!text) return fallback;
    if (!/^[A-Za-z0-9_-]{1,30}$/.test(text)) throw new Error("Tracker names can use letters, numbers, hyphens, and underscores.");
    return text;
  };

  return {
    source,
    target,
    count: countNumber,
    artist: artistNames.join("; ").slice(0, 2000),
    media,
    recordTypes,
    order,
    excludeAmount,
    excludeUnit,
    yearRange,
    yearFrom,
    yearTo,
    sourceLabel: label(input.sourceLabel, trackerAcronym(source)),
    targetLabel: label(input.targetLabel, trackerAcronym(target)),
    threshold: 88,
  };
}

export async function startComparison(input) {
  if (comparisonRunning() || starting) throw new Error("A tracker comparison is already running.");
  starting = true;
  try {
    return await createComparison(input);
  } finally {
    starting = false;
  }
}

async function createComparison(input) {
  const options = normalizeOptions(input || {});
  const config = await readConfig();
  if (comparisonRunning()) throw new Error("A tracker comparison is already running.");
  for (const id of [options.source, options.target]) {
    if (!config.keys[id]) {
      throw new Error(`Add access for ${TRACKERS[id].name} on the Settings page before comparing it.`);
    }
  }
  const job = {
    id: randomUUID(),
    status: "queued",
    message: "Queued.",
    error: null,
    options,
    checked: 0,
    skippedRecent: 0,
    skippedUnknownTime: 0,
    skippedYear: 0,
    skippedPrevious: 0,
    checkedGroups: [],
    present: 0,
    unverified: [],
    possibleDuplicates: [],
    results: [],
    startedAt: Date.now(),
    finishedAt: null,
    controller: new AbortController(),
  };
  comparisons.set(job.id, job);
  activeId = job.id;
  const artist = options.artist ? `, artist "${options.artist}"` : "";
  const year = options.yearRange ? `, release year ${options.yearRange}` : "";
  log(`[compare ${shortId(job.id)}] Started: FLAC releases on ${TRACKERS[options.source].name}, missing FLAC on ${TRACKERS[options.target].name}, ${count(options.count, "release")} to check${artist}${year}.`);
  saveLatest(job);
  for (const [id, item] of comparisons) {
    if (id !== job.id && item.finishedAt && Date.now() - item.finishedAt > 6 * 60 * 60 * 1000) comparisons.delete(id);
  }
  runComparison(job, config).catch((error) => {
    if (job.status === "cancelled") return;
    job.status = error.name === "AbortError" ? "cancelled" : "error";
    job.error = error.name === "AbortError" ? null : error.message;
    job.message = error.name === "AbortError" ? `Stopped after checking ${job.checked} of ${job.options.count}.` : error.message;
    job.finishedAt = Date.now();
  }).finally(async () => {
    if (activeId === job.id) activeId = null;
    const id = shortId(job.id);
    const elapsed = duration(job.startedAt, job.finishedAt);
    if (job.status === "cancelled") {
      log(`[compare ${id}] Stopped after checking ${job.checked} of ${count(job.options.count, "release")} (${elapsed}).`);
    } else if (job.status === "error") {
      logError(`[compare ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
    } else {
      log(`[compare ${id}] Finished in ${elapsed}. Checked ${count(job.checked, "FLAC release")} from ${TRACKERS[job.options.source].name}: ${job.results.length} with no FLAC on ${TRACKERS[job.options.target].name}, ${job.present} with FLAC there, ${job.unverified.length} unverified.`);
      const skipped = [];
      if (job.skippedRecent) skipped.push(`${job.skippedRecent} uploaded recently`);
      if (job.skippedPrevious) skipped.push(`${job.skippedPrevious} checked in an earlier comparison`);
      if (job.skippedYear) skipped.push(`${job.skippedYear} outside the release year range`);
      if (job.skippedUnknownTime) skipped.push(`${job.skippedUnknownTime} with an unknown upload time`);
      if (skipped.length) log(`[compare ${id}] Skipped source releases: ${skipped.join(", ")}.`);
    }
    await saveLatest(job);
    log(`[compare ${id}] Saved to history.`);
  });
  return publicJob(job);
}

const COMPARE_RELEASE_TYPES = ["album", "ep", "single", "compile", "soundtrack", "anthology"];

const COMPARE_TYPE_NAMES = {
  album: "album",
  "live album": "album",
  ep: "ep",
  single: "single",
  compilation: "compile",
  compile: "compile",
  soundtrack: "soundtrack",
  anthology: "anthology",
};

function compareReleaseTypeAllowed(item, recordTypes) {
  const selected = Array.isArray(recordTypes) ? recordTypes : COMPARE_RELEASE_TYPES;
  if (COMPARE_RELEASE_TYPES.every((type) => selected.includes(type))) return true;
  const type = COMPARE_TYPE_NAMES[String(item.releaseType || "").trim().toLowerCase()];
  return Boolean(type) && selected.includes(type);
}

function withUploadWarning(item, warnings) {
  const copy = { ...item };
  delete copy.uploadWarning;
  if (warnings.length) copy.uploadWarning = warnings;
  return copy;
}

function filterComparisonReleaseTypes(comparison) {
  if (!comparison) return comparison;
  const recordTypes = comparison.options?.recordTypes;
  const filterTypes = Array.isArray(recordTypes);
  const keep = (items) => (Array.isArray(items) && filterTypes ? items.filter((item) => compareReleaseTypeAllowed(item, recordTypes)) : items);
  const target = comparison.target || comparison.options?.target;
  const source = comparison.source || comparison.options?.source;
  const sourceName = comparison.sourceName || TRACKERS[source]?.name || "The source tracker";
  const results = [];
  const hidden = [];
  const restricted = [];
  const annotate = (item) => {
    const copy = annotateUploadChecks({ ...item, compareTarget: target }, sourceName);
    delete copy.description;
    return copy;
  };
  const sourceResults = [...(keep(comparison.results) || [])];
  const sourceUnverified = [];
  const sourcePossible = [...(keep(comparison.possibleDuplicates) || [])];
  for (const item of keep(comparison.unverified) || []) {
    // Releases moved here by an earlier upload-rule check return to the results and are checked again.
    const movedByEarlierCheck = Array.isArray(item.uploadRestriction) && item.reason === item.uploadRestriction.join(" ");
    if ((item.uploadBlocked || movedByEarlierCheck) && Array.isArray(item.uploadRestriction)) {
      const { uploadBlocked, uploadRestriction, reason, ...original } = item;
      if (original.originalReason) original.reason = original.originalReason;
      delete original.originalReason;
      sourceResults.push(original);
    } else if (item.review || item.dupeUncertain) {
      sourcePossible.push(item);
    } else {
      sourceUnverified.push(item);
    }
  }
  for (const item of sourceResults) {
    const restriction = comparisonRestriction(item, target);
    if (restriction.blocked) {
      restricted.push(annotate({
        ...item,
        reason: `Do Not Upload: ${restriction.reasons.join(" ")}`,
        originalReason: item.reason,
        uploadRestriction: restriction.reasons,
        uploadBlocked: true,
        ...(restriction.warnings.length ? { uploadWarning: restriction.warnings } : {}),
      }));
    } else {
      const warned = annotate(withUploadWarning(item, restriction.warnings));
      if (warned.hidden) hidden.push(warned);
      else results.push(warned);
    }
  }
  const unverified = [];
  for (const item of sourceUnverified) {
    const restriction = comparisonRestriction(item, target);
    const copy = annotate(withUploadWarning(item, restriction.warnings));
    if (restriction.blocked) copy.uploadRestriction = restriction.reasons;
    else delete copy.uploadRestriction;
    if (copy.hidden && !restriction.blocked) hidden.push({ ...copy, hiddenFrom: "unverified" });
    else unverified.push(copy);
  }
  const possibleDuplicates = [];
  for (const item of sourcePossible) {
    const restriction = comparisonRestriction(item, target);
    const copy = annotate(withUploadWarning({
      ...item,
      review: true,
      reason: item.reason || `Possible duplicate on ${TRACKERS[target]?.name || "the destination tracker"}.`,
    }, restriction.warnings));
    if (restriction.blocked) copy.uploadRestriction = restriction.reasons;
    else delete copy.uploadRestriction;
    if (copy.hidden && !restriction.blocked) hidden.push({ ...copy, hiddenFrom: "possibleDuplicates" });
    else possibleDuplicates.push(copy);
  }
  for (const item of keep(comparison.hidden) || []) {
    const warned = annotate(withUploadWarning(item, comparisonRestriction(item, target).warnings));
    if (warned.hidden) hidden.push(warned);
    else if (item.hiddenFrom === "unverified") {
      const { hiddenFrom, ...restored } = warned;
      unverified.push(restored);
    } else if (item.hiddenFrom === "possibleDuplicates" || warned.review || warned.dupeUncertain) {
      const { hiddenFrom, ...restored } = warned;
      possibleDuplicates.push(restored);
    } else results.push(warned);
  }
  return {
    ...comparison,
    results: Array.isArray(comparison.results) ? results : comparison.results,
    unverified: Array.isArray(comparison.unverified) ? [...unverified, ...restricted] : comparison.unverified,
    possibleDuplicates,
    hidden,
  };
}

async function withGeneratedContent(item, target, signal) {
  if (target !== "redacted" && target !== "orpheus") return item;
  if (comparisonRestriction(item, target).blocked) return item;
  try {
    const generated = await checkGeneratedContent(item, signal);
    item.generatedContent = { checked: generated.checked, matched: generated.matched, quote: generated.quote, url: generated.url };
    if (generated.labels?.length) item.labels = generated.labels;
    if (generated.store) item.store = generated.store;
    if (generated.discography) item.discography = generated.discography;
  } catch (error) {
    if (error.name === "AbortError" || signal?.aborted) throw error;
  }
  return item;
}

export function contributorNames(item, torrent) {
  const names = [];
  const add = (value) => {
    if (!value) return;
    if (typeof value === "string") {
      if (value.trim()) names.push(decodeEntities(value.trim()));
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) add(entry);
      return;
    }
    if (typeof value === "object") {
      if (value.name) add(value.name);
      else for (const entry of Object.values(value)) add(entry);
    }
  };
  add(item?.musicInfo);
  add(item?.artists);
  add(torrent?.artists);
  for (const entry of torrentsOf(item)) add(entry?.artists);
  return [...new Set(names)];
}

function flagValue(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function albumForLookup(candidate) {
  return {
    artist: candidate.artist,
    title: candidate.title,
    year: candidate.year,
    ...(candidate.originalYear ? { originalYear: candidate.originalYear } : {}),
    ...(candidate.editionYear ? { editionYear: candidate.editionYear } : {}),
    releaseType: candidate.releaseType,
    label: candidate.label,
    media: candidate.media,
    catalogueNumber: candidate.catalogueNumber,
    ...(candidate.upc ? { upc: candidate.upc } : {}),
    ...(candidate.contributors?.length ? { contributors: candidate.contributors } : {}),
    ...(candidate.fileNames?.length ? { fileNames: candidate.fileNames } : {}),
    ...(candidate.musicInfo ? { musicInfo: candidate.musicInfo } : {}),
    ...(candidate.fileCount ? { fileCount: candidate.fileCount } : {}),
    ...(candidate.size ? { size: candidate.size } : {}),
  };
}

export function sourceGroup(item, torrent, source) {
  const artist = String(item.artist || "").trim() || torrentsOf(item)
    .flatMap((entry) => (Array.isArray(entry.artists) ? entry.artists : []))
    .map((entry) => entry?.name)
    .filter(Boolean)
    .join(", ");
  const contributors = contributorNames(item, torrent).filter((name) => name !== artist);
  const group = {
    groupId: item.groupId ?? item.groupid ?? null,
    torrentId: torrent.torrentId ?? torrent.id ?? null,
    title: decodeEntities(String(item.groupName ?? item.groupname ?? "").trim()),
    artist: decodeEntities(artist),
    year: item.groupYear ?? null,
    releaseType: item.releaseType ?? null,
    media: torrent.media || "",
    encoding: torrent.encoding || "",
    edition: torrent.remasterTitle || "",
    label: torrent.remasterRecordLabel || "",
    catalogueNumber: torrent.remasterCatalogueNumber || "",
    ...(torrent.upc || torrent.remasterUpc ? { upc: String(torrent.upc || torrent.remasterUpc).trim() } : {}),
    editionYear: torrent.remasterYear || null,
    ...(item.tags ? { tags: item.tags } : {}),
    ...(torrent.tags ? { torrentTags: torrent.tags } : {}),
    format: "FLAC",
    uploadedAt: parseUploadTime(torrent.time),
    sourceUrl: torrent.torrentId || torrent.id
      ? `${TRACKERS[source].baseUrl}/torrents.php?torrentid=${encodeURIComponent(torrent.torrentId ?? torrent.id)}`
      : `${TRACKERS[source].baseUrl}/torrents.php?id=${encodeURIComponent(item.groupId ?? item.groupid ?? "")}`,
  };
  const stats = releaseStats({ fileCount: torrent.fileCount, size: torrent.size, fileList: torrent.fileList });
  if (stats) {
    group.fileCount = stats.count;
    group.size = stats.size;
  }
  if (contributors.length) group.contributors = contributors;
  if (torrent.snatched !== undefined && torrent.snatched !== null && Number.isFinite(Number(torrent.snatched))) {
    group.snatches = Number(torrent.snatched);
  }
  const linked = sourceStoreLinks([torrent.description, item.wikiBody, item.bbBody, item.wikiBBcode].filter((value) => typeof value === "string").join("\n"));
  if (linked.length) group.storeLinks = [...new Set([...(group.storeLinks || []), ...linked])];
  if (flagValue(torrent.reported)) group.reported = true;
  if (flagValue(torrent.canBeTrumped) || flagValue(torrent.trumpable)) group.trumpable = true;
  const description = [torrent.description, item.wikiBody, item.bbBody].filter((value) => typeof value === "string").join("\n");
  if (description) {
    group.description = description;
    const links = sourceStoreLinks(description);
    if (links.length) group.storeLinks = links;
  }
  return group;
}

export async function loadSourceDetails(client, candidate, signal) {
  if (!candidate.groupId) return candidate;
  let response;
  try {
    response = await client.request({ action: "torrentgroup", id: candidate.groupId }, signal, { allowNotFound: true });
  } catch (error) {
    if (error.name === "AbortError" || signal?.aborted || error.auth) throw error;
    return candidate;
  }
  const group = response?.group || {};
  const torrents = Array.isArray(response?.torrents) ? response.torrents : [];
  const torrent = torrents.find((entry) => String(entry.id ?? entry.torrentId) === String(candidate.torrentId)) || {};
  const details = sourceGroup(
    { ...group, groupId: candidate.groupId, groupName: candidate.title, artist: candidate.artist, groupYear: candidate.year, releaseType: candidate.releaseType || group.releaseType, torrents },
    { ...torrent, torrentId: candidate.torrentId },
    client.tracker.id,
  );
  const merged = { ...candidate };
  if (details.contributors?.length) {
    merged.contributors = [...new Set([...(candidate.contributors || []), ...details.contributors])].filter((name) => name !== candidate.artist);
  }
  if (details.snatches !== undefined) merged.snatches = details.snatches;
  if (details.storeLinks?.length) merged.storeLinks = [...new Set([...(merged.storeLinks || []), ...details.storeLinks])];
  if (details.reported) merged.reported = true;
  if (details.trumpable) merged.trumpable = true;
  if (details.description) {
    merged.description = details.description;
    if (details.storeLinks?.length) merged.storeLinks = details.storeLinks;
  }
  if (!merged.label && details.label) merged.label = details.label;
  if (!merged.catalogueNumber && details.catalogueNumber) merged.catalogueNumber = details.catalogueNumber;
  if (!merged.label && group.recordLabel) merged.label = decodeEntities(String(group.recordLabel));
  if (!merged.catalogueNumber && group.catalogueNumber) merged.catalogueNumber = String(group.catalogueNumber);
  if (!merged.releaseType && details.releaseType) merged.releaseType = details.releaseType;
  if (details.fileCount) merged.fileCount = details.fileCount;
  if (details.size) merged.size = details.size;
  if (torrent.fileList) merged.fileList = torrent.fileList;
  if (torrent.filePath) merged.filePath = torrent.filePath;
  if (group.tags) merged.tags = group.tags;
  if (torrent.tags) merged.torrentTags = torrent.tags;
  if (!merged.edition && torrent.remasterTitle) merged.edition = torrent.remasterTitle;
  if (!merged.encoding && torrent.encoding) merged.encoding = torrent.encoding;
  if (!merged.media && torrent.media) merged.media = torrent.media;
  if (!merged.editionYear && torrent.remasterYear) merged.editionYear = torrent.remasterYear;
  const fileNames = distinctiveTrackNames(torrent.fileList);
  if (fileNames.length) merged.fileNames = fileNames;
  if (group.musicInfo) merged.musicInfo = group.musicInfo;
  return merged;
}

export function sourceTorrentPaths(filePath, fileList) {
  const folder = String(filePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return parseTorrentFileList(fileList).map((name) => {
    const file = String(name).replace(/\\/g, "/").replace(/^\/+/, "");
    return folder ? `${folder}/${file}` : file;
  });
}

function releaseTypeLabel(group) {
  const text = String(group?.releaseType ?? group?.recordType ?? "").trim().toLowerCase();
  if (text === "5" || text === "ep" || text === "e.p" || text === "e.p.") return "EP";
  if (text === "9" || text === "single") return "Single";
  if (text === "1" || text === "album") return "Album";
  if (text) return String(group.releaseType ?? group.recordType);
  return "Album";
}

function formatStats(stats) {
  if (!stats) return "";
  return `${stats.count} tracks, ${stats.size} bytes`;
}

export function releaseTypeReviewReason(candidate, match, targetName) {
  const group = match?.group || {};
  const title = decodeEntities(String(group.title || ""));
  const type = releaseTypeLabel(group);
  let reason = `${targetName} has ${title} by the same artist typed as ${type}. Check whether it is the same release.`;
  const sourceStats = releaseStats(candidate);
  const destStats = releaseStats(group)
    || (Array.isArray(group.editions) ? group.editions.map((edition) => releaseStats(edition)).find(Boolean) : null);
  const sourceText = formatStats(sourceStats);
  const destText = formatStats(destStats);
  if (sourceText && destText) reason += ` Source: ${sourceText}. Destination: ${destText}.`;
  else if (sourceText) reason += ` Source: ${sourceText}.`;
  else if (destText) reason += ` Destination: ${destText}.`;
  return reason;
}

export function comparePathReview(candidate, destinationName) {
  const longest = longestPath(sourceTorrentPaths(candidate?.filePath, candidate?.fileList));
  if (longest.length <= PATH_LIMIT) return null;
  return {
    reason: `The longest path is ${longest.length} characters; ${destinationName} allows 180. Rename the folder or files before uploading.`,
    longestPath: longest.path,
    longestLength: longest.length,
  };
}

export function comparePathUnverifiedReason(problem) {
  if (!problem) return "";
  return `${problem.reason} ${problem.longestPath}`;
}

export async function addTrustChecks(item, { targetClient, target, config, signal }) {
  const destination = target === "redacted" || target === "orpheus";
  const blocked = destination && (
    comparisonRestriction(item, target).blocked
    || item.generatedContent?.matched
    || blocklistMatches(item).length > 0
  );
  if (destination && !blocked) {
    if (item.artist && !/^various( artists)?$/i.test(item.artist)) {
      try {
        const releases = await targetClient.artistReleases(item.artist, signal);
        item.artistHistory = summarizeArtistHistory(releases.groups, item, releases.found);
      } catch (error) {
        if (error.name === "AbortError" || signal?.aborted) throw error;
      }
    }
    try {
      item.openRequests = await findOpenRequests(targetClient, item, signal);
    } catch (error) {
      if (error.name === "AbortError" || signal?.aborted) throw error;
      if (error.auth) throw error;
      item.openRequests = [];
    }
  }
  if (needsCatalogueCheck(item)) {
    item.catalogue = await checkCatalogue(item, {
      discogsToken: String(config.keys?.discogs || "").trim(),
      signal,
    });
  }
  return item;
}

function hasFlac(formats) {
  return Array.isArray(formats) && formats.some((format) => String(format).trim().toUpperCase() === "FLAC");
}

function targetEditionText(torrent) {
  const media = String(torrent?.media || "").trim();
  const format = String(torrent?.format || "").trim();
  const tail = [torrent?.remasterYear, torrent?.remasterRecordLabel, torrent?.remasterCatalogueNumber]
    .filter((part) => part !== null && part !== undefined && String(part).trim() !== "")
    .join(" ");
  return [media, format, tail].filter(Boolean).join(" / ");
}

function validGroupId(value) {
  if (typeof value === "boolean" || value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function groupHasSourceMedia(group, media) {
  const wanted = basicNormalize(media);
  if (!wanted) return false;
  const torrents = Array.isArray(group?.torrents) ? group.torrents : [];
  if (torrents.some((torrent) => basicNormalize(torrent?.media) === wanted)) return true;
  const editions = Array.isArray(group?.editions) ? group.editions : [];
  return editions.some((edition) => basicNormalize(edition?.media) === wanted);
}

function placedFromGroup(candidate, group, targetName) {
  const torrents = Array.isArray(group.torrents) ? group.torrents : null;
  const formats = Array.isArray(group.formats) ? group.formats : null;
  if (torrents) {
    const flac = torrents.filter((torrent) => String(torrent.format || "").trim().toUpperCase() === "FLAC");
    const sourceMedia = basicNormalize(candidate?.media);
    const sameMedia = (torrent) => Boolean(sourceMedia) && basicNormalize(torrent.media) === sourceMedia;
    const flacInSource = Boolean(sourceMedia) && flac.some(sameMedia);
    const hasSourceMedia = Boolean(sourceMedia) && (torrents.some(sameMedia) || groupHasSourceMedia(group, candidate?.media));
    const flacMediaKnown = flac.every((torrent) => basicNormalize(torrent.media));
    const sameMediaFlac = flac.filter(sameMedia);
    const sourceSlot = torrentSlot(candidate);
    const openSlot = Boolean(sourceSlot) && sameMediaFlac.length > 0 && sameMediaFlac.every((torrent) => torrentSlot(torrent) && !slotsConflict(candidate, torrent));
    if (flac.length && (flacInSource || !sourceMedia || !flacMediaKnown) && !openSlot) return { bucket: "present" };
    if ((hasSourceMedia && !openSlot) || !flac.length) {
      return {
        bucket: "missing-flac",
        fields: {
          destination: "missing-flac",
          targetUrl: group.url || null,
          targetFormats: formats || [...new Set(torrents.map((torrent) => String(torrent.format || "").trim()).filter(Boolean))],
          targetTitle: decodeEntities(group.title || ""),
        },
      };
    }
    const targetGroupId = validGroupId(group.groupId);
    if (!targetGroupId) {
      return {
        bucket: "unverified",
        fields: {
          reason: `${targetName} has FLAC in another media, but did not provide a group id.`,
          targetUrl: group.url || null,
        },
      };
    }
    return {
      bucket: "add-format",
      fields: {
        destination: "add-format",
        targetUrl: group.url || null,
        targetGroupId,
        targetTitle: decodeEntities(group.title || ""),
        targetEditions: torrents.map(targetEditionText).filter(Boolean),
      },
    };
  }
  if (formats === null || formats.length === 0) {
    return {
      bucket: "unverified",
      fields: {
        reason: `${targetName} did not list the formats for the matching release.`,
        targetUrl: group.url || null,
      },
    };
  }
  if (hasFlac(formats)) return { bucket: "present" };
  return {
    bucket: "missing-flac",
    fields: {
      destination: "missing-flac",
      targetUrl: group.url || null,
      targetFormats: formats,
      targetTitle: decodeEntities(group.title || ""),
    },
  };
}

function withDestinationRules(candidate, group, placed, targetName) {
  if (!placed) return placed;
  const reason = destinationRuleBlock(candidate, group, placed);
  if (!reason) return placed;
  return {
    bucket: "unverified",
    fields: {
      reason,
      targetUrl: group?.url || placed.fields?.targetUrl || null,
    },
  };
}

export function mqaUnverifiedReason(candidate, match, targetName) {
  if (match?.matched || match?.differentMedia) {
    const placed = destinationRelease(candidate, match, targetName);
    if (placed?.bucket === "unverified" && /Rule 2\.13/.test(String(placed.fields?.reason || ""))) {
      return placed.fields.reason;
    }
  }
  return MQA_REVIEW;
}

export function destinationRelease(candidate, match, targetName) {
  const group = match?.group || {};
  if (match?.differentMedia && !match?.matched) {
    if (groupHasSourceMedia(group, candidate?.media)) return withDestinationRules(candidate, group, placedFromGroup(candidate, group, targetName), targetName);
    const targetGroupId = validGroupId(group.groupId);
    if (!targetGroupId) {
      return {
        bucket: "unverified",
        fields: {
          reason: `${targetName} has this release by the same artist and label in ${match.differentMedia}, but did not provide a group id.`,
          targetUrl: group.url || null,
        },
      };
    }
    return withDestinationRules(candidate, group, {
      bucket: "unverified",
      fields: {
        reason: `${targetName} has this release by the same artist and label in ${match.differentMedia}. If it is the same album, upload it with Add Format into group ${targetGroupId}, not as a new group.`,
        targetUrl: group.url || null,
        targetGroupId,
      },
    }, targetName);
  }
  if (!match?.matched) return null;
  return withDestinationRules(candidate, group, placedFromGroup(candidate, group, targetName), targetName);
}

async function runComparison(job, config) {
  const signal = job.controller.signal;
  const { options } = job;
  while (hasPendingJobs()) {
    job.message = "Waiting for the discovery search to finish…";
    await sleep(1500, signal);
  }
  if (signal.aborted) throw abortError();
  job.status = "running";
  log(`[compare ${shortId(job.id)}] Loading FLAC releases from ${TRACKERS[options.source].name}.`);

  const sourceClient = new GazelleClient(options.source, config.keys[options.source]);
  const targetClient = new GazelleClient(options.target, config.keys[options.target]);
  const cutoff = options.excludeAmount > 0
    ? Date.now() - options.excludeAmount * UNITS[options.excludeUnit] * 24 * 60 * 60 * 1000
    : null;
  const seen = new Set();
  const candidates = [];
  const filterByYear = Boolean(options.yearFrom || options.yearTo);
  const maxPages = cutoff === null && !filterByYear ? 20 : 40;

  const checkedBefore = await readCheckedGroups();
  const previouslyChecked = new Set(checkedBefore[comparisonPair(options.source, options.target)] || []);
  const artistNames = splitArtistNames(options.artist);
  const multipleArtists = artistNames.length > 1;
  const artistQueries = (artistNames.length ? artistNames : [""]).map((artist) => ({
    artist,
    page: 1,
    done: false,
    seen: new Set(),
    pending: [],
    index: 0,
  }));

  const consider = (query, item) => {
    const groupId = String(item.groupId ?? item.groupid ?? "");
    const key = groupId || `${item.artist}\u0000${item.groupName}`;
    if (query.seen.has(key)) return false;
    query.seen.add(key);
    if (seen.has(key)) return false;
    seen.add(key);
    if (previouslyChecked.has(key)) {
      job.skippedPrevious += 1;
      return false;
    }
    if (filterByYear && !yearInRange({ year: item.groupYear }, options.yearFrom, options.yearTo)) {
      job.skippedYear += 1;
      return false;
    }
    if (!compareReleaseTypeAllowed(item, options.recordTypes)) return false;
    const choice = chooseFlacTorrent(item, { media: options.media, cutoff });
    if (!choice.torrent) {
      if (choice.recent) job.skippedRecent += 1;
      if (choice.unknownTime) job.skippedUnknownTime += 1;
      return false;
    }
    const group = sourceGroup(item, choice.torrent, options.source);
    if (!group.title || !group.torrentId) return false;
    candidates.push(group);
    return true;
  };

  const loadPage = async (query) => {
    if (signal.aborted) throw abortError();
    job.message = query.artist && multipleArtists
      ? `Loading FLAC releases by ${query.artist} from ${TRACKERS[options.source].name}…`
      : `Loading FLAC releases from ${TRACKERS[options.source].name}…`;
    const params = {
      action: "browse",
      format: "FLAC",
      order_by: "random",
      order_way: "desc",
      group_results: 1,
      page: query.page,
    };
    if (query.artist) params.artistname = query.artist;
    if (options.media) params.media = options.media;
    const response = await sourceClient.request(params, signal);
    const results = Array.isArray(response?.results) ? response.results : [];
    const seenBefore = query.seen.size;
    query.pending = results;
    query.index = 0;
    query.page += 1;
    query.pageEmpty = !results.length;
    query.seenBefore = seenBefore;
  };

  const finishPageIfRepeated = (query) => {
    if (query.pageEmpty || query.seen.size === query.seenBefore || query.page > maxPages) query.done = true;
  };

  // Random browse results can report a single page even when later pages return more releases.
  // Several artists take turns adding one release, so each artist can contribute.
  while (candidates.length < options.count && artistQueries.some((query) => !query.done || query.index < query.pending.length)) {
    for (const query of artistQueries) {
      if (candidates.length >= options.count) break;
      if (query.index >= query.pending.length) {
        if (query.done) continue;
        await loadPage(query);
      }
      let added = false;
      while (query.index < query.pending.length && candidates.length < options.count) {
        const item = query.pending[query.index];
        query.index += 1;
        if (consider(query, item)) {
          added = true;
          if (multipleArtists) break;
        }
      }
      if (query.index >= query.pending.length) finishPageIfRepeated(query);
      if (!multipleArtists && added) break;
    }
  }

  log(`[compare ${shortId(job.id)}] Found ${count(candidates.length, "eligible FLAC release")} on ${TRACKERS[options.source].name}. Checking them on ${TRACKERS[options.target].name}.`);

  // Read the destination tracker again so a release uploaded since an earlier lookup is found.
  // Lookups made during this comparison are reused for later releases by the same artist.
  targetClient.cache.clear();

  ensureBlocklistFile();

  for (const sourceCandidate of candidates) {
    if (signal.aborted) throw abortError();
    while (hasPendingJobs()) {
      job.message = "Waiting for the discovery search to finish…";
      await sleep(1500, signal);
    }
    job.message = `Checking ${job.checked + 1} of ${candidates.length} on ${TRACKERS[options.target].name}: ${sourceCandidate.artist} – ${sourceCandidate.title}`;
    const candidate = await loadSourceDetails(sourceClient, sourceCandidate, signal);
    const sourceRules = compareSourceRules(candidate);
    if (sourceRules.warn.length) candidate.ruleWarnings = sourceRules.warn;
    const mqaOnly = sourceRules.block.length === 1 && sourceRules.block[0] === MQA_REVIEW;
    if (sourceRules.block.length && !mqaOnly) {
      job.unverified.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        reason: sourceRules.block.join(" "),
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
      job.checked += 1;
      job.checkedGroups.push(groupKey(candidate));
      await rememberCheckedGroups(job);
      await saveLatest(job);
      continue;
    }
    const pathProblem = comparePathReview(candidate, TRACKERS[options.target].name);
    if (pathProblem) {
      job.unverified.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        reason: [mqaOnly ? MQA_REVIEW : "", comparePathUnverifiedReason(pathProblem)].filter(Boolean).join(" "),
        longestPath: pathProblem.longestPath,
        longestLength: pathProblem.longestLength,
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
      job.checked += 1;
      job.checkedGroups.push(groupKey(candidate));
      await rememberCheckedGroups(job);
      await saveLatest(job);
      continue;
    }
    const album = albumForLookup(candidate);
    let match;
    let trace;
    try {
      const lookedUp = await lookupAlbumWithTrace(targetClient, album, options.threshold, signal);
      match = lookedUp.match;
      trace = lookedUp.trace;
    } catch (error) {
      if (error.name === "AbortError" || signal.aborted) throw error;
      if (error.auth) throw error;
      job.unverified.push({ ...candidate, reason: [mqaOnly ? MQA_REVIEW : "", error.message].filter(Boolean).join(" ") });
      job.checked += 1;
      job.checkedGroups.push(groupKey(candidate));
      await rememberCheckedGroups(job);
      await saveLatest(job);
      continue;
    }

    if (mqaOnly) {
      job.unverified.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        reason: mqaUnverifiedReason(candidate, match, TRACKERS[options.target].name),
        targetUrl: match?.group?.url || null,
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
      job.checked += 1;
      job.checkedGroups.push(groupKey(candidate));
      await rememberCheckedGroups(job);
      await saveLatest(job);
      continue;
    }

    const check = {
      status: match?.matched ? "found" : "missing",
      titleScore: match?.titleScore ?? null,
      artistScore: match?.artistScore ?? null,
    };
    if (!match?.matched && match?.releaseTypeReview) {
      job.unverified.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        review: true,
        titleScore: match.titleScore ?? null,
        artistScore: match.artistScore ?? null,
        evidence: Array.isArray(match.evidence) ? match.evidence : [],
        reason: releaseTypeReviewReason(candidate, match, TRACKERS[options.target].name),
        targetUrl: match.group?.url || null,
        targetTitle: decodeEntities(match.group?.title || ""),
        targetGroupId: match.group?.groupId ?? null,
        trace: traceForResult("review", trace),
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
    } else if (!match?.matched && match?.review) {
      job.possibleDuplicates.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        review: true,
        dupeUncertain: true,
        titleScore: match.titleScore ?? null,
        artistScore: match.artistScore ?? null,
        evidence: Array.isArray(match.evidence) ? match.evidence : [],
        reason: `Possible duplicate on ${TRACKERS[options.target].name}.`,
        targetUrl: match.group?.url || null,
        targetTitle: decodeEntities(match.group?.title || ""),
        targetGroupId: match.group?.groupId ?? null,
        trace: traceForResult("review", trace),
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
    } else if (!match?.matched && match?.differentMedia) {
      const placed = destinationRelease(candidate, match, TRACKERS[options.target].name);
      if (placed.bucket === "present") {
        job.present += 1;
      } else if (placed.bucket === "unverified") {
        job.unverified.push(await addTrustChecks(await withGeneratedContent({
          ...candidate,
          ...placed.fields,
        }, options.target, signal), { targetClient, target: options.target, config, signal }));
      } else {
        job.results.push(await addTrustChecks(await withGeneratedContent({
          ...candidate,
          ...placed.fields,
          trace: traceForResult(placed.fields.destination, trace),
        }, options.target, signal), { targetClient, target: options.target, config, signal }));
      }
    } else if (isUncertainCheck(check, album, options.threshold)) {
      job.unverified.push(await addTrustChecks(await withGeneratedContent({
        ...candidate,
        reason: `The closest match on ${TRACKERS[options.target].name} is near the fuzzy match threshold.`,
        targetUrl: match?.group?.url || null,
      }, options.target, signal), { targetClient, target: options.target, config, signal }));
    } else if (!match?.matched) {
      job.results.push(await addTrustChecks(await withGeneratedContent({ ...candidate, destination: "missing", targetUrl: null, targetFormats: [], trace: traceForResult("missing", trace) }, options.target, signal), { targetClient, target: options.target, config, signal }));
    } else {
      const placed = destinationRelease(candidate, match, TRACKERS[options.target].name);
      if (placed.bucket === "present") {
        job.present += 1;
      } else if (placed.bucket === "unverified") {
        job.unverified.push(await addTrustChecks(await withGeneratedContent({
          ...candidate,
          ...placed.fields,
        }, options.target, signal), { targetClient, target: options.target, config, signal }));
      } else {
        job.results.push(await addTrustChecks(await withGeneratedContent({
          ...candidate,
          ...placed.fields,
          trace: traceForResult(placed.fields.destination, trace),
        }, options.target, signal), { targetClient, target: options.target, config, signal }));
      }
    }
    job.checked += 1;
    job.checkedGroups.push(groupKey(candidate));
    await rememberCheckedGroups(job);
    await saveLatest(job);
  }

  if (signal.aborted) throw abortError();
  job.status = "done";
  job.finishedAt = Date.now();
  const found = job.results.length;
  job.message = `Checked ${job.checked} FLAC ${job.checked === 1 ? "release" : "releases"} from ${TRACKERS[options.source].name}. ${found} ${found === 1 ? "has" : "have"} no FLAC on ${TRACKERS[options.target].name}.`;
  if (job.checked < options.count) {
    job.message += ` ${job.checked === 0 ? "No" : `Only ${job.checked}`} eligible FLAC ${job.checked === 1 ? "release was" : "releases were"} found among the source releases read for these options.`;
  }
}