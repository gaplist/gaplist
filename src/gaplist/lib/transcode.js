import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient, TRACKERS } from "./gazelle.js";
import { readTorrentBytes } from "./torrent-download.js";
import { caesuraPaths } from "./caesura-name.js";
import { normalizeLabel } from "./match.js";
import { PATH_LIMIT, longestPath } from "./path-limit.js";
import { infoHashFromTorrent } from "./torrent-hash.js";
import { classifyQbitTorrent, qbitConfigured, qbitTorrents } from "./qbit.js";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { comparisonRestriction } from "./upload-rules.js";
import { blocklistMatches } from "./upload-blocklist.js";
import { checkGeneratedContent, sourceStoreLinks } from "./generated-content.js";
import { generatedTraitWarnings } from "./upload-checks.js";
import { findOpenRequests, formatBounty } from "./trust-checks.js";
import { log, logError, shortId, duration, count } from "./log.js";

export { PATH_LIMIT };
export const DEFAULT_MAX_GROUPS = 40;
const MAX_GROUPS_CAP = 100;
const MAX_LIST_PAGES = 4;
const PAGE_SIZE = 500;
const READ_ACTIONS = new Set(["index", "user_torrents", "torrentgroup", "browse", "requests", "comments"]);
const SAMPLE_RATES = new Set([22.05, 32, 44.1, 48, 64, 88.2, 96, 176.4, 192]);
const TARGET_44 = new Set([44.1, 88.2, 176.4]);
const TARGET_48 = new Set([48, 96, 192]);
const UPSAMPLING_STORES = [
  { name: "Qobuz", pattern: /qobuz/i },
  { name: "TIDAL", pattern: /tidal\.com|\bTIDAL\b/ },
  { name: "HDTracks", pattern: /hdtracks/i },
];
const SUSPECT_PATTERNS = [
  /up[\s-]?sampled/i,
  /up[\s-]?converted/i,
  /fake[\s-]?24/i,
  /\bpadded\b/i,
  /16[\s-]?bit source/i,
];

const jobs = new Map();
const runs = new Map();
const hooksByJob = new Map();
let activeId = null;
let starting = false;
let importedLatest = false;
let writeQueue = Promise.resolve();

function dataDir() {
  return process.env.GAPLIST_DATA ? path.resolve(process.env.GAPLIST_DATA) : DATA_DIR;
}

function scanFile() {
  return path.join(dataDir(), "transcode-scan.json");
}

function cacheFile() {
  return path.join(dataDir(), "transcode-cache.json");
}

function abortError() {
  const error = new Error("Transcode search stopped.");
  error.name = "AbortError";
  return error;
}

export function isRetryableTranscodeError(error) {
  if (!error || error.cap || error.name === "AbortError") return false;
  const status = Number(error.status ?? error.statusCode);
  if (status === 429) return true;
  if (error.name === "TimeoutError" || error.cause?.name === "TimeoutError") return true;
  if (/TIMEOUT/i.test(String(error.cause?.code || ""))) return true;
  return /too many requests|rate limit|timed out|\btimeout\b/i.test(String(error.message || ""));
}

function isMissingTorrent(error) {
  return /bad id|not found|does not exist|unknown group|no such torrent/i.test(String(error?.message || ""));
}

function pendingCount(job, recheck) {
  return job.queue.slice(job.cursor).filter((item) => Boolean(item.recheck) === Boolean(recheck)).length;
}

function text(value) {
  return String(value ?? "")
    .replace(/&#(\d+);/g, (entity, code) => {
      const point = Number(code);
      return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
    })
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function norm(value) {
  return text(value).toLowerCase().replace(/\s+/g, " ");
}

function torrentIdOf(torrent) {
  return torrent?.id ?? torrent?.torrentId ?? null;
}

function flagOn(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

export function is24BitFlac(torrent) {
  return String(torrent?.format || "").trim().toUpperCase() === "FLAC"
    && /24\s*-?\s*bit/i.test(String(torrent?.encoding || ""));
}

export function is16BitFlac(torrent) {
  return String(torrent?.format || "").trim().toUpperCase() === "FLAC"
    && /^lossless$/i.test(String(torrent?.encoding || "").trim());
}

export function editionOf(torrent, group) {
  const remasterYear = Number(torrent?.remasterYear);
  const groupYear = Number(group?.year || group?.groupYear || 0);
  const year = Number.isFinite(remasterYear) && remasterYear > 0
    ? remasterYear
    : (Number.isFinite(groupYear) && groupYear > 0 ? groupYear : 0);
  return {
    media: norm(torrent?.media),
    year,
    label: norm(torrent?.remasterRecordLabel || group?.recordLabel || ""),
    catalogue: norm(torrent?.remasterCatalogueNumber || group?.catalogueNumber || ""),
    title: norm(torrent?.remasterTitle || ""),
  };
}

export function sameEdition(left, right) {
  return left.media === right.media
    && left.year === right.year
    && left.label === right.label
    && left.catalogue === right.catalogue
    && left.title === right.title;
}

function nearIdenticalEdition(left, right) {
  if (left.media !== right.media || left.year !== right.year) return false;
  if (sameEdition(left, right)) return false;
  const leftLabel = normalizeLabel(left.label);
  const rightLabel = normalizeLabel(right.label);
  const labelsMatch = Boolean(leftLabel && rightLabel && leftLabel === rightLabel);
  const catalogueEmpty = !left.catalogue || !right.catalogue;
  return labelsMatch || catalogueEmpty;
}

function editionWarningText(torrent, group) {
  const edition = editionOf(torrent, group);
  const label = text(torrent?.remasterRecordLabel || group?.recordLabel || "");
  const media = text(torrent?.media);
  return [edition.year || "", label, media].filter(Boolean).join(" / ");
}

export function torrentFlagReasons(torrent) {
  const reasons = [];
  const entries = Object.entries(torrent || {});
  const flagged = (pattern) => entries.some(([key, value]) => pattern.test(key) && flagOn(value));
  if (flagged(/^reported$/i)) reasons.push("Reported");
  if (flagged(/^(?:trumpable|canBeTrumped)$/i)) reasons.push("Trumpable");
  if (flagged(/lossy.?master/i)) reasons.push("Lossy master");
  if (flagged(/lossy.?web/i)) reasons.push("Lossy web");
  return reasons;
}

export function sixteenBitPaths(group, torrent) {
  return caesuraPaths(group, torrent).paths;
}

export function pathBlockReason(paths) {
  const longest = longestPath(paths);
  if (longest.length > PATH_LIMIT) {
    return `The 16-bit path is ${longest.length} characters. Caesura and Redacted keep each path to ${PATH_LIMIT} characters.`;
  }
  return "";
}

function rateNumber(value) {
  const rate = Number(value);
  return SAMPLE_RATES.has(rate) ? rate : null;
}

export function sampleRateOf(torrent) {
  const body = [torrent?.description, torrent?.filePath, torrent?.fileList].map((item) => String(item || "")).join("\n");
  const found = new Set();
  const add = (value) => {
    const rate = rateNumber(value);
    if (rate) found.add(rate);
  };
  for (const match of body.matchAll(/(\d{2,3}(?:\.\d+)?)\s*k(?:hz)?\b/gi)) add(match[1]);
  for (const match of body.matchAll(/\b(22050|32000|44100|48000|64000|88200|96000|176400|192000)\s*hz\b/gi)) {
    const hz = {
      22050: 22.05,
      32000: 32,
      44100: 44.1,
      48000: 48,
      64000: 64,
      88200: 88.2,
      96000: 96,
      176400: 176.4,
      192000: 192,
    }[Number(match[1])];
    add(hz);
  }
  for (const match of body.matchAll(/\b24\s*[-/]\s*(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\b/gi)) add(match[1]);
  for (const match of body.matchAll(/\b(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\s*[-/]\s*24\b/gi)) add(match[1]);
  if (!found.size) return null;
  const khz = Math.max(...found);
  const targetKhz = TARGET_44.has(khz) ? 44.1 : (TARGET_48.has(khz) ? 48 : null);
  return { khz, targetKhz, clean: Boolean(targetKhz) };
}

export function formatSampleRate(info) {
  if (!info) return "";
  const rate = Number.isInteger(info.khz) ? String(info.khz) : String(info.khz);
  if (!info.targetKhz) return `${rate} kHz`;
  return `${rate} kHz, converts to ${info.targetKhz} kHz`;
}

export function assessTranscode(group, torrent, torrents) {
  const reasons = [];
  if (!is24BitFlac(torrent)) reasons.push("Not a 24-bit FLAC.");
  const edition = editionOf(torrent, group);
  const torrentId = String(torrentIdOf(torrent) ?? "");
  const has16 = (torrents || []).some((other) => {
    if (String(torrentIdOf(other) ?? "") === torrentId) return false;
    if (!is16BitFlac(other)) return false;
    return sameEdition(editionOf(other, group), edition);
  });
  if (has16) reasons.push("This edition already has a 16-bit FLAC.");
  const near16 = has16 ? null : (torrents || []).find((other) => {
    if (String(torrentIdOf(other) ?? "") === torrentId) return false;
    if (!is16BitFlac(other)) return false;
    return nearIdenticalEdition(editionOf(other, group), edition);
  });
  const flags = torrentFlagReasons(torrent);
  if (flags.length) reasons.push(`Flagged: ${flags.join(", ")}.`);
  const conversion = caesuraPaths(group, torrent);
  const pathReason = pathBlockReason(conversion.paths);
  if (pathReason) reasons.push(pathReason);
  const sampleRate = sampleRateOf({ ...torrent, description: [torrent?.description, group?.wikiBody, group?.wikiBBcode].filter(Boolean).join("\n") });
  const editionNotes = [];
  if (/^vinyl$/i.test(String(torrent?.media || ""))) {
    editionNotes.push("vinyl: check for clicks and pops before converting");
  }
  if (near16) {
    editionNotes.push(`A 16-bit FLAC exists in a near-identical edition (${editionWarningText(near16, group)}). Check it is a different edition before uploading.`);
  }
  return {
    show: reasons.length === 0,
    reasons,
    edition,
    sampleRate,
    paths: conversion.paths,
    conversion,
    suspect: suspectNotes(group, torrent, sampleRate),
    editionNotes,
  };
}

function snippet(body, index, length) {
  const start = Math.max(0, index - 40);
  const end = Math.min(body.length, index + length + 40);
  const slice = body.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${slice}${end < body.length ? "…" : ""}`;
}

export function commentText(group) {
  const comments = group?.comments;
  if (typeof comments === "string") return comments;
  if (!Array.isArray(comments)) return "";
  return comments
    .map((item) => (typeof item === "string" ? item : item?.body || item?.comment || item?.text || ""))
    .filter(Boolean)
    .join("\n");
}

export function suspectNotes(group, torrent, sampleRate = sampleRateOf(torrent)) {
  const notes = [];
  const fields = [
    ["Torrent description", torrent?.description],
    ["Release description", `${group?.wikiBody || ""}\n${group?.wikiBBcode || ""}`],
    ["Comments", commentText(group)],
  ];
  for (const [where, value] of fields) {
    const body = String(value || "");
    for (const pattern of SUSPECT_PATTERNS) {
      const match = body.match(pattern);
      if (!match) continue;
      notes.push(`${where} mentions “${snippet(body, match.index, match[0].length)}”.`);
    }
  }
  if (sampleRate?.khz && !sampleRate.targetKhz) {
    notes.push(`Unusual sample rate: ${formatSampleRate(sampleRate)}.`);
  }
  if (sampleRate?.khz === 44.1 && /^web$/i.test(String(torrent?.media || ""))) {
    const haystack = fields.map(([, value]) => String(value || "")).join("\n");
    for (const store of UPSAMPLING_STORES) {
      const match = haystack.match(store.pattern);
      if (!match) continue;
      notes.push(`${store.name} is a WEB store known for upsampling, and this file is 24-bit at 44.1 kHz. “${snippet(haystack, match.index, match[0].length)}”.`);
    }
  }
  return notes;
}

export function officialSixteenBitWarning(media, offers) {
  if (!/^web$/i.test(String(media || "").trim())) return "";
  const stores = [];
  for (const offer of offers || []) {
    if (!offer?.sixteenBit || !offer.store || stores.includes(offer.store)) continue;
    stores.push(offer.store);
  }
  if (!stores.length) return "";
  return `${stores.join(", ")} sells a 16-bit version. An official 16-bit might trump a converted one.`;
}

export function sixteenBitFromStoreText(store, body) {
  if (/deezer/i.test(String(store || ""))) return true;
  return /16\s*-?\s*bit/i.test(String(body || ""));
}

export function torrentIdsToCopy(opportunities) {
  return (opportunities || [])
    .filter((item) => item && item.torrentId !== null && item.torrentId !== undefined && item.torrentId !== "" && !item.blocked && !item.hidden)
    .map((item) => String(item.torrentId));
}

function artistOf(group, row) {
  const artists = group?.musicInfo?.artists;
  if (Array.isArray(artists) && artists.length) {
    return artists.map((artist) => text(artist?.name)).filter(Boolean).join(", ");
  }
  return text(group?.artist || row?.artistName || row?.artist || "");
}

function editionFields(torrent, group) {
  const edition = editionOf(torrent, group);
  return {
    media: text(torrent?.media),
    editionYear: edition.year || null,
    label: text(torrent?.remasterRecordLabel || group?.recordLabel || ""),
    catalogueNumber: text(torrent?.remasterCatalogueNumber || group?.catalogueNumber || ""),
    editionTitle: text(torrent?.remasterTitle || ""),
  };
}

function groupUrl(groupId, torrentId) {
  const base = `${TRACKERS.redacted.baseUrl}/torrents.php?id=${encodeURIComponent(groupId)}`;
  if (!torrentId) return base;
  return `${base}&torrentid=${encodeURIComponent(torrentId)}#torrent${encodeURIComponent(torrentId)}`;
}

async function reviewUpload(album, signal, hooks) {
  let generated = { matched: false, checked: false, quote: null, store: null, discography: null };
  try {
    generated = hooks?.generatedContent
      ? await hooks.generatedContent(album, signal)
      : await checkGeneratedContent(album, signal);
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
  }
  const reviewed = {
    ...album,
    generatedContent: {
      matched: Boolean(generated?.matched),
      quote: generated?.quote || null,
      checked: Boolean(generated?.checked),
    },
    store: generated?.store || album.store || null,
    discography: generated?.discography || null,
  };
  const restriction = comparisonRestriction(reviewed, "redacted");
  const blocklist = blocklistMatches(reviewed);
  const blocked = [];
  if (restriction.blocked) blocked.push(...restriction.reasons);
  if (blocklist.length) blocked.push(...blocklist);
  if (generated?.matched) {
    const quote = generated.quote ? ` It says: “${generated.quote}”` : "";
    blocked.push(`The Bandcamp description describes this release as generated.${quote}`);
  }
  const warnings = [
    ...restriction.warnings,
    ...generatedTraitWarnings(reviewed),
  ];
  return { blocked, warnings };
}

async function defaultOfficialLookup(item, signal) {
  if (!/^web$/i.test(item.media || "")) return [];
  const links = [
    ...sourceStoreLinks(item.description),
    ...(Array.isArray(item.storeLinks) ? item.storeLinks : []),
  ];
  const offers = [];
  for (const url of links) {
    if (/deezer\.com\/(?:[a-z]{2}\/)?album\/\d+/i.test(url)) offers.push({ store: "Deezer", sixteenBit: true });
  }
  const pages = links.filter((url) => /qobuz\.com|bandcamp\.com|tidal\.com/i.test(url)).slice(0, 3);
  for (const url of pages) {
    if (signal?.aborted) throw abortError();
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/html", "User-Agent": "gaplist/1.0" },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
        redirect: "follow",
      });
      if (!response.ok) continue;
      const html = await response.text();
      const store = /qobuz/i.test(url) ? "Qobuz" : /bandcamp/i.test(url) ? "Bandcamp" : "TIDAL";
      if (sixteenBitFromStoreText(store, html)) offers.push({ store, sixteenBit: true });
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
    }
  }
  return offers;
}

function readOnlyClient(client, job) {
  const inner = client.request.bind(client);
  return {
    tracker: client.tracker,
    async request(params, signal) {
      if (!READ_ACTIONS.has(String(params?.action || ""))) {
        throw new Error(`Transcode search is read-only and cannot call ${params?.action}.`);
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
  delete copy.filesByHash;
  writeQueue = writeQueue.then(() => writeJson(scanFile(), copy)).catch((error) => {
    logError(`Could not save the transcode search: ${error.message}`);
  });
  return writeQueue;
}

async function readCache() {
  const saved = await readJson(cacheFile(), null);
  if (!saved || typeof saved !== "object") return { groups: {}, uploads: {}, seedingOffset: 0 };
  if (!saved.groups || typeof saved.groups !== "object") saved.groups = {};
  if (!saved.uploads || typeof saved.uploads !== "object") saved.uploads = {};
  for (const [id, entry] of Object.entries(saved.groups)) {
    if (!entry || typeof entry !== "object") {
      delete saved.groups[id];
      continue;
    }
    if (!Array.isArray(entry.opportunities)) entry.opportunities = [];
    if (!Array.isArray(entry.seenTorrentIds)) entry.seenTorrentIds = [];
    if (!Array.isArray(entry.sixteenBitIds)) entry.sixteenBitIds = [];
  }
  saved.seedingOffset = Number(saved.seedingOffset) || 0;
  saved.browsePage = Number(saved.browsePage) || 1;
  return saved;
}

async function saveCache(cache) {
  const current = await readJson(cacheFile(), null);
  if (current?.uploads && typeof current.uploads === "object") {
    cache.uploads = { ...current.uploads, ...(cache.uploads || {}) };
  }
  await writeJson(cacheFile(), cache);
}

async function limitedRequest(client, params, signal) {
  try {
    return await client.request(params, signal);
  } catch (error) {
    if (error?.cap) return null;
    throw error;
  }
}

function seedingRows(response) {
  if (Array.isArray(response?.seeding)) return response.seeding;
  if (Array.isArray(response?.results)) return response.results;
  return [];
}

function rememberTorrent(job, torrentId) {
  const id = String(torrentId || "");
  if (id && !job.seedingIds.includes(id)) job.seedingIds.push(id);
}

function rememberGroup(job, groupId, seedingTorrentIds, scope, options = {}) {
  const id = String(groupId);
  const ids = [...new Set((seedingTorrentIds || []).map(String).filter(Boolean))];
  const existing = job.queue.find((item) => item.groupId === id);
  if (existing) {
    existing.seedingTorrentIds = [...new Set([...existing.seedingTorrentIds, ...ids])];
    if (scope === "any") existing.scope = "any";
    if (!options.recheck) existing.recheck = false;
    return "kept";
  }
  const recheck = Boolean(options.recheck);
  if (pendingCount(job, recheck) >= job.maxGroups) return "full";
  job.queue.push({ groupId: id, scope, seedingTorrentIds: ids, recheck });
  return "added";
}

function cacheCovers(entry, item, uploads = {}) {
  if (!entry?.complete) return false;
  const open = (entry.opportunities || []).some((opportunity) => opportunity?.torrentId && !uploads[String(opportunity.torrentId)]);
  const waiting = (entry.sixteenBitIds || []).some((id) => !uploads[String(id)]);
  if (open || waiting) return false;
  const seen = new Set((entry.seenTorrentIds || []).map(String));
  if (item.scope === "seeding") return item.seedingTorrentIds.every((id) => seen.has(String(id)));
  return true;
}

async function listSeeding(job, client, cache, signal) {
  const index = await limitedRequest(client, { action: "index" }, signal);
  if (!index) return;
  const userId = index.id ?? index.userId ?? index.userid;
  if (!userId) throw new Error("Redacted did not return the current user.");
  job.userId = userId;
  let offset = job.listing.seedingOffset || 0;
  let pages = 0;
  if (offset > 0 && !job.listing.scannedFirst) {
    const first = await limitedRequest(client, {
      action: "user_torrents",
      id: userId,
      userid: userId,
      type: "seeding",
      limit: PAGE_SIZE,
      offset: 0,
    }, signal);
    job.listing.scannedFirst = true;
    if (!first) return;
    absorbSeedingPage(job, cache, seedingRows(first));
  }
  while (pages < MAX_LIST_PAGES && pendingCount(job, false) < job.maxGroups) {
    if (signal.aborted) throw abortError();
    const response = await limitedRequest(client, {
      action: "user_torrents",
      id: userId,
      userid: userId,
      type: "seeding",
      limit: PAGE_SIZE,
      offset,
    }, signal);
    if (!response) return;
    const rows = seedingRows(response);
    pages += 1;
    const full = absorbSeedingPage(job, cache, rows);
    job.message = `Looking through seeding torrents. ${job.queue.length} new groups to check.`;
    await saveJob(job);
    if (!rows.length || rows.length < PAGE_SIZE) {
      job.listing.seedingOffset = 0;
      cache.seedingOffset = 0;
      break;
    }
    if (full) break;
    offset += PAGE_SIZE;
    job.listing.seedingOffset = offset;
    cache.seedingOffset = offset;
    if (pendingCount(job, false) >= job.maxGroups) break;
  }
  await saveCache(cache);
}

function absorbSeedingPage(job, cache, rows) {
  const byGroup = new Map();
  for (const row of rows) {
    const groupId = row.groupId ?? row.groupid;
    const torrentId = row.torrentId ?? row.id;
    if (!groupId || !torrentId) continue;
    const encoding = row.encoding || row.encodingName;
    const format = row.format;
    if (format && encoding && !is24BitFlac({ format, encoding })) continue;
    rememberTorrent(job, torrentId);
    const key = String(groupId);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(String(torrentId));
  }
  let full = false;
  for (const [groupId, torrentIds] of byGroup) {
    const item = { groupId, scope: "seeding", seedingTorrentIds: torrentIds };
    const covered = cacheCovers(cache.groups[groupId], item, cache.uploads);
    const queued = job.queue.some((entry) => entry.groupId === groupId && torrentIds.every((id) => entry.seedingTorrentIds.includes(id)));
    if (covered || queued) {
      if (covered && !job.queue.some((entry) => entry.groupId === groupId)) job.skippedCached += 1;
      continue;
    }
    const result = rememberGroup(job, groupId, torrentIds, "seeding");
    if (result === "full") full = true;
  }
  return full;
}

function browseGroupIds(response) {
  const results = Array.isArray(response?.results) ? response.results : [];
  const ids = [];
  for (const item of results) {
    const groupId = item.groupId ?? item.groupid ?? item.id;
    if (groupId) ids.push(String(groupId));
  }
  return ids;
}

async function listBrowse(job, client, cache, signal) {
  const orders = [
    { name: "newest", orderBy: "time" },
    { name: "random", orderBy: "random" },
  ];
  for (const order of orders) {
    if (job.listing[order.name]) continue;
    if (pendingCount(job, false) >= job.maxGroups || job.capped) break;
    if (signal.aborted) throw abortError();
    const page = order.name === "newest" ? (cache.browsePage || 1) : 1;
    let response = null;
    try {
      response = await limitedRequest(client, {
        action: "browse",
        format: "FLAC",
        encoding: "24bit Lossless",
        order_by: order.orderBy,
        order_way: "desc",
        media: job.media || undefined,
        year: job.year || undefined,
        page,
      }, signal);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || isRetryableTranscodeError(error)) throw error;
      job.notes.push(`Browse (${order.name}) was skipped: ${error.message}`);
      job.listing[order.name] = true;
      continue;
    }
    job.listing[order.name] = true;
    if (!response) return;
    for (const groupId of browseGroupIds(response)) {
      const item = { groupId, scope: "any", seedingTorrentIds: [] };
      if (cacheCovers(cache.groups[groupId], item, cache.uploads)) {
        if (!job.queue.some((queued) => queued.groupId === groupId)) job.skippedCached += 1;
        continue;
      }
      const result = rememberGroup(job, groupId, [], "any");
      if (result === "full") break;
    }
    if (order.name === "newest") cache.browsePage = page + 1;
    job.message = `Browsing 24-bit FLAC groups. ${job.queue.length} groups to check.`;
    await saveJob(job);
  }
  await saveCache(cache);
}

function opportunityFrom(group, torrent, row, seeding, decision, warnings, requests, files) {
  const torrentId = torrentIdOf(torrent);
  const fields = editionFields(torrent, group);
  const sampleRate = decision.sampleRate;
  return {
    groupId: group.id,
    torrentId,
    artist: artistOf(group, row),
    title: text(group.name || group.title || row?.name || ""),
    year: group.year ?? null,
    ...fields,
    sampleRate,
    sampleRateText: formatSampleRate(sampleRate),
    targetText: sampleRate?.targetKhz ? `16-bit at ${sampleRate.targetKhz} kHz` : "",
    folder: decision.conversion?.folder || "",
    longestPath: decision.conversion?.longest || "",
    longestLength: decision.conversion?.longestLength || 0,
    seeding,
    files: files?.status || "",
    filesLabel: files?.label || "",
    zeroDownload: Boolean(files?.zeroDownload),
    warnings,
    openRequests: requests,
    url: groupUrl(group.id, torrentId),
    blocked: false,
  };
}

function listedHash(torrent) {
  const value = String(torrent?.infoHash || torrent?.info_hash || "").trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(value) ? value : "";
}

async function resolveInfoHash(torrent, rawClient, signal, hooks, job) {
  const listed = listedHash(torrent);
  if (listed) return listed;
  if (job.apiCalls >= job.maxApiCalls) {
    job.capped = true;
    const error = new Error("API call cap reached.");
    error.cap = true;
    throw error;
  }
  job.apiCalls += 1;
  const bytes = hooks?.readTorrent
    ? await hooks.readTorrent(torrentIdOf(torrent), signal)
    : await readTorrentBytes(rawClient, torrentIdOf(torrent), signal);
  return infoHashFromTorrent(bytes);
}

async function checkGroup(job, client, rawClient, cache, item, signal, hooks) {
  if (cacheCovers(cache.groups[item.groupId], item, cache.uploads)) {
    job.skippedCached += 1;
    return true;
  }
  let response;
  try {
    response = await limitedRequest(client, { action: "torrentgroup", id: item.groupId }, signal);
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
    if (!isMissingTorrent(error)) throw error;
    job.opportunities = job.opportunities.filter((entry) => String(entry.groupId) !== String(item.groupId));
    job.excluded = job.excluded.filter((entry) => String(entry.groupId) !== String(item.groupId));
    const ids = (item.seedingTorrentIds || []).map(String).filter(Boolean);
    if (!ids.length) {
      job.notes.push(`Skipped group ${item.groupId} because it is no longer on Redacted.`);
    } else {
      for (const torrentId of ids) {
        job.excluded.push({
          groupId: item.groupId,
          torrentId,
          artist: "",
          title: "",
          url: groupUrl(item.groupId, torrentId),
          reasons: ["This torrent is no longer on Redacted."],
        });
      }
    }
    cache.groups[String(item.groupId)] = {
      complete: true,
      seenTorrentIds: ids,
      sixteenBitIds: [],
      checkedAt: Date.now(),
      opportunities: [],
    };
    await saveCache(cache);
    return true;
  }
  if (!response) return false;
  let group = response.group || {};
  if (!group.id) group.id = item.groupId;
  if (!commentText(group)) {
    try {
      const comments = await limitedRequest(client, { action: "comments", type: "torrent", id: group.id }, signal);
      const list = comments?.comments || comments?.posts || [];
      if (Array.isArray(list) && list.length) group = { ...group, comments: list };
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
    }
  }
  const torrents = Array.isArray(response.torrents) ? response.torrents : (Array.isArray(group.torrents) ? group.torrents : []);
  const seenTorrentIds = torrents.map((torrent) => String(torrentIdOf(torrent) ?? "")).filter(Boolean);
  const seedingIds = new Set((item.seedingTorrentIds || []).map(String));
  const seedingKnown = job.sources.includes("seeding");
  job.opportunities = job.opportunities.filter((entry) => String(entry.groupId) !== String(group.id));
  job.excluded = job.excluded.filter((entry) => String(entry.groupId) !== String(group.id));
  if (item.scope === "seeding") {
    const present = new Set(seenTorrentIds);
    for (const torrentId of seedingIds) {
      if (present.has(torrentId)) continue;
      job.excluded.push({
        groupId: group.id,
        torrentId,
        artist: artistOf(group),
        title: text(group.name || ""),
        url: groupUrl(group.id, torrentId),
        reasons: ["This torrent is no longer on Redacted."],
      });
      seenTorrentIds.push(torrentId);
    }
  }
  const candidates = torrents.filter((torrent) => {
    if (!is24BitFlac(torrent)) return false;
    if (item.scope === "seeding") return seedingIds.has(String(torrentIdOf(torrent)));
    return true;
  });
  for (const torrent of candidates) {
    if (signal.aborted) throw abortError();
    const decision = assessTranscode(group, torrent, torrents);
    const base = {
      groupId: group.id,
      torrentId: torrentIdOf(torrent),
      artist: artistOf(group),
      title: text(group.name || ""),
      url: groupUrl(group.id, torrentIdOf(torrent)),
    };
    if (!decision.show) {
      job.excluded.push({ ...base, reasons: decision.reasons });
      continue;
    }
    const marked = cache.uploads?.[String(base.torrentId)];
    if (marked) {
      job.excluded.push({ ...base, reasons: [markReason(marked)] });
      continue;
    }
    const album = {
      artist: base.artist,
      title: base.title,
      year: group.year ?? null,
      media: text(torrent.media),
      label: text(torrent.remasterRecordLabel || group.recordLabel || ""),
      catalogueNumber: text(torrent.remasterCatalogueNumber || group.catalogueNumber || ""),
      editionTitle: text(torrent.remasterTitle || ""),
      description: text(torrent.description || ""),
      storeLinks: sourceStoreLinks(torrent.description),
      musicInfo: group.musicInfo || null,
      releaseType: group.releaseTypeName || group.releaseType || null,
    };
    const upload = await reviewUpload(album, signal, hooks);
    if (upload.blocked.length) {
      job.excluded.push({ ...base, reasons: upload.blocked });
      continue;
    }
    const warnings = [...upload.warnings, ...decision.suspect, ...(decision.editionNotes || [])];
    let offers = [];
    try {
      offers = hooks?.lookupOfficialSixteenBit
        ? await hooks.lookupOfficialSixteenBit({ ...album, torrentId: base.torrentId }, signal)
        : await defaultOfficialLookup(album, signal);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
    }
    const official = officialSixteenBitWarning(album.media, offers);
    if (official) warnings.push(official);
    let requests = [];
    try {
      const found = await findOpenRequests(client, album, signal);
      requests = (found || []).map((request) => ({
        ...request,
        bountyText: formatBounty(request.bounty),
      }));
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
      requests = [];
    }
    const seeding = seedingKnown ? seedingIds.has(String(base.torrentId)) || job.seedingIds.includes(String(base.torrentId)) : null;
    let files = null;
    if (job.filesByHash && seeding) {
      try {
        const hash = await resolveInfoHash(torrent, rawClient, signal, hooks, job);
        if (hash) files = classifyQbitTorrent(job.filesByHash.get(hash));
        else warnings.push("The info hash was not available, so qBittorrent was not checked.");
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
        warnings.push("qBittorrent was not checked for this torrent.");
      }
    }
    job.opportunities.push(opportunityFrom(group, torrent, null, seeding, decision, warnings, requests, files));
  }
  const sixteenBitIds = job.excluded
    .filter((entry) => String(entry.groupId) === String(group.id) && (entry.reasons || []).some((reason) => /already has a 16-bit FLAC/i.test(reason)))
    .map((entry) => String(entry.torrentId));
  cache.groups[String(group.id)] = {
    complete: true,
    seenTorrentIds,
    sixteenBitIds,
    checkedAt: Date.now(),
    opportunities: job.opportunities.filter((entry) => String(entry.groupId) === String(group.id)),
  };
  await saveCache(cache);
  return true;
}

function cachedOpportunities(cache) {
  const uploads = cache.uploads || {};
  const items = [];
  for (const entry of Object.values(cache.groups || {})) {
    if (!entry || typeof entry !== "object") continue;
    for (const item of entry.opportunities || []) {
      if (uploads[String(item.torrentId)]) continue;
      items.push({ ...item, cached: true });
    }
  }
  return items;
}

function queueOpenGroups(job, cache) {
  const uploads = cache.uploads || {};
  for (const [groupId, entry] of Object.entries(cache.groups || {})) {
    if (!entry || typeof entry !== "object") continue;
    const open = (entry.opportunities || [])
      .filter((item) => item?.torrentId && !uploads[String(item.torrentId)])
      .map((item) => String(item.torrentId));
    const again = (entry.sixteenBitIds || [])
      .map(String)
      .filter((id) => id && !uploads[id] && !open.includes(id));
    if (open.length) rememberGroup(job, groupId, open, "seeding");
    if (again.length) rememberGroup(job, groupId, again, "seeding", { recheck: true });
  }
}

function markReason(record) {
  return `Marked as uploaded. The 16-bit torrent is ${record.uploadedTorrentId}.`;
}

function torrentIdText(value) {
  const id = String(value ?? "").trim();
  return /^[1-9]\d*$/.test(id) ? id : "";
}

function latestJob() {
  if (activeId && jobs.has(activeId)) return jobs.get(activeId);
  return [...jobs.values()].sort((left, right) => (right.startedAt || 0) - (left.startedAt || 0))[0] || null;
}

export async function markTranscodeUploaded(sourceTorrentId, uploadedTorrentId) {
  const source = torrentIdText(sourceTorrentId);
  const uploaded = torrentIdText(uploadedTorrentId);
  if (!source || !uploaded) throw new Error("Enter the RED torrent ID of the new 16-bit.");
  if (source === uploaded) throw new Error("Enter the torrent ID of the new 16-bit, not the 24-bit source.");
  const cache = await readCache();
  const job = latestJob();
  const live = (job?.opportunities || []).find((item) => String(item.torrentId) === source);
  let saved = null;
  for (const entry of Object.values(cache.groups || {})) {
    saved = (entry.opportunities || []).find((item) => String(item.torrentId) === source) || saved;
  }
  const previous = cache.uploads?.[source];
  if (!live && !saved && !previous) throw new Error("That opportunity is not in the current transcode list.");
  const record = {
    sourceTorrentId: source,
    uploadedTorrentId: uploaded,
    groupId: String((live || saved || previous).groupId || ""),
    markedAt: Date.now(),
  };
  cache.uploads[source] = record;
  for (const entry of Object.values(cache.groups || {})) {
    entry.opportunities = (entry.opportunities || []).filter((item) => String(item.torrentId) !== source);
  }
  await saveCache(cache);
  if (job) {
    const current = live || saved || previous;
    job.opportunities = (job.opportunities || []).filter((item) => String(item.torrentId) !== source);
    job.excluded = (job.excluded || []).filter((item) => String(item.torrentId) !== source);
    job.excluded.push({
      groupId: record.groupId,
      torrentId: source,
      artist: current.artist || "",
      title: current.title || "",
      url: current.url || "",
      reasons: [markReason(record)],
    });
    await saveJob(job);
  }
  return job ? publicJob(job) : null;
}

async function runScan(job, config, provided, hooks) {
  const signal = job.controller.signal;
  const rawClient = provided?.redacted || new GazelleClient("redacted", config.keys.redacted);
  const client = readOnlyClient(rawClient, job);
  job.filesByHash = null;
  if (job.sources.includes("seeding")) {
    try {
      if (hooks?.qbitTorrents) job.filesByHash = await hooks.qbitTorrents(signal);
      else if (qbitConfigured(config.keys)) job.filesByHash = await qbitTorrents(config.keys, fetch, signal);
    } catch (error) {
      if (signal.aborted || error?.name === "AbortError" || isRetryableTranscodeError(error)) throw error;
      job.notes.push("qBittorrent could not be checked.");
    }
  }
  const cache = await readCache();
  if (!job.preloaded) {
    const known = new Set(job.opportunities.map((item) => String(item.torrentId)));
    for (const item of cachedOpportunities(cache)) {
      if (known.has(String(item.torrentId))) continue;
      job.opportunities.push(item);
    }
    job.preloaded = true;
  }
  queueOpenGroups(job, cache);
  job.status = "running";
  if (job.sources.includes("seeding") && !job.listing.seedingDone && !job.capped) {
    await listSeeding(job, client, cache, signal);
    if (!job.capped) job.listing.seedingDone = true;
  }
  for (const item of job.queue) {
    for (const id of item.seedingTorrentIds || []) {
      if (!job.seedingIds.includes(id)) job.seedingIds.push(id);
    }
  }
  if (job.sources.includes("browse") && !job.listing.browseDone && !job.capped) {
    await listBrowse(job, client, cache, signal);
    if (!job.capped) job.listing.browseDone = true;
  }
  job.total = job.queue.length;
  await saveJob(job);
  while (job.cursor < job.queue.length) {
    if (signal.aborted) throw abortError();
    if (job.capped) break;
    const item = job.queue[job.cursor];
    let finished = false;
    try {
      finished = await checkGroup(job, client, rawClient, cache, item, signal, hooks);
    } catch (error) {
      if (!error?.cap) throw error;
      job.capped = true;
      finished = false;
    }
    if (!finished || job.capped) break;
    job.cursor += 1;
    job.checked = job.cursor;
    job.message = `Checked ${job.checked} of ${job.total} groups.`;
    await saveJob(job);
  }
  const found = job.opportunities.length;
  if (job.capped) {
    job.message = `Stopped at the API call cap after ${count(job.apiCalls, "request")}. Resume to continue. ${found} so far.`;
  } else if (found) {
    job.message = `Checked ${count(job.checked, "group")}. Found ${found}.`;
  } else {
    job.message = `Checked ${count(job.checked, "group")}. No 24-bit edition still needs a 16-bit FLAC.`;
  }
  job.finishedAt = Date.now();
  await saveJob(job);
  job.status = job.capped ? "interrupted" : "done";
  await saveJob(job);
}

function finishJob(job, error) {
  if (job.status === "cancelled") return;
  if (error?.name === "AbortError") {
    job.status = "cancelled";
    job.error = null;
    job.message = `Stopped after checking ${job.checked} of ${job.total}.`;
  } else if (isRetryableTranscodeError(error)) {
    job.status = "interrupted";
    job.error = null;
    job.message = "Redacted or qBittorrent asked Gaplist to wait. Resume to continue.";
  } else if (error) {
    job.status = "error";
    job.error = error.message;
    job.message = error.message;
  }
  job.finishedAt = Date.now();
}

function publicJob(job) {
  if (!job) return null;
  const copy = { ...job };
  delete copy.controller;
  delete copy.filesByHash;
  copy.copyTorrentIds = torrentIdsToCopy(copy.opportunities);
  return copy;
}

function blankListing() {
  return {
    seedingOffset: 0,
    scannedFirst: false,
    seedingDone: false,
    browseDone: false,
    newest: false,
    random: false,
  };
}

function normalizeSources(input) {
  const requested = Array.isArray(input?.sources) ? input.sources : ["seeding"];
  const sources = requested.filter((source) => source === "seeding" || source === "browse");
  return sources.length ? [...new Set(sources)] : ["seeding"];
}

function clampGroups(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_GROUPS;
  return Math.min(MAX_GROUPS_CAP, Math.max(1, Math.round(number)));
}

async function loadLatest() {
  if (importedLatest) return;
  importedLatest = true;
  const saved = await readJson(scanFile(), null);
  if (!saved?.id || jobs.has(saved.id)) return;
  if (saved.status === "running" || saved.status === "queued") {
    saved.status = "interrupted";
    saved.message = "This transcode search stopped because Gaplist was restarted.";
    await writeJson(scanFile(), saved);
  }
  jobs.set(saved.id, {
    ...saved,
    queue: Array.isArray(saved.queue) ? saved.queue : [],
    opportunities: Array.isArray(saved.opportunities) ? saved.opportunities : [],
    excluded: Array.isArray(saved.excluded) ? saved.excluded : [],
    notes: Array.isArray(saved.notes) ? saved.notes : [],
    seedingIds: Array.isArray(saved.seedingIds) ? saved.seedingIds : [],
    listing: saved.listing || blankListing(),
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

export async function transcodeAvailable(config = null) {
  const resolved = config || await readConfig();
  return Boolean(resolved.keys?.redacted);
}

export async function latestTranscodeScan() {
  await loadLatest();
  if (activeId && jobs.has(activeId)) return publicJob(jobs.get(activeId));
  const memory = [...jobs.values()].sort((left, right) => right.startedAt - left.startedAt)[0];
  if (memory) return publicJob(memory);
  const saved = await readJson(scanFile(), null);
  return saved?.id ? publicJob(saved) : null;
}

export async function getTranscodeScan(id) {
  await loadLatest();
  if (jobs.has(id)) return publicJob(jobs.get(id));
  const saved = await readJson(scanFile(), null);
  return saved?.id === id ? publicJob(saved) : null;
}

export async function waitForTranscodeScan(id) {
  const run = runs.get(id);
  if (run) await run.catch(() => undefined);
  await writeQueue.catch(() => undefined);
  return getTranscodeScan(id);
}

export function cancelTranscodeScan(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.message = `Stopped after checking ${job.checked} of ${job.total}.`;
    job.finishedAt = Date.now();
    saveJob(job).catch((error) => logError(`Could not save the transcode search: ${error.message}`));
  }
  return true;
}

function launch(job, config, clients) {
  const hooks = hooksByJob.get(job.id) || {};
  log(`[transcode ${shortId(job.id)}] Started a read-only search for 24-bit FLAC editions with no 16-bit FLAC.`);
  return trackRun(job, runScan(job, config, clients, hooks).catch((error) => {
    finishJob(job, error);
  }).finally(async () => {
    if (activeId === job.id && job.status !== "queued" && job.status !== "running") activeId = null;
    const id = shortId(job.id);
    const elapsed = duration(job.startedAt, job.finishedAt);
    if (job.status === "cancelled") log(`[transcode ${id}] Stopped after checking ${job.checked} of ${count(job.total, "group")} (${elapsed}).`);
    else if (job.status === "interrupted") log(`[transcode ${id}] Paused after checking ${job.checked} of ${count(job.total, "group")}. Resume to continue.`);
    else if (job.status === "error") logError(`[transcode ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
    else log(`[transcode ${id}] Finished in ${elapsed}. Checked ${count(job.checked, "group")}, found ${job.opportunities.length}.`);
    await saveJob(job);
  }));
}

export async function startTranscodeScan(input = {}, hooks = {}) {
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A transcode search is already running.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for transcode opportunities.");
    const maxGroups = clampGroups(input.maxGroups);
    const job = {
      id: randomUUID(),
      status: "queued",
      message: "Queued.",
      error: null,
      sources: normalizeSources(input),
      media: text(input.media || ""),
      year: text(input.year || ""),
      maxGroups,
      maxApiCalls: Number(input.maxApiCalls) > 0 ? Math.round(Number(input.maxApiCalls)) : Math.max(80, maxGroups * 4),
      apiCalls: 0,
      capped: false,
      checked: 0,
      total: 0,
      skippedCached: 0,
      cursor: 0,
      queue: [],
      opportunities: [],
      excluded: [],
      notes: [],
      seedingIds: [],
      listing: {
        ...blankListing(),
        seedingOffset: 0,
      },
      preloaded: false,
      startedAt: Date.now(),
      finishedAt: null,
      controller: new AbortController(),
    };
    const cache = await readCache();
    job.listing.seedingOffset = cache.seedingOffset || 0;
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

export async function resumeTranscodeScan(id, hooks = {}) {
  await loadLatest();
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A transcode search is already running.");
  }
  const job = jobs.get(id);
  if (!job) throw new Error("That transcode search was not found.");
  if (!["cancelled", "interrupted", "error"].includes(job.status)) {
    throw new Error("That transcode search cannot be resumed.");
  }
  starting = true;
  try {
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for transcode opportunities.");
    job.status = "queued";
    job.error = null;
    job.capped = false;
    job.message = "Resuming.";
    job.finishedAt = null;
    job.controller = new AbortController();
    if (!job.listing) job.listing = blankListing();
    hooksByJob.set(job.id, hooks);
    activeId = job.id;
    log(`[transcode ${shortId(job.id)}] Resumed after checking ${job.checked} of ${count(job.total, "group")}.`);
    await saveJob(job);
    launch(job, config, hooks.clients);
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export function resetTranscodeState() {
  jobs.clear();
  runs.clear();
  hooksByJob.clear();
  activeId = null;
  starting = false;
  importedLatest = false;
  writeQueue = Promise.resolve();
}
