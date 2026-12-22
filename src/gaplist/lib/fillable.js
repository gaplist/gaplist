import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient } from "./gazelle.js";
import { stripCreditedPrefix } from "./match.js";
import { formatBounty, matchingRequests, requestFillCheck, requestNeedText } from "./trust-checks.js";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { log, logError, shortId, duration, count } from "./log.js";

export const DEFAULT_DAYS = 90;
export const DEFAULT_MAX_API_CALLS = 300;
const PAGE_SIZE = 500;
const SAVE_EVERY_MS = 5000;
const REQUEST_CACHE_MS = 24 * 60 * 60 * 1000;
const READ_ACTIONS = new Set(["index", "user_torrents", "torrentgroup", "requests", "request"]);

const jobs = new Map();
const runs = new Map();
const hooksByJob = new Map();
let activeId = null;
let starting = false;
let importedLatest = false;
let writeQueue = Promise.resolve();
let saveTimer = null;
let pendingJob = null;
let pendingCache = null;
let liveCache = null;

function dataDir() {
  return process.env.GAPLIST_DATA ? path.resolve(process.env.GAPLIST_DATA) : DATA_DIR;
}

function scanFile() {
  return path.join(dataDir(), "fillable-scan.json");
}

function cacheFile() {
  return path.join(dataDir(), "fillable-cache.json");
}

function abortError() {
  const error = new Error("Fillable search stopped.");
  error.name = "AbortError";
  return error;
}

function isRetryableFillableError(error) {
  if (!error || error.cap || error.name === "AbortError") return false;
  const status = Number(error.status ?? error.statusCode);
  if (status === 429) return true;
  if (error.name === "TimeoutError" || error.cause?.name === "TimeoutError") return true;
  if (/TIMEOUT/i.test(String(error.cause?.code || ""))) return true;
  return /too many requests|rate limit|timed out|\btimeout\b/i.test(String(error.message || ""));
}

function text(value) {
  return String(value ?? "").trim();
}

function torrentIdOf(torrent) {
  return torrent?.id ?? torrent?.torrentId ?? null;
}

function groupIdOf(upload, group) {
  return upload?.groupId ?? upload?.groupID ?? group?.id ?? null;
}

function artistNames(group, upload) {
  const names = [];
  for (const artist of Array.isArray(group?.musicInfo?.artists) ? group.musicInfo.artists : []) {
    if (artist?.name) names.push(text(artist.name));
  }
  if (names.length) return names;
  const fallback = text(upload?.artistName || upload?.artist);
  return fallback ? [fallback] : [];
}

function artistOf(group, upload) {
  const names = artistNames(group, upload);
  return names.length ? names.join(", ") : "Unknown artist";
}

function titleOf(group, upload) {
  return text(group?.name || upload?.name || upload?.groupName || "");
}

function parseTime(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.startsWith("0000-00-00")) return null;
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
  const stamped = /Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const time = Date.parse(stamped);
  return Number.isFinite(time) ? time : null;
}

function editionText(torrent, group) {
  const year = Number(torrent?.remasterYear) > 0 ? torrent.remasterYear : group?.year;
  return [
    torrent?.media,
    torrent?.format,
    torrent?.encoding,
    year,
    torrent?.remasterRecordLabel || group?.recordLabel,
    torrent?.remasterCatalogueNumber || group?.catalogueNumber,
    torrent?.remasterTitle,
  ].filter(Boolean).join(" · ");
}

function requestUrl(requestId) {
  return `https://redacted.sh/requests.php?action=view&id=${encodeURIComponent(requestId)}`;
}

function torrentPermalink(torrentId) {
  return `https://redacted.sh/torrents.php?torrentid=${encodeURIComponent(torrentId)}`;
}

function requestFilled(request) {
  return request?.isFilled === true || request?.isFilled === 1 || request?.isFilled === "1";
}

function requestIdOf(request) {
  return request?.requestId ?? request?.id ?? request?.requestID ?? null;
}

function unfilledMusic(request) {
  if (requestFilled(request)) return false;
  if (request?.categoryId != null && Number(request.categoryId) !== 1) return false;
  return requestIdOf(request) != null && requestIdOf(request) !== "";
}

function clampDays(value) {
  if (value == null || value === "") return DEFAULT_DAYS;
  if (value === 0 || value === "0") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return DEFAULT_DAYS;
  return Math.round(number);
}

function isMissingGroup(error) {
  return /bad id|not found|does not exist|unknown group|no such torrent/i.test(String(error?.message || ""));
}

function requestHasFillFields(request) {
  return Array.isArray(request?.formatList)
    || Array.isArray(request?.bitrateList)
    || Array.isArray(request?.mediaList)
    || request?.needLog != null
    || request?.needCue != null
    || Boolean(request?.logCue);
}

function torrentsOf(response) {
  if (Array.isArray(response?.torrents)) return response.torrents;
  if (Array.isArray(response?.torrent)) return response.torrent;
  if (response?.torrent && typeof response.torrent === "object" && (response.torrent.id != null || response.torrent.torrentId != null)) {
    return [response.torrent];
  }
  return [];
}

async function searchRequests(client, search, signal) {
  const results = [];
  let page = 1;
  let pages = 1;
  do {
    const response = await limitedRequest(client, {
      action: "requests",
      search,
      show_filled: "false",
      page,
    }, signal);
    if (!response) return null;
    const batch = Array.isArray(response.results) ? response.results : [];
    results.push(...batch);
    pages = Math.max(1, Number(response.pages) || 1);
    if (!batch.length) break;
    page += 1;
  } while (page <= pages);
  return { results };
}

function rememberRow(list, row) {
  if (list.some((item) => String(item.requestId) === String(row.requestId) && String(item.torrentId) === String(row.torrentId))) return;
  list.push(row);
}

function clampCalls(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_API_CALLS;
  return Math.round(number);
}

function readOnlyClient(client, job) {
  const inner = client.request.bind(client);
  return {
    tracker: client.tracker,
    async request(params, signal) {
      if (!READ_ACTIONS.has(String(params?.action || ""))) {
        throw new Error(`Fillable search is read-only and cannot call ${params?.action}.`);
      }
      if (signal?.aborted) throw abortError();
      if (job.apiCalls >= job.maxApiCalls) {
        job.capped = true;
        const error = new Error("API call cap reached.");
        error.cap = true;
        throw error;
      }
      job.apiCalls += 1;
      return inner(params, signal);
    },
  };
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, file);
}

function saveJob(job) {
  const copy = { ...job };
  delete copy.controller;
  writeQueue = writeQueue.then(() => writeJson(scanFile(), copy)).catch((error) => {
    logError(`Could not save the fillable search: ${error.message}`);
  });
  return writeQueue;
}

function scheduleSave(job, cache) {
  if (job) pendingJob = job;
  if (cache) pendingCache = cache;
  if (saveTimer) return writeQueue;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSaves().catch((error) => logError(`Could not save the fillable search: ${error.message}`));
  }, SAVE_EVERY_MS);
  return writeQueue;
}

async function flushSaves(job = null, cache = null) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const nextCache = cache || pendingCache;
  const nextJob = job || pendingJob;
  pendingCache = null;
  pendingJob = null;
  if (nextCache) await writeJson(cacheFile(), nextCache);
  if (nextJob) await saveJob(nextJob);
  await writeQueue;
}

async function readCache() {
  const saved = await readJson(cacheFile(), null);
  if (!saved || typeof saved !== "object") return { groups: {} };
  if (!saved.groups || typeof saved.groups !== "object") saved.groups = {};
  return saved;
}

async function limitedRequest(client, params, signal) {
  try {
    return await client.request(params, signal);
  } catch (error) {
    if (error?.cap) return null;
    throw error;
  }
}

function cacheFresh(entry) {
  return entry && Number(entry.checkedAt) > 0 && Date.now() - Number(entry.checkedAt) < REQUEST_CACHE_MS;
}

function mergeRequests(lists) {
  const seen = new Set();
  const merged = [];
  for (const request of lists.flat()) {
    if (!unfilledMusic(request)) continue;
    const id = String(requestIdOf(request));
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(request);
  }
  return merged;
}

function linkedRequests(requests, groupId) {
  return (Array.isArray(requests) ? requests : []).filter((request) => {
    const linked = request?.groupId ?? request?.groupID;
    return Number(linked) > 0 && String(linked) === String(groupId);
  });
}

async function hydrateRequest(client, request, signal) {
  if (requestHasFillFields(request)) return request;
  const id = requestIdOf(request);
  if (id == null || id === "") return null;
  try {
    const full = await limitedRequest(client, { action: "request", id }, signal);
    if (!full) return undefined;
    return { ...request, ...full, requestId: requestIdOf(full) ?? id };
  } catch (error) {
    if (error?.cap || error?.name === "AbortError") throw error;
    return null;
  }
}

async function requestsForGroup(job, client, cache, group, upload, groupResponse, signal) {
  const groupId = String(group?.id || groupIdOf(upload));
  const cached = cache.groups[groupId];
  if (cacheFresh(cached) && Array.isArray(cached.requests)) return cached.requests;

  const linked = [];
  if (Array.isArray(groupResponse?.requests)) {
    for (const request of groupResponse.requests) {
      const linkedId = request?.groupId ?? request?.groupID;
      if (!(linkedId == null || Number(linkedId) === 0 || String(linkedId) === String(groupId))) continue;
      const hydrated = await hydrateRequest(client, request, signal);
      if (hydrated === undefined) return null;
      if (hydrated) linked.push(hydrated);
    }
  }

  const names = artistNames(group, upload);
  const artist = names[0] || artistOf(group, upload);
  const title = stripCreditedPrefix(titleOf(group, upload), names.length ? names : [artist]);
  const search = [artist, title].filter(Boolean).join(" ");
  const found = await searchRequests(client, search, signal);
  if (!found) return null;
  linked.push(...linkedRequests(found.results, groupId));
  const item = {
    artist,
    title: titleOf(group, upload),
    year: group?.year ?? null,
    contributors: names.slice(1),
    musicInfo: group?.musicInfo,
  };
  const matchedIds = new Set(matchingRequests(item, found.results, client.tracker?.baseUrl || "https://redacted.sh").map((entry) => String(entry.requestId)));
  const matched = [];
  for (const request of found.results.filter((entry) => matchedIds.has(String(requestIdOf(entry))))) {
    const hydrated = await hydrateRequest(client, request, signal);
    if (hydrated === undefined) return null;
    if (hydrated) matched.push(hydrated);
  }
  const requests = mergeRequests([linked, matched]);
  cache.groups[groupId] = { checkedAt: Date.now(), requests };
  scheduleSave(job, cache);
  return requests;
}

function presentMatch(request, torrent, group, upload, check) {
  const requestId = requestIdOf(request);
  const torrentId = torrentIdOf(torrent);
  const need = requestNeedText(request);
  return {
    requestId,
    title: request.title,
    bounty: Number(request.bounty ?? request.totalBounty) || 0,
    bountyText: formatBounty(request.bounty ?? request.totalBounty),
    need,
    requestUrl: requestUrl(requestId),
    torrentId,
    permalink: torrentPermalink(torrentId),
    edition: editionText(torrent, group),
    artist: artistOf(group, upload),
    groupTitle: titleOf(group, upload),
    groupId: group?.id || groupIdOf(upload),
    fills: check.fills,
    reasons: check.reasons,
    missing: check.reasons[0] || "",
  };
}

function withinDays(upload, torrent, days) {
  if (!days) return true;
  const time = parseTime(torrent?.time || upload?.time || upload?.uploadedAt);
  if (time == null) return true;
  return Date.now() - time <= days * 24 * 60 * 60 * 1000;
}

async function listUploads(job, client, signal) {
  if (job.listing.uploadsDone) return;
  if (!job.userId) {
    const index = await limitedRequest(client, { action: "index" }, signal);
    if (!index) return;
    const userId = index.id ?? index.userId ?? index.userid;
    if (!userId) throw new Error("Redacted did not return the current user.");
    job.userId = userId;
  }
  let offset = job.listing.offset || 0;
  const savedTotal = job.listing.total;
  let total = savedTotal == null || savedTotal === "" || !Number.isFinite(Number(savedTotal))
    ? Infinity
    : Number(savedTotal);
  while (offset < total) {
    if (signal.aborted) throw abortError();
    const response = await limitedRequest(client, {
      action: "user_torrents",
      id: job.userId,
      userid: job.userId,
      type: "uploaded",
      limit: PAGE_SIZE,
      offset,
    }, signal);
    if (!response) return;
    const page = Array.isArray(response.uploaded) ? response.uploaded : [];
    job.uploads.push(...page);
    const reported = Number(response.total);
    total = Number.isFinite(reported) ? reported : offset + page.length;
    job.listing.total = total;
    job.listing.offset = offset + PAGE_SIZE;
    job.message = `Listed ${job.uploads.length} uploads.`;
    scheduleSave(job);
    if (!page.length || page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  job.listing.uploadsDone = true;
}

function queueGroups(job) {
  if (job.queue.length) return;
  const seen = new Set();
  for (const upload of job.uploads) {
    const groupId = String(groupIdOf(upload) || "");
    const torrentId = String(torrentIdOf(upload) || "");
    if (!groupId || !torrentId) continue;
    if (!withinDays(upload, null, job.days) && parseTime(upload?.time || upload?.uploadedAt) != null) continue;
    let item = job.queue.find((entry) => entry.groupId === groupId);
    if (!item) {
      item = { groupId, torrentIds: [], uploads: [] };
      job.queue.push(item);
      seen.add(groupId);
    }
    if (!item.torrentIds.includes(torrentId)) {
      item.torrentIds.push(torrentId);
      item.uploads.push(upload);
    }
  }
  job.total = job.queue.length;
}

async function checkGroup(job, client, cache, item, signal) {
  job.currentGroup = { groupId: item.groupId, artist: "", title: `Group ${item.groupId}` };
  let response;
  try {
    response = await limitedRequest(client, { action: "torrentgroup", id: item.groupId }, signal);
  } catch (error) {
    if (!isMissingGroup(error)) throw error;
    return true;
  }
  if (!response) return false;
  const group = response.group || {};
  const torrents = torrentsOf(response);
  const sample = item.uploads[0];
  job.currentGroup = {
    groupId: item.groupId,
    artist: artistOf(group, sample),
    title: titleOf(group, sample),
  };
  const requests = await requestsForGroup(job, client, cache, group, sample, response, signal);
  if (!requests) return false;

  for (const upload of item.uploads) {
    const torrent = torrents.find((entry) => String(torrentIdOf(entry)) === String(torrentIdOf(upload)));
    if (!torrent) continue;
    if (!withinDays(upload, torrent, job.days)) continue;
    for (const request of requests) {
      const check = requestFillCheck(request, torrent, group, { requireAfterRequest: job.requireAfterRequest });
      const row = presentMatch(request, torrent, group, upload, check);
      if (check.fills) rememberRow(job.fillable, row);
      else if (check.reasons.length === 1) rememberRow(job.almost, row);
    }
  }
  return true;
}

async function runScan(job, config, provided) {
  const signal = job.controller.signal;
  const rawClient = provided?.redacted || new GazelleClient("redacted", config.keys.redacted);
  const client = readOnlyClient(rawClient, job);
  const cache = liveCache || await readCache();
  liveCache = cache;
  job.status = "running";
  job.message = "Listing your uploads.";
  scheduleSave(job, cache);
  await listUploads(job, client, signal);
  if (job.capped) {
    job.message = "Paused at the API limit, Resume to continue";
    job.finishedAt = Date.now();
    job.status = "interrupted";
    scheduleSave(job, cache);
    await flushSaves(job, cache);
    return;
  }
  queueGroups(job);
  job.message = `Checking ${job.total} groups.`;
  scheduleSave(job, cache);
  while (job.cursor < job.queue.length) {
    if (signal.aborted) throw abortError();
    if (job.capped) break;
    const item = job.queue[job.cursor];
    let finished = false;
    try {
      finished = await checkGroup(job, client, cache, item, signal);
    } catch (error) {
      if (!error?.cap) throw error;
      job.capped = true;
      finished = false;
    }
    if (!finished || job.capped) break;
    job.cursor += 1;
    job.checked = job.cursor;
    job.message = `Checked ${job.checked} of ${job.total} groups.`;
    scheduleSave(job, cache);
  }
  job.currentGroup = null;
  if (job.capped) {
    job.message = "Paused at the API limit, Resume to continue";
    job.status = "interrupted";
  } else {
    job.message = job.fillable.length
      ? `Finished. Checked ${count(job.checked, "group")}. Found ${job.fillable.length}.`
      : `Finished. Checked ${count(job.checked, "group")}. None of your uploads fill an open request.`;
    job.status = "done";
  }
  job.finishedAt = Date.now();
  scheduleSave(job, cache);
  await flushSaves(job, cache);
}

function finishJob(job, error) {
  if (job.status === "cancelled") return;
  if (error?.name === "AbortError") {
    job.status = "cancelled";
    job.error = null;
    job.currentGroup = null;
    job.message = "Stopped by you";
  } else if (isRetryableFillableError(error)) {
    job.status = "interrupted";
    job.error = null;
    job.currentGroup = null;
    job.message = "Redacted asked Gaplist to wait. Resume to continue.";
  } else if (error) {
    job.status = "error";
    job.error = error.message;
    job.currentGroup = null;
    job.message = error.message;
  }
  job.finishedAt = Date.now();
  flushSaves(job).catch((saveError) => logError(`Could not save the fillable search: ${saveError.message}`));
}

function publicJob(job) {
  if (!job) return null;
  const copy = { ...job };
  delete copy.controller;
  return copy;
}

async function loadLatest() {
  if (importedLatest) return;
  importedLatest = true;
  const saved = await readJson(scanFile(), null);
  if (!saved?.id || jobs.has(saved.id)) return;
  if (saved.status === "running" || saved.status === "queued") {
    saved.status = "interrupted";
    saved.message = "This fillable search stopped because Gaplist was restarted.";
    await writeJson(scanFile(), saved);
  }
  jobs.set(saved.id, {
    ...saved,
    uploads: Array.isArray(saved.uploads) ? saved.uploads : [],
    queue: Array.isArray(saved.queue) ? saved.queue : [],
    fillable: Array.isArray(saved.fillable) ? saved.fillable : [],
    almost: Array.isArray(saved.almost) ? saved.almost : [],
    listing: saved.listing || { offset: 0, total: null, uploadsDone: false },
    controller: new AbortController(),
  });
}

function trackRun(job, run) {
  runs.set(job.id, run);
  run.finally(() => {
    if (runs.get(job.id) === run) runs.delete(job.id);
  });
  return run;
}

function launch(job, config, clients) {
  log(`[fillable ${shortId(job.id)}] Started a read-only search for requests your uploads can fill.`);
  return trackRun(job, runScan(job, config, clients).catch((error) => {
    finishJob(job, error);
  }).finally(async () => {
    if (activeId === job.id && job.status !== "queued" && job.status !== "running") activeId = null;
    const id = shortId(job.id);
    const elapsed = duration(job.startedAt, job.finishedAt);
    if (job.status === "cancelled") log(`[fillable ${id}] Stopped after checking ${job.checked} of ${count(job.total, "group")} (${elapsed}).`);
    else if (job.status === "interrupted") log(`[fillable ${id}] Paused after checking ${job.checked} of ${count(job.total, "group")}. Resume to continue.`);
    else if (job.status === "error") logError(`[fillable ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
    else log(`[fillable ${id}] Checked ${count(job.checked, "group")} with ${job.apiCalls} Redacted calls, ${elapsed}.`);
    await flushSaves(job);
    if (liveCache && job.status !== "queued" && job.status !== "running") liveCache = null;
  }));
}

export async function fillableAvailable(config = null) {
  const resolved = config || await readConfig();
  return Boolean(resolved.keys?.redacted);
}

export async function latestFillableScan() {
  await loadLatest();
  if (activeId && jobs.has(activeId)) return publicJob(jobs.get(activeId));
  const memory = [...jobs.values()].sort((left, right) => right.startedAt - left.startedAt)[0];
  if (memory) return publicJob(memory);
  const saved = await readJson(scanFile(), null);
  return saved?.id ? publicJob(saved) : null;
}

export async function getFillableScan(id) {
  await loadLatest();
  if (jobs.has(id)) return publicJob(jobs.get(id));
  const saved = await readJson(scanFile(), null);
  return saved?.id === id ? publicJob(saved) : null;
}

export async function waitForFillableScan(id) {
  const run = runs.get(id);
  if (run) await run.catch(() => undefined);
  await flushSaves().catch(() => undefined);
  await writeQueue.catch(() => undefined);
  return getFillableScan(id);
}

export function cancelFillableScan(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.currentGroup = null;
    job.message = "Stopped by you";
    job.finishedAt = Date.now();
    flushSaves(job).catch((error) => logError(`Could not save the fillable search: ${error.message}`));
  }
  return true;
}

export async function startFillableScan(input = {}, hooks = {}) {
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A fillable search is already running.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for requests you can fill.");
    const job = {
      id: randomUUID(),
      status: "queued",
      message: "Queued.",
      error: null,
      days: clampDays(input.days),
      maxApiCalls: clampCalls(input.maxApiCalls),
      requireAfterRequest: input.requireAfterRequest !== false && input.requireAfterRequest !== "false",
      apiCalls: 0,
      capped: false,
      currentGroup: null,
      checked: 0,
      total: 0,
      cursor: 0,
      userId: null,
      uploads: [],
      queue: [],
      fillable: [],
      almost: [],
      listing: { offset: 0, total: null, uploadsDone: false },
      startedAt: Date.now(),
      finishedAt: null,
      controller: new AbortController(),
    };
    jobs.set(job.id, job);
    hooksByJob.set(job.id, hooks);
    importedLatest = true;
    activeId = job.id;
    await saveJob(job);
    launch(job, config, hooks.clients);
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export async function resumeFillableScan(id, hooks = {}) {
  await loadLatest();
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A fillable search is already running.");
  }
  const job = jobs.get(id);
  if (!job) throw new Error("That fillable search was not found.");
  if (!["cancelled", "interrupted", "error"].includes(job.status)) {
    throw new Error("That fillable search cannot be resumed.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for requests you can fill.");
    job.status = "queued";
    job.error = null;
    job.capped = false;
    job.apiCalls = 0;
    job.message = "Resuming.";
    job.finishedAt = null;
    job.controller = new AbortController();
    if (!job.listing) job.listing = { offset: 0, total: null, uploadsDone: false };
    hooksByJob.set(job.id, hooks);
    activeId = job.id;
    log(`[fillable ${shortId(job.id)}] Resumed after checking ${job.checked} of ${count(job.total, "group")}.`);
    await saveJob(job);
    launch(job, config, hooks.clients);
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export function resetFillableState() {
  jobs.clear();
  runs.clear();
  hooksByJob.clear();
  activeId = null;
  starting = false;
  importedLatest = false;
  writeQueue = Promise.resolve();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  pendingJob = null;
  pendingCache = null;
  liveCache = null;
}
