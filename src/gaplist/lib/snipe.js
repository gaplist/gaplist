import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient } from "./gazelle.js";
import { artistSimilarity, decodeEntities, normalizeArtist, normalizeTitle, stripCreditedPrefix, titleSimilarity } from "./match.js";
import { formatBounty, requestFillCheck, requestNeedText } from "./trust-checks.js";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { log, logError, shortId, duration, count } from "./log.js";

export const DEFAULT_GRACE_HOURS = 24;
export const DEFAULT_MAX_API_CALLS = 400;
export const DEFAULT_REQUESTS_TO_CHECK = 100;
const MIN_REQUESTS_TO_CHECK = 10;
const MAX_REQUESTS_TO_CHECK = 1000;
const BROWSE_PAGE_SIZE = 50;
const SAVE_EVERY_MS = 5000;
const CACHE_MS = 24 * 60 * 60 * 1000;
const READ_ACTIONS = new Set(["index", "requests", "request", "browse", "torrentgroup"]);
const ORDERS = new Set(["bounty", "newest", "oldest", "random"]);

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
  return path.join(dataDir(), "snipe-scan.json");
}

function cacheFile() {
  return path.join(dataDir(), "snipe-cache.json");
}

function positionFile() {
  return path.join(dataDir(), "snipe-position.json");
}

function abortError() {
  const error = new Error("Request sniping stopped.");
  error.name = "AbortError";
  return error;
}

function isRetryableSnipeError(error) {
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

function requestIdOf(request) {
  return request?.requestId ?? request?.id ?? request?.requestID ?? null;
}

function requestFilled(request) {
  if (request?.isFilled === true || request?.isFilled === 1 || request?.isFilled === "1") return true;
  if (request?.isFilled === false || request?.isFilled === 0 || request?.isFilled === "0") return false;
  return Number(request?.torrentId) > 0;
}

function isMissingLookup(error) {
  return /bad id|not found|does not exist|unknown group|no such torrent|no request|no group/i.test(String(error?.message || ""));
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

function requestBounty(request) {
  return Number(request?.bounty ?? request?.totalBounty ?? request?.total_bounty) || 0;
}

function parseTime(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.startsWith("0000-00-00")) return null;
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
  const stamped = /Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const time = Date.parse(stamped);
  return Number.isFinite(time) ? time : null;
}

function requestUrl(requestId) {
  return `https://redacted.sh/requests.php?action=view&id=${encodeURIComponent(requestId)}`;
}

function torrentPermalink(torrentId) {
  return `https://redacted.sh/torrents.php?torrentid=${encodeURIComponent(torrentId)}`;
}

function clampCalls(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_API_CALLS;
  return Math.round(number);
}

function clampRequestsToCheck(value) {
  if (value == null || value === "") return DEFAULT_REQUESTS_TO_CHECK;
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_REQUESTS_TO_CHECK;
  return Math.min(MAX_REQUESTS_TO_CHECK, Math.max(MIN_REQUESTS_TO_CHECK, Math.round(number)));
}

function clampGrace(value) {
  if (value == null || value === "") return DEFAULT_GRACE_HOURS;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return DEFAULT_GRACE_HOURS;
  return number;
}

function clampBounty(value) {
  if (value == null || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return number;
}

function clampOrder(value) {
  const order = String(value || "bounty").trim().toLowerCase();
  return ORDERS.has(order) ? order : "bounty";
}

function orderParams(order) {
  if (order === "newest") return { order: "created", sort: "desc" };
  if (order === "oldest") return { order: "created", sort: "asc" };
  if (order === "random") return { order: "random" };
  return { order: "bounty", sort: "desc" };
}

function readOnlyClient(client, job) {
  const inner = client.request.bind(client);
  return {
    tracker: client.tracker,
    async request(params, signal) {
      if (!READ_ACTIONS.has(String(params?.action || ""))) {
        throw new Error(`Request sniping is read-only and cannot call ${params?.action}.`);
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
    logError(`Could not save the request sniping search: ${error.message}`);
  });
  return writeQueue;
}

function scheduleSave(job, cache) {
  if (job) pendingJob = job;
  if (cache) pendingCache = cache;
  if (saveTimer) return writeQueue;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSaves().catch((error) => logError(`Could not save the request sniping search: ${error.message}`));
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
  if (!saved || typeof saved !== "object") return { groups: {}, requests: {}, browses: {}, checked: {} };
  if (!saved.groups || typeof saved.groups !== "object") saved.groups = {};
  if (!saved.requests || typeof saved.requests !== "object") saved.requests = {};
  if (!saved.browses || typeof saved.browses !== "object") saved.browses = {};
  if (!saved.checked || typeof saved.checked !== "object") saved.checked = {};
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
  return entry && Number(entry.checkedAt) > 0 && Date.now() - Number(entry.checkedAt) < CACHE_MS;
}

function requestArtists(request) {
  const names = [];
  const groups = Array.isArray(request?.artists)
    ? request.artists
    : Array.isArray(request?.musicInfo?.artists)
      ? request.musicInfo.artists
      : [];
  for (const group of groups) {
    for (const artist of Array.isArray(group) ? group : [group]) {
      if (artist?.name) names.push(decodeEntities(String(artist.name)));
    }
  }
  return names;
}

function groupArtists(group) {
  const names = [];
  for (const artist of Array.isArray(group?.musicInfo?.artists) ? group.musicInfo.artists : []) {
    if (artist?.name) names.push(decodeEntities(text(artist.name)));
  }
  if (group?.artist) names.push(decodeEntities(text(group.artist)));
  if (Array.isArray(group?.artists)) {
    for (const artist of group.artists) names.push(decodeEntities(text(artist?.name || artist)));
  }
  return [...new Set(names.filter(Boolean))];
}

function titlesMatch(left, right) {
  const a = normalizeTitle(left);
  const b = normalizeTitle(right);
  if (a && b && a === b) return true;
  return titleSimilarity(left, right) >= 92;
}

function artistsMatch(leftNames, rightNames) {
  if (!leftNames.length || !rightNames.length) return false;
  return leftNames.some((left) => rightNames.some((right) => {
    const a = normalizeArtist(left);
    const b = normalizeArtist(right);
    if (a && b && a === b) return true;
    return artistSimilarity(left, right) >= 82;
  }));
}

export function groupMatchesRequest(request, group) {
  const title = stripCreditedPrefix(request?.title, requestArtists(request));
  const groupTitle = group?.name || group?.title || "";
  if (!titlesMatch(title, groupTitle) && !titlesMatch(request?.title, groupTitle)) return false;
  const names = requestArtists(request);
  if (!names.length) return true;
  return artistsMatch(names, groupArtists(group));
}

function listHas(list, value) {
  const items = (Array.isArray(list) ? list : [list]).map((entry) => String(entry || "").trim()).filter(Boolean);
  if (!items.length || items.some((item) => /^any$/i.test(item))) return true;
  if (!value) return true;
  return items.some((item) => item.toLowerCase() === String(value).trim().toLowerCase());
}

function passesFilters(request, job) {
  if (requestBounty(request) < job.minBounty) return false;
  if (job.media && !listHas(request.mediaList, job.media)) return false;
  if (job.format && !listHas(request.formatList, job.format)) return false;
  return true;
}

function linkedGroupId(request) {
  return Number(request?.groupId ?? request?.groupID) || 0;
}

function exactGroupMatch(request, group) {
  const title = stripCreditedPrefix(decodeEntities(request?.title), requestArtists(request));
  const groupTitle = group?.name || group?.title || "";
  const titleExact = (normalizeTitle(title) && normalizeTitle(title) === normalizeTitle(groupTitle))
    || (normalizeTitle(request?.title) && normalizeTitle(request?.title) === normalizeTitle(groupTitle));
  if (!titleExact) return false;
  const names = requestArtists(request);
  if (!names.length) return true;
  const groupNames = groupArtists(group);
  return names.some((left) => groupNames.some((right) => normalizeArtist(left) && normalizeArtist(left) === normalizeArtist(right)));
}

function browseGroupOf(item) {
  return {
    id: item.groupId ?? item.groupid,
    groupId: item.groupId ?? item.groupid,
    name: decodeEntities(item.groupName ?? item.groupname ?? item.name),
    title: decodeEntities(item.groupName ?? item.groupname ?? item.name),
    artist: decodeEntities(item.artist),
    artists: item.artists,
    year: item.groupYear ?? item.year,
    musicInfo: item.musicInfo,
  };
}

function preparePage(results, job) {
  const kept = [];
  for (const request of Array.isArray(results) ? results : []) {
    if (requestFilled(request)) continue;
    if (request?.categoryId != null && Number(request.categoryId) !== 1) continue;
    if (requestIdOf(request) == null || requestIdOf(request) === "") continue;
    if (!passesFilters(request, job)) continue;
    kept.push({ requestId: requestIdOf(request), request });
  }
  return kept
    .map((item, index) => ({ item, index, linked: linkedGroupId(item.request) > 0 }))
    .sort((left, right) => Number(right.linked) - Number(left.linked) || left.index - right.index)
    .map((entry) => entry.item);
}

function filterKey(job) {
  return {
    order: job.order,
    minBounty: job.minBounty,
    media: job.media,
    format: job.format,
  };
}

function sameFilters(left, right) {
  return left
    && right
    && left.order === right.order
    && Number(left.minBounty) === Number(right.minBounty)
    && String(left.media || "") === String(right.media || "")
    && String(left.format || "") === String(right.format || "");
}

function progressMessage(job) {
  const title = job.currentRequest?.title ? ` · ${decodeEntities(job.currentRequest.title)}` : "";
  return `Checked ${job.checked || 0} of ${job.requestsToCheck} (${job.fromCache || 0} from cache) · page ${job.listing?.page || 1} · ${job.apiCalls || 0} calls${title}`;
}

async function readPosition() {
  const saved = await readJson(positionFile(), null);
  if (!saved || typeof saved !== "object") {
    return { page: 1, index: 0, pages: 1, exhausted: false, order: "bounty", minBounty: 0, media: "", format: "" };
  }
  return {
    page: Math.max(1, Number(saved.page) || 1),
    index: Math.max(0, Number(saved.index) || 0),
    pages: Math.max(1, Number(saved.pages) || 1),
    exhausted: saved.exhausted === true,
    order: clampOrder(saved.order),
    minBounty: clampBounty(saved.minBounty),
    media: text(saved.media),
    format: text(saved.format),
  };
}

async function writePosition(job) {
  await writeJson(positionFile(), {
    ...filterKey(job),
    page: job.listing?.page || 1,
    index: job.listing?.index || 0,
    pages: job.listing?.pages || 1,
    exhausted: job.listing?.exhausted === true,
  });
}

function seedCachedResults(job, cache) {
  for (const cached of Object.values(cache.checked || {})) {
    if (!cacheFresh(cached) || cached.requireAfterRequest !== job.requireAfterRequest) continue;
    applyCachedRows(job, cached);
  }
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

function ageText(uploaded) {
  if (uploaded == null) return "";
  const hours = Math.max(0, Math.floor((Date.now() - uploaded) / 3_600_000));
  if (hours < 1) return "less than 1 hour ago";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function graceState(torrent, graceHours) {
  const uploaded = parseTime(torrent?.time || torrent?.uploadedAt);
  if (uploaded == null) return { ready: false, wait: false, uploaded: null, fillableInHours: 0 };
  const ageMs = Date.now() - uploaded;
  const graceMs = graceHours * 3_600_000;
  if (ageMs >= graceMs) return { ready: true, wait: false, uploaded, fillableInHours: 0 };
  const fillableInHours = Math.max(1, Math.ceil((graceMs - ageMs) / 3_600_000));
  return { ready: false, wait: true, uploaded, fillableInHours };
}

function isOwnTorrent(torrent, job) {
  if (job.userId && torrent?.userId && String(torrent.userId) === String(job.userId)) return true;
  const username = text(torrent?.username).toLowerCase();
  return Boolean(job.username && username && username === String(job.username).toLowerCase());
}

function presentRow(request, torrent, group, extra = {}) {
  const requestId = requestIdOf(request);
  const torrentId = torrentIdOf(torrent);
  const uploaded = parseTime(torrent?.time || torrent?.uploadedAt);
  return {
    requestId,
    title: decodeEntities(request.title),
    bounty: requestBounty(request),
    bountyText: formatBounty(requestBounty(request)),
    need: decodeEntities(requestNeedText(request)),
    requestUrl: requestUrl(requestId),
    torrentId,
    permalink: torrentPermalink(torrentId),
    edition: decodeEntities(editionText(torrent, group)),
    uploader: decodeEntities(text(torrent?.username)) || "Unknown",
    uploadedAt: torrent?.time || torrent?.uploadedAt || "",
    ageText: ageText(uploaded),
    groupId: group?.id || group?.groupId || request.groupId || null,
    ...extra,
  };
}

function sortByBounty(rows) {
  return [...rows].sort((left, right) => (Number(right.bounty) || 0) - (Number(left.bounty) || 0));
}

function rememberRow(list, row) {
  const index = list.findIndex((item) => String(item.requestId) === String(row.requestId));
  if (index >= 0) list[index] = row;
  else list.push(row);
}

function applyCachedRows(job, cached) {
  for (const row of Array.isArray(cached?.snipeable) ? cached.snipeable : []) {
    const uploaded = parseTime(row.uploadedAt);
    const grace = graceState({ time: row.uploadedAt }, job.graceHours);
    if (grace.ready) rememberRow(job.snipeable, { ...row, ageText: ageText(uploaded) });
    else if (grace.wait) rememberRow(job.wait, { ...row, ageText: ageText(uploaded), fillableInHours: grace.fillableInHours, waitText: `fillable in ${grace.fillableInHours}h` });
  }
  for (const row of Array.isArray(cached?.wait) ? cached.wait : []) {
    const uploaded = parseTime(row.uploadedAt);
    const grace = graceState({ time: row.uploadedAt }, job.graceHours);
    if (grace.ready) rememberRow(job.snipeable, { ...row, ageText: ageText(uploaded), waitText: "" });
    else if (grace.wait) rememberRow(job.wait, { ...row, ageText: ageText(uploaded), fillableInHours: grace.fillableInHours, waitText: `fillable in ${grace.fillableInHours}h` });
  }
  job.snipeable = sortByBounty(job.snipeable);
  job.wait = sortByBounty(job.wait);
}

async function loadIndex(job, client, signal) {
  if (job.userId && job.username) return true;
  const index = await limitedRequest(client, { action: "index" }, signal);
  if (!index) return false;
  const userId = index.id ?? index.userId ?? index.userid;
  if (!userId) throw new Error("Redacted did not return the current user.");
  job.userId = userId;
  job.username = text(index.username);
  return true;
}

async function loadRequestPage(job, client, signal) {
  if (signal.aborted) throw abortError();
  const page = job.listing.page || 1;
  const response = await limitedRequest(client, {
    action: "requests",
    page,
    ...orderParams(job.order),
  }, signal);
  if (!response) return false;
  const results = Array.isArray(response.results) ? response.results : [];
  const pages = Math.max(1, Number(response.pages) || 1);
  job.listing.pages = pages;
  job.pageItems = preparePage(results, job);
  job.listing.loadedPage = page;
  if (!results.length || page >= pages) job.listing.lastPage = true;
  else job.listing.lastPage = false;
  job.message = progressMessage(job);
  scheduleSave(job);
  await writePosition(job);
  return true;
}

function advancePastPage(job) {
  if (job.listing.lastPage || (job.listing.page || 1) >= (job.listing.pages || 1)) {
    job.listing.exhausted = true;
    job.listing.index = 0;
    job.pageItems = [];
    return;
  }
  job.listing.page = (job.listing.page || 1) + 1;
  job.listing.index = 0;
  job.listing.loadedPage = 0;
  job.pageItems = [];
}

async function cachedGroup(job, client, cache, groupId, signal) {
  const key = String(groupId);
  const cached = cache.groups[key];
  if (cacheFresh(cached) && cached.group && Array.isArray(cached.torrents) && (cached.torrents.length || cached.complete)) return cached;
  let response;
  try {
    response = await limitedRequest(client, { action: "torrentgroup", id: groupId }, signal);
  } catch (error) {
    if (!isMissingLookup(error)) throw error;
    return { group: {}, torrents: [], missing: true };
  }
  if (!response) return null;
  const entry = {
    checkedAt: Date.now(),
    complete: true,
    group: response.group || {},
    torrents: torrentsOf(response),
  };
  cache.groups[key] = entry;
  scheduleSave(job, cache);
  return entry;
}

async function candidateGroups(job, client, cache, request, signal) {
  const linked = linkedGroupId(request);
  if (linked > 0) {
    const group = await cachedGroup(job, client, cache, linked, signal);
    return group ? [group] : null;
  }
  const artists = requestArtists(request);
  const artist = artists[0] || "";
  const title = stripCreditedPrefix(decodeEntities(request.title), artists);
  const browseKey = `${artist.toLowerCase()}:${title.toLowerCase()}`;
  let groups = cache.browses[browseKey]?.groups;
  if (!cacheFresh(cache.browses[browseKey]) || !Array.isArray(groups)) {
    const params = { action: "browse", groupname: title, page: 1 };
    if (artist) params.artistname = artist;
    const first = await limitedRequest(client, params, signal);
    if (!first) return null;
    const firstBatch = Array.isArray(first.results) ? first.results : [];
    const firstGroups = firstBatch.map(browseGroupOf);
    const results = [...firstBatch];
    const pageFull = firstBatch.length >= BROWSE_PAGE_SIZE;
    const hasExact = firstGroups.some((group) => exactGroupMatch(request, group));
    if (pageFull && hasExact && (Number(first.pages) || 1) > 1) {
      const second = await limitedRequest(client, { ...params, page: 2 }, signal);
      if (!second) return null;
      results.push(...(Array.isArray(second.results) ? second.results : []));
    }
    groups = results.map(browseGroupOf).filter((group) => groupMatchesRequest(request, group));
    cache.browses[browseKey] = { checkedAt: Date.now(), groups };
    scheduleSave(job, cache);
  } else {
    groups = groups.filter((group) => groupMatchesRequest(request, group));
  }
  const loaded = [];
  for (const group of groups) {
    const full = await cachedGroup(job, client, cache, group.id || group.groupId, signal);
    if (!full) return null;
    loaded.push(full);
  }
  return loaded;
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
    if (isMissingLookup(error)) return null;
    throw error;
  }
}

async function recheckOpen(client, request, signal) {
  const id = requestIdOf(request);
  let full;
  try {
    full = await limitedRequest(client, { action: "request", id }, signal);
  } catch (error) {
    if (error?.cap || error?.name === "AbortError") throw error;
    if (isMissingLookup(error)) return null;
    throw error;
  }
  if (!full) return undefined;
  if (requestFilled(full)) return null;
  return { ...request, ...full, requestId: requestIdOf(full) ?? id };
}

async function checkRequest(job, client, cache, item, signal) {
  const requestId = String(item.requestId);
  job.currentRequest = { requestId, title: item.request?.title || `Request ${requestId}` };
  job.message = progressMessage(job);
  if (!job.recheck) {
    const cached = cache.checked[requestId];
    if (cacheFresh(cached) && cached.requireAfterRequest === job.requireAfterRequest) {
      applyCachedRows(job, cached);
      return "cache";
    }
  }

  let request = item.request;
  const cachedRequest = cache.requests[requestId];
  if (cacheFresh(cachedRequest) && cachedRequest.request) request = cachedRequest.request;
  const hydrated = await hydrateRequest(client, request, signal);
  if (hydrated === undefined) return false;
  if (!hydrated) {
    cache.checked[requestId] = { checkedAt: Date.now(), requireAfterRequest: job.requireAfterRequest, snipeable: [], wait: [] };
    scheduleSave(job, cache);
    return true;
  }
  request = hydrated;
  cache.requests[requestId] = { checkedAt: Date.now(), request };
  scheduleSave(job, cache);

  const groups = await candidateGroups(job, client, cache, request, signal);
  if (!groups) return false;

  let snipe = null;
  let wait = null;
  for (const entry of groups) {
    const group = entry.group || {};
    if (!(Number(request.groupId) > 0) && !groupMatchesRequest(request, { ...group, title: group.name })) continue;
    for (const torrent of entry.torrents) {
      if (isOwnTorrent(torrent, job)) continue;
      const check = requestFillCheck(request, torrent, group, { requireAfterRequest: job.requireAfterRequest });
      if (!check.fills) continue;
      const grace = graceState(torrent, job.graceHours);
      if (grace.ready) {
        if (!snipe || grace.uploaded < snipe.uploaded) {
          snipe = { torrent, group, uploaded: grace.uploaded };
        }
      } else if (grace.wait) {
        if (!wait || grace.fillableInHours < wait.fillableInHours) {
          wait = { torrent, group, uploaded: grace.uploaded, fillableInHours: grace.fillableInHours };
        }
      }
    }
  }

  const chosen = snipe || wait;
  const outcome = { checkedAt: Date.now(), requireAfterRequest: job.requireAfterRequest, snipeable: [], wait: [] };
  if (chosen) {
    const fresh = await recheckOpen(client, request, signal);
    if (fresh === undefined) return false;
    if (fresh) {
      if (snipe) {
        const row = presentRow(fresh, snipe.torrent, snipe.group);
        outcome.snipeable.push(row);
        rememberRow(job.snipeable, row);
      } else {
        const row = presentRow(fresh, wait.torrent, wait.group, {
          fillableInHours: wait.fillableInHours,
          waitText: `fillable in ${wait.fillableInHours}h`,
        });
        outcome.wait.push(row);
        rememberRow(job.wait, row);
      }
    }
  }
  cache.checked[requestId] = outcome;
  scheduleSave(job, cache);
  job.snipeable = sortByBounty(job.snipeable);
  job.wait = sortByBounty(job.wait);
  return true;
}

async function runScan(job, config, provided) {
  const signal = job.controller.signal;
  const rawClient = provided?.redacted || new GazelleClient("redacted", config.keys.redacted);
  const client = readOnlyClient(rawClient, job);
  const cache = liveCache || await readCache();
  liveCache = cache;
  job.status = "running";
  job.total = job.requestsToCheck;
  job.message = progressMessage(job);
  scheduleSave(job, cache);
  if (!(await loadIndex(job, client, signal))) {
    job.message = "Paused at the API limit, Resume to continue";
    job.finishedAt = Date.now();
    job.status = "interrupted";
    scheduleSave(job, cache);
    await flushSaves(job, cache);
    await writePosition(job);
    return;
  }
  seedCachedResults(job, cache);
  while (job.checked < job.requestsToCheck && !job.listing.exhausted) {
    if (signal.aborted) throw abortError();
    if (job.capped) break;
    if (job.listing.loadedPage !== job.listing.page || !Array.isArray(job.pageItems)) {
      const loaded = await loadRequestPage(job, client, signal);
      if (!loaded || job.capped) break;
    }
    if (job.listing.index >= job.pageItems.length) {
      advancePastPage(job);
      await writePosition(job);
      continue;
    }
    const item = job.pageItems[job.listing.index];
    let finished = false;
    try {
      finished = await checkRequest(job, client, cache, item, signal);
    } catch (error) {
      if (!error?.cap) throw error;
      job.capped = true;
      finished = false;
    }
    if (!finished || job.capped) break;
    if (finished === "cache") job.fromCache = (job.fromCache || 0) + 1;
    else job.checked += 1;
    job.listing.index += 1;
    job.cursor = job.checked;
    job.message = progressMessage(job);
    scheduleSave(job, cache);
    await writePosition(job);
  }
  if (!job.listing.exhausted && Array.isArray(job.pageItems) && job.listing.index >= job.pageItems.length) {
    advancePastPage(job);
  }
  job.currentRequest = null;
  job.snipeable = sortByBounty(job.snipeable);
  job.wait = sortByBounty(job.wait);
  if (job.capped) {
    job.message = "Paused at the API limit, Resume to continue";
    job.status = "interrupted";
  } else {
    job.message = job.snipeable.length
      ? `Finished. Checked ${job.checked} of ${job.requestsToCheck} (${job.fromCache || 0} from cache) · page ${job.listing.page || 1} · ${job.apiCalls || 0} calls. Found ${job.snipeable.length}.`
      : `Finished. Checked ${job.checked} of ${job.requestsToCheck} (${job.fromCache || 0} from cache) · page ${job.listing.page || 1} · ${job.apiCalls || 0} calls. No open request is already filled by a site torrent.`;
    job.status = "done";
  }
  job.finishedAt = Date.now();
  scheduleSave(job, cache);
  await flushSaves(job, cache);
  await writePosition(job);
}

function finishJob(job, error) {
  if (job.status === "cancelled") return;
  if (error?.name === "AbortError") {
    job.status = "cancelled";
    job.error = null;
    job.currentRequest = null;
    job.message = "Stopped by you";
  } else if (isRetryableSnipeError(error)) {
    job.status = "interrupted";
    job.error = null;
    job.currentRequest = null;
    job.message = "Redacted asked Gaplist to wait. Resume to continue.";
  } else if (error) {
    job.status = "error";
    job.error = error.message;
    job.currentRequest = null;
    job.message = error.message;
  }
  job.finishedAt = Date.now();
  flushSaves(job).catch((saveError) => logError(`Could not save the request sniping search: ${saveError.message}`));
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
    saved.message = "This request sniping search stopped because Gaplist was restarted.";
    await writeJson(scanFile(), saved);
  }
  jobs.set(saved.id, {
    ...saved,
    queue: Array.isArray(saved.queue) ? saved.queue : [],
    snipeable: Array.isArray(saved.snipeable) ? saved.snipeable : [],
    wait: Array.isArray(saved.wait) ? saved.wait : [],
    listing: saved.listing || { page: 1, index: 0, pages: 1, loadedPage: 0, lastPage: false, exhausted: false },
    pageItems: Array.isArray(saved.pageItems) ? saved.pageItems : [],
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
  log(`[snipe ${shortId(job.id)}] Started a read-only search for open requests a site torrent already fills.`);
  return trackRun(job, runScan(job, config, clients).catch((error) => {
    finishJob(job, error);
  }).finally(async () => {
    if (activeId === job.id && job.status !== "queued" && job.status !== "running") activeId = null;
    const id = shortId(job.id);
    const elapsed = duration(job.startedAt, job.finishedAt);
    if (job.status === "cancelled") log(`[snipe ${id}] Stopped after checking ${job.checked} of ${count(job.total, "request")} (${elapsed}).`);
    else if (job.status === "interrupted") log(`[snipe ${id}] Paused after checking ${job.checked} of ${count(job.total, "request")}. Resume to continue.`);
    else if (job.status === "error") logError(`[snipe ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
    else log(`[snipe ${id}] Checked ${count(job.checked, "request")} with ${job.apiCalls} Redacted calls, ${elapsed}.`);
    await flushSaves(job);
    if (liveCache && job.status !== "queued" && job.status !== "running") liveCache = null;
  }));
}

export async function snipeAvailable(config = null) {
  const resolved = config || await readConfig();
  return Boolean(resolved.keys?.redacted);
}

export async function latestSnipeScan() {
  await loadLatest();
  if (activeId && jobs.has(activeId)) return publicJob(jobs.get(activeId));
  const memory = [...jobs.values()].sort((left, right) => right.startedAt - left.startedAt)[0];
  if (memory) return publicJob(memory);
  const saved = await readJson(scanFile(), null);
  return saved?.id ? publicJob(saved) : null;
}

export async function getSnipeScan(id) {
  await loadLatest();
  if (jobs.has(id)) return publicJob(jobs.get(id));
  const saved = await readJson(scanFile(), null);
  return saved?.id === id ? publicJob(saved) : null;
}

export async function waitForSnipeScan(id) {
  const run = runs.get(id);
  if (run) await run.catch(() => undefined);
  await flushSaves().catch(() => undefined);
  await writeQueue.catch(() => undefined);
  return getSnipeScan(id);
}

export function cancelSnipeScan(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.currentRequest = null;
    job.message = "Stopped by you";
    job.finishedAt = Date.now();
    flushSaves(job).catch((error) => logError(`Could not save the request sniping search: ${error.message}`));
  }
  return true;
}

export async function startSnipeScan(input = {}, hooks = {}) {
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A request sniping search is already running.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for snipeable requests.");
    const job = {
      id: randomUUID(),
      status: "queued",
      message: "Queued.",
      error: null,
      order: clampOrder(input.order),
      minBounty: clampBounty(input.minBounty),
      media: text(input.media),
      format: text(input.format),
      graceHours: clampGrace(input.graceHours),
      maxApiCalls: clampCalls(input.maxApiCalls),
      requestsToCheck: clampRequestsToCheck(input.requestsToCheck),
      requireAfterRequest: input.requireAfterRequest !== false && input.requireAfterRequest !== "false",
      recheck: input.recheck === true || input.recheck === "true",
      apiCalls: 0,
      capped: false,
      currentRequest: null,
      checked: 0,
      fromCache: 0,
      total: 0,
      cursor: 0,
      userId: null,
      username: "",
      queue: [],
      pageItems: [],
      snipeable: [],
      wait: [],
      listing: { page: 1, index: 0, pages: 1, loadedPage: 0, lastPage: false, exhausted: false },
      startedAt: Date.now(),
      finishedAt: null,
      controller: new AbortController(),
    };
    const startFromTop = input.startFromTop === true || input.startFromTop === "true";
    const savedPosition = await readPosition();
    if (startFromTop || savedPosition.exhausted || !sameFilters(savedPosition, filterKey(job))) {
      job.listing = { page: 1, index: 0, pages: 1, loadedPage: 0, lastPage: false, exhausted: false };
    } else {
      job.listing = {
        page: savedPosition.page,
        index: savedPosition.index,
        pages: savedPosition.pages,
        loadedPage: 0,
        lastPage: false,
        exhausted: false,
      };
    }
    await writePosition(job);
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

export async function resumeSnipeScan(id, hooks = {}) {
  await loadLatest();
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A request sniping search is already running.");
  }
  const job = jobs.get(id);
  if (!job) throw new Error("That request sniping search was not found.");
  if (!["cancelled", "interrupted", "error"].includes(job.status)) {
    throw new Error("That request sniping search cannot be resumed.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for snipeable requests.");
    job.status = "queued";
    job.error = null;
    job.capped = false;
    job.apiCalls = 0;
    job.message = "Resuming.";
    job.finishedAt = null;
    job.controller = new AbortController();
    if (!job.listing) job.listing = { page: 1, index: 0, pages: 1, loadedPage: 0, lastPage: false, exhausted: false };
    job.fromCache = job.fromCache || 0;
    job.requestsToCheck = clampRequestsToCheck(job.requestsToCheck);
    if (!Array.isArray(job.pageItems) || !job.pageItems.length) job.listing.loadedPage = 0;
    hooksByJob.set(job.id, hooks);
    activeId = job.id;
    log(`[snipe ${shortId(job.id)}] Resumed after checking ${job.checked} of ${count(job.total, "request")}.`);
    await saveJob(job);
    launch(job, config, hooks.clients);
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export async function resetSnipePosition() {
  await writeJson(positionFile(), {
    page: 1,
    index: 0,
    pages: 1,
    exhausted: false,
    order: "bounty",
    minBounty: 0,
    media: "",
    format: "",
  });
  return { page: 1, index: 0 };
}

export function resetSnipeState() {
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
