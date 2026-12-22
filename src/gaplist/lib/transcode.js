import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient, TRACKERS } from "./gazelle.js";
import { parseTorrentFileList, readTorrentBytes } from "./torrent-download.js";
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
import { formatBounty, matchingRequests } from "./trust-checks.js";
import { log, logError, shortId, duration, count } from "./log.js";

export { PATH_LIMIT };
export const DEFAULT_MAX_GROUPS = 40;
export const DEFAULT_MAX_API_CALLS = 2000;
export const MIN_MAX_API_CALLS = 50;
export const RECHECK_LIMIT = 10;
export const OPEN_LIMIT = 20;
const CARRIED_LIMIT = 200;
const RECHECK_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_GROUPS_CAP = 1000;
const PAGE_SIZE = 500;
const BROWSE_PAGE_SIZE = 50;
const NEWEST_CACHED_PAGE_STOP = 5;
const EMPTY_BROWSE_PAGE_STOP = 40;
const BROWSE_HINT_PAGES = 20;
const BROWSE_HINT_RATE = 0.03;
const CACHE_BACKUP_KEEP = 3;
const MEDIA_HINT = "Most 24-bit WEB already has a 16-bit. Try Media = Vinyl or SACD for more opportunities.";
export const TRANSCODE_MEDIA = ["CD", "WEB", "Vinyl", "SACD", "DVD", "Blu-Ray", "Cassette", "Soundboard", "DAT"];
const MEDIA_ALIASES = new Map([
  ["cd", "CD"],
  ["web", "WEB"],
  ["vinyl", "Vinyl"],
  ["sacd", "SACD"],
  ["dvd", "DVD"],
  ["blu-ray", "Blu-Ray"],
  ["bluray", "Blu-Ray"],
  ["blu ray", "Blu-Ray"],
  ["cassette", "Cassette"],
  ["soundboard", "Soundboard"],
  ["dat", "DAT"],
]);
const SAVE_EVERY_MS = 5000;
const CALL_ACTIONS = ["torrentgroup", "comments", "requests", "download", "browse", "user_torrents"];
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
let saveTimer = null;
let pendingJob = null;
let pendingCache = null;
let liveCache = null;
let cacheWrite = Promise.resolve();
const SKIP_REASONS = new Set(["", "bad spectrogram", "not interested", "other"]);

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

function queueKind(item) {
  if (item?.kind === "open" || item?.kind === "recheck" || item?.kind === "new" || item?.kind === "carried") return item.kind;
  return item?.recheck ? "recheck" : "new";
}

function pendingCount(job, kind) {
  return job.queue.filter((item) => queueKind(item) === kind).length;
}

function queueCounts(job) {
  return {
    new: pendingCount(job, "new"),
    open: pendingCount(job, "open"),
    recheck: pendingCount(job, "recheck"),
  };
}

function checkedCounts(job) {
  const counts = { new: 0, open: 0, recheck: 0 };
  for (const item of job.queue.slice(0, job.cursor)) counts[queueKind(item)] += 1;
  return counts;
}

function breakdownText(counts) {
  return `${counts.new} new, ${counts.open} open from earlier runs, ${counts.recheck} rechecks`;
}

function carriedOverText(job) {
  const carried = Number(job?.carriedOver) || 0;
  return carried ? `${carried} groups carried over from an earlier run` : "";
}

function checkingMessage(job) {
  const counts = job.counts || queueCounts(job);
  const carried = carriedOverText(job);
  return [`Checking ${job.total} groups: ${breakdownText(counts)}.`, carried].filter(Boolean).join(" ");
}

function progressMessage(job) {
  const total = job.counts || queueCounts(job);
  const checked = checkedCounts(job);
  const line = `Checked ${job.checked} of ${job.total} (new ${checked.new}/${total.new}, open ${checked.open}/${total.open}, rechecks ${checked.recheck}/${total.recheck})`;
  const carried = carriedOverText(job);
  return carried ? `${line} · ${carried}` : line;
}

function refreshQueueStats(job) {
  job.counts = queueCounts(job);
  job.total = job.queue.length;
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

function tagText(value) {
  if (Array.isArray(value)) return value.map((item) => text(item?.name || item)).filter(Boolean).join(" ");
  return text(value);
}

function mentionsMqa(group, torrent) {
  return /\bMQA\b/i.test([
    torrent?.remasterTitle,
    group?.name,
    group?.title,
    tagText(torrent?.tags),
    tagText(group?.tags),
    torrent?.description,
  ].map((item) => String(item || "")).join("\n"));
}

function listedRates(body) {
  const found = new Set();
  const add = (value) => {
    const rate = rateNumber(value);
    if (rate) found.add(rate);
  };
  const source = String(body || "");
  for (const match of source.matchAll(/(\d{2,3}(?:\.\d+)?)\s*k(?:hz)?\b/gi)) add(match[1]);
  for (const match of source.matchAll(/\b(22050|32000|44100|48000|64000|88200|96000|176400|192000)\s*hz\b/gi)) {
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
  for (const match of source.matchAll(/\b24\s*[-/]\s*(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\b/gi)) add(match[1]);
  for (const match of source.matchAll(/\b(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\s*[-/]\s*24\b/gi)) add(match[1]);
  return found;
}

function hybridSource(torrent) {
  const description = String(torrent?.description || "");
  const rateText = `${torrent?.fileList || ""}\n${description}`
    .replace(/converts to\s+\d+(?:\.\d+)?\s*k(?:hz)?/gi, " ")
    .replace(/downsample[sd]?\s+to\s+\d+(?:\.\d+)?\s*k(?:hz)?/gi, " ");
  if (/\bhybrid\b/i.test(description)) return true;
  if (/some tracks.{0,80}16[\s-]?bit|16[\s-]?bit tracks|tracks\s+\d+.{0,40}16[\s-]?bit/i.test(description)) return true;
  return listedRates(rateText).size > 1;
}

function noSeeders(torrent) {
  if (torrent?.seeders === undefined || torrent?.seeders === null || torrent?.seeders === "") return false;
  return Number(torrent.seeders) === 0;
}

export function vinylLineage(description) {
  const body = text(description);
  if (!body) return "";
  const match = body.match(/lineage[:\s-]+([\s\S]*)/i);
  const source = (match?.[1] || body).trim();
  return source.slice(0, 300);
}

function unknownRelease(group, torrent) {
  const title = text(torrent?.remasterTitle || "");
  const release = text(group?.releaseTypeName || group?.releaseType || "");
  return /unknown release/i.test(title) || /^unknown$/i.test(title) || /unknown release/i.test(release);
}

function multichannel(group, torrent) {
  return /\b(?:5\.1|7\.1|quad|surround)\b/i.test([
    torrent?.remasterTitle,
    torrent?.media,
    torrent?.description,
    group?.name,
  ].map((item) => String(item || "")).join("\n"));
}

function opticalMedia(torrent) {
  return /^(?:dvd|dvd-r|blu-?ray)$/i.test(String(torrent?.media || "").trim());
}

function vinylSideNumbering(torrent) {
  return parseTorrentFileList(torrent?.fileList).some((name) => {
    const base = String(name).split(/[/\\]/).pop() || "";
    if (!/\.(?:flac|wav|ape|wv|mp3|m4a|aiff?)$/i.test(base)) return false;
    return /^[A-D]\d{1,2}(?:$|[\s._\-)\]])/i.test(base);
  });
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
  if (has16) reasons.push("This edition already has a 16-bit FLAC. Rule 2.11.2.6.1: 44.1 and 48 kHz 16-bit FLACs are one tier.");
  if (mentionsMqa(group, torrent)) reasons.push("MQA (rule 2.13.3): no transcodes of MQA, including 24-to-16-bit.");
  if (hybridSource(torrent)) reasons.push("Hybrid source: the 16-bit tracks can't be changed, and a straight transcode would change them. Rules 2.11.1.3 and 2.11.2.3.");
  if (noSeeders(torrent)) reasons.push("No seeders, can't be downloaded. Rule 2.2.8.");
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
  const vinyl = /^vinyl$/i.test(String(torrent?.media || ""));
  if (vinyl) {
    editionNotes.push("vinyl: check for clicks and pops before converting");
    editionNotes.push("Rule 2.5.6: copy the rip lineage into your description");
  }
  if (multichannel(group, torrent)) editionNotes.push("Rule 2.7.3 / 2.11.3.1: keep every channel; no downmix.");
  if (opticalMedia(torrent)) editionNotes.push("Rule 2.11.2.5: a direct 16-bit rip from the disc can trump a downsampled 16-bit.");
  if (unknownRelease(group, torrent)) editionNotes.push("Rule 2.1.22: the 16-bit will also be an Unknown Release.");
  if (/^web$/i.test(String(torrent?.media || "")) && (sampleRate?.khz === 44.1 || sampleRate?.khz === 48)) {
    editionNotes.push(`Rule 2.11.2.6.3: the 16-bit stays at ${sampleRate.khz} kHz.`);
  }
  if (near16) {
    editionNotes.push(`A 16-bit FLAC exists in a near-identical edition (${editionWarningText(near16, group)}). Check it is a different edition before uploading.`);
  }
  if (vinylSideNumbering(torrent)) {
    editionNotes.push("Vinyl side numbering (A1, B1...): caesura's verify refuses these unless the files have a DISCNUMBER tag, so this one may fail in caesura.");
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
    lineage: vinyl ? vinylLineage(torrent?.description) : "",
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
  const lookup = () => (hooks?.generatedContent
    ? hooks.generatedContent(album, signal)
    : checkGeneratedContent(album, signal));
  try {
    generated = await lookup();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === "AbortError") {
      try {
        generated = await lookup();
      } catch (retryError) {
        if (signal?.aborted) throw retryError;
      }
    }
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
      job.apiCallsTotal = (Number(job.apiCallsTotal) || 0) + 1;
      noteCall(job, params?.action);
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
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, file);
}

function emptyCallCounts() {
  return Object.fromEntries(CALL_ACTIONS.map((action) => [action, 0]));
}

function noteCall(job, action) {
  if (!job.apiCallsByAction) job.apiCallsByAction = emptyCallCounts();
  const key = String(action || "");
  job.apiCallsByAction[key] = (Number(job.apiCallsByAction[key]) || 0) + 1;
}

function callSummary(job) {
  const counts = job.apiCallsByAction || emptyCallCounts();
  return CALL_ACTIONS.map((action) => `${action} ${Number(counts[action]) || 0}`).join(", ");
}

function jobOwnsScanFile(job) {
  return Boolean(job) && (!activeId || activeId === job.id);
}

function saveJob(job) {
  if (!jobOwnsScanFile(job)) return writeQueue;
  const copy = { ...job };
  delete copy.controller;
  delete copy.filesByHash;
  delete copy.filesByRedId;
  writeQueue = writeQueue.then(() => {
    if (!jobOwnsScanFile(job)) return undefined;
    return writeJson(scanFile(), copy);
  }).catch((error) => {
    logError(`Could not save the transcode search: ${error.message}`);
  });
  return writeQueue;
}

function queueCacheSave(cache) {
  const next = cacheWrite.then(() => writeCacheFile(cache));
  cacheWrite = next.catch((error) => {
    logError(`Could not save the transcode cache: ${error.message}`);
  });
  return next;
}

function scheduleSave(job, cache) {
  if (job && activeId && activeId !== job.id) return cacheWrite;
  if (cache) {
    pendingCache = cache;
    queueCacheSave(cache);
  }
  if (job) pendingJob = job;
  if (job && !saveTimer) {
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSaves().catch((error) => logError(`Could not save the transcode search: ${error.message}`));
    }, SAVE_EVERY_MS);
  }
  return cacheWrite;
}

async function flushSaves(job = null, cache = null) {
  if (job && activeId && activeId !== job.id) {
    await cacheWrite;
    await writeQueue;
    return;
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const nextCache = cache || pendingCache;
  const nextJob = job || pendingJob;
  if (!job || !pendingJob || pendingJob.id === job.id) pendingJob = null;
  if (!job || !pendingCache || pendingCache === cache || pendingCache === nextCache) pendingCache = null;
  if (nextCache) await saveCache(nextCache);
  else await cacheWrite;
  if (nextJob && jobOwnsScanFile(nextJob)) await saveJob(nextJob);
  await writeQueue;
}

export async function flushTranscodeSaves() {
  await flushSaves();
}

async function readCache() {
  const saved = await readJson(cacheFile(), null);
  if (!saved || typeof saved !== "object") return { groups: {}, uploads: {}, skips: {}, pending: {}, seedingOffset: 0, browsePage: 1 };
  if (!saved.groups || typeof saved.groups !== "object") saved.groups = {};
  if (!saved.uploads || typeof saved.uploads !== "object") saved.uploads = {};
  if (!saved.skips || typeof saved.skips !== "object") saved.skips = {};
  if (!saved.pending || typeof saved.pending !== "object") saved.pending = {};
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

function cacheBackupFile(index = 0) {
  return index ? `${cacheFile()}.bak.${index}` : `${cacheFile()}.bak`;
}

function localDay(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

async function fileExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function backupTranscodeCache({ force = false } = {}) {
  const file = cacheFile();
  if (!(await fileExists(file))) return null;
  const bak = cacheBackupFile();
  if (!force && await fileExists(bak)) {
    const stat = await fs.stat(bak);
    if (localDay(stat.mtime) === localDay()) return bak;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.rm(cacheBackupFile(CACHE_BACKUP_KEEP - 1), { force: true });
  for (let index = CACHE_BACKUP_KEEP - 2; index >= 1; index -= 1) {
    const from = cacheBackupFile(index);
    if (await fileExists(from)) await fs.rename(from, cacheBackupFile(index + 1));
  }
  if (await fileExists(bak)) await fs.rename(bak, cacheBackupFile(1));
  await fs.copyFile(file, bak);
  return bak;
}

async function writeCacheFile(cache) {
  await backupTranscodeCache();
  await writeJson(cacheFile(), cache);
}

async function saveCache(cache) {
  await queueCacheSave(cache);
}

export async function saveTranscodeCache(cache) {
  await saveCache(cache);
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

function kindLimit(job, kind) {
  if (kind === "open") return OPEN_LIMIT;
  if (kind === "recheck") return RECHECK_LIMIT;
  if (kind === "carried") return CARRIED_LIMIT;
  return job.maxGroups;
}

function rememberGroup(job, groupId, seedingTorrentIds, scope, options = {}) {
  const id = String(groupId);
  const ids = [...new Set((seedingTorrentIds || []).map(String).filter(Boolean))];
  const kind = options.kind || (options.recheck ? "recheck" : "new");
  const existing = job.queue.find((item) => item.groupId === id);
  if (existing) {
    existing.seedingTorrentIds = [...new Set([...existing.seedingTorrentIds, ...ids])];
    if (scope === "any") existing.scope = "any";
    return "kept";
  }
  if (pendingCount(job, kind) >= kindLimit(job, kind)) return "full";
  job.queue.push({
    groupId: id,
    scope,
    seedingTorrentIds: ids,
    kind,
    recheck: kind === "recheck",
    media: normalizeMediaList(options.media),
  });
  return "added";
}

function isSkipped(cache, torrentId) {
  return Boolean(cache?.skips?.[String(torrentId)]);
}

function cachedGroupState(entry, uploads = {}, skips = {}) {
  const open = (entry?.opportunities || []).some((opportunity) => opportunity?.torrentId && !uploads[String(opportunity.torrentId)] && !skips[String(opportunity.torrentId)]);
  const waiting = (entry?.sixteenBitIds || []).some((id) => !uploads[String(id)]);
  return { open, waiting };
}

function skipKnownGroup(cache, groupId) {
  const entry = cache.groups[String(groupId)];
  if (!entry?.complete) return false;
  const state = cachedGroupState(entry, cache.uploads, cache.skips);
  return state.open || state.waiting;
}

function cacheCovers(entry, item, uploads = {}, skips = {}) {
  if (!entry?.complete) return false;
  const open = (entry.opportunities || []).some((opportunity) => opportunity?.torrentId && !uploads[String(opportunity.torrentId)] && !skips[String(opportunity.torrentId)]);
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
  while (pendingCount(job, "new") < job.maxGroups) {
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
    const full = absorbSeedingPage(job, cache, rows);
    job.message = `Looking through seeding torrents. ${pendingCount(job, "new")} new groups to check.`;
    scheduleSave(job, cache);
    if (!rows.length || rows.length < PAGE_SIZE) {
      job.listing.seedingOffset = 0;
      cache.seedingOffset = 0;
      break;
    }
    if (full) break;
    offset += PAGE_SIZE;
    job.listing.seedingOffset = offset;
    cache.seedingOffset = offset;
    if (pendingCount(job, "new") >= job.maxGroups) break;
  }
  scheduleSave(job, cache);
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
    if (!byGroup.has(key)) byGroup.set(key, { ids: [], media: [] });
    byGroup.get(key).ids.push(String(torrentId));
    if (row.media) byGroup.get(key).media.push(row.media);
  }
  let full = false;
  for (const [groupId, grouped] of byGroup) {
    const torrentIds = grouped.ids;
    const item = { groupId, scope: "seeding", seedingTorrentIds: torrentIds };
    const covered = cacheCovers(cache.groups[groupId], item, cache.uploads, cache.skips);
    const queued = job.queue.some((entry) => entry.groupId === groupId && torrentIds.every((id) => entry.seedingTorrentIds.includes(id)));
    if (covered || queued) {
      if (covered && !job.queue.some((entry) => entry.groupId === groupId)) job.skippedCached += 1;
      continue;
    }
    if (skipKnownGroup(cache, groupId) && !job.queue.some((entry) => entry.groupId === groupId)) {
      job.skippedCached += 1;
      continue;
    }
    const result = rememberGroup(job, groupId, torrentIds, "seeding", { kind: "new", media: grouped.media });
    if (result === "full") full = true;
  }
  return full;
}

function browseResults(response) {
  return Array.isArray(response?.results) ? response.results : [];
}

function browseSameEdition(left, right, group) {
  return sameEdition(editionOf(left, group), editionOf(right, group));
}

function browseFieldsPresent(torrents) {
  return torrents.every((torrent) => torrent && torrent.format && torrent.encoding && torrent.media);
}

function browseGroupDecided(item) {
  const torrents = Array.isArray(item?.torrents) ? item.torrents : null;
  if (!torrents || !browseFieldsPresent(torrents)) return null;
  const group = {
    year: item.groupYear ?? item.year,
    recordLabel: item.recordLabel || item.groupRecordLabel || "",
    catalogueNumber: item.catalogueNumber || item.groupCatalogueNumber || "",
  };
  const twentyFour = torrents.filter((torrent) => is24BitFlac(torrent));
  if (!twentyFour.length) return null;
  const decided = twentyFour.every((torrent) => torrents.some((other) => {
    if (String(torrentIdOf(other) ?? "") === String(torrentIdOf(torrent) ?? "")) return false;
    if (!is16BitFlac(other)) return false;
    return browseSameEdition(torrent, other, group);
  }));
  if (!decided) return false;
  return {
    seenTorrentIds: torrents.map((torrent) => String(torrentIdOf(torrent) ?? "")).filter(Boolean),
    sixteenBitIds: twentyFour.map((torrent) => String(torrentIdOf(torrent) ?? "")).filter(Boolean),
  };
}

function browseHitRate(job) {
  const seen = Number(job.browseGroupsSeen) || 0;
  if (!seen) return 0;
  return (Number(job.browseNewFound) || 0) / seen;
}

function mediaLabel(media) {
  return media === "Blu-Ray" ? "Blu-ray" : media;
}

function browseProgressLine(job, page, media = "") {
  const seen = Number(job.browseGroupsSeen) || 0;
  const found = Number(job.browseNewFound) || 0;
  const rate = seen ? (found / seen) * 100 : 0;
  const rateText = Number.isInteger(rate) ? String(rate) : rate.toFixed(1);
  const calls = Number(job.apiCallsTotal ?? job.apiCalls) || 0;
  const mediaText = media ? ` · ${mediaLabel(media)}` : "";
  return `browse page ${page}${mediaText} · groups seen ${seen} · new ${found} (hit rate ${rateText}%) · calls ${calls}`;
}

function mediaTokens(value) {
  if (Array.isArray(value)) return value.flatMap(mediaTokens);
  const item = String(value || "").trim();
  return item ? [item] : [];
}

function normalizeMediaList(value) {
  const seen = new Set();
  for (const item of mediaTokens(value)) {
    const key = item.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    const mapped = MEDIA_ALIASES.get(key) || MEDIA_ALIASES.get(key.replace(/ /g, "-"));
    if (mapped) seen.add(mapped);
  }
  return TRANSCODE_MEDIA.filter((item) => seen.has(item));
}

function browseMediaChoices(job) {
  const selected = normalizeMediaList(job?.media);
  if (!selected.length || selected.length === TRANSCODE_MEDIA.length) return [""];
  return selected;
}

function mediaHasFilter(job) {
  return browseMediaChoices(job)[0] !== "";
}

function mediaAllowed(job, media) {
  if (!mediaHasFilter(job)) return true;
  const wanted = normalizeMediaList(media)[0] || "";
  return Boolean(wanted) && browseMediaChoices(job).includes(wanted);
}

function visibleOpportunities(job, opportunities = job?.opportunities) {
  return (opportunities || []).filter((item) => mediaAllowed(job, item.media));
}

function torrentMediaList(torrents) {
  return normalizeMediaList((torrents || []).filter((torrent) => is24BitFlac(torrent)).map((torrent) => torrent.media));
}

function pendingMedia(entry, cache, groupId) {
  const stored = normalizeMediaList(entry?.media);
  if (stored.length) return stored;
  const group = cache?.groups?.[String(groupId)];
  const fromGroup = normalizeMediaList(group?.media24);
  if (fromGroup.length) return fromGroup;
  return normalizeMediaList((group?.opportunities || []).map((item) => item.media));
}

function pendingMatchesRun(entry, cache, groupId, job) {
  if (!mediaHasFilter(job)) return true;
  const media = pendingMedia(entry, cache, groupId);
  return media.some((item) => browseMediaChoices(job).includes(item));
}

function mediaStateKey(media) {
  return media || "any";
}

function blankMediaBrowse() {
  return {
    newest: false,
    random: false,
    browsePage: 1,
    randomPage: 1,
    newestCachedPages: 0,
    newestEmptyPages: 0,
    randomEmptyPages: 0,
  };
}

function ensureMediaBrowse(job) {
  if (!job.listing) job.listing = blankListing();
  if (!job.listing.mediaBrowse || typeof job.listing.mediaBrowse !== "object") job.listing.mediaBrowse = {};
  const choices = browseMediaChoices(job);
  const inherit = choices.length === 1 && !Object.keys(job.listing.mediaBrowse).length;
  for (const media of choices) {
    const key = mediaStateKey(media);
    const saved = job.listing.mediaBrowse[key];
    if (saved && typeof saved === "object") {
      saved.browsePage = Number(saved.browsePage) || 1;
      saved.randomPage = Number(saved.randomPage) || 1;
      saved.newestCachedPages = Number(saved.newestCachedPages) || 0;
      saved.newestEmptyPages = Number(saved.newestEmptyPages) || 0;
      saved.randomEmptyPages = Number(saved.randomEmptyPages) || 0;
      saved.newest = Boolean(saved.newest);
      saved.random = Boolean(saved.random);
      continue;
    }
    job.listing.mediaBrowse[key] = inherit ? {
      newest: Boolean(job.listing.newest),
      random: Boolean(job.listing.random),
      browsePage: Number(job.listing.browsePage) || 1,
      randomPage: Number(job.listing.randomPage) || 1,
      newestCachedPages: Number(job.listing.newestCachedPages) || 0,
      newestEmptyPages: Number(job.listing.newestEmptyPages) || 0,
      randomEmptyPages: Number(job.listing.randomEmptyPages) || 0,
    } : blankMediaBrowse();
  }
}

function mediaState(job, media) {
  ensureMediaBrowse(job);
  return job.listing.mediaBrowse[mediaStateKey(media)];
}

function syncListingFromMedia(job) {
  const choices = browseMediaChoices(job);
  if (choices.length !== 1) {
    job.listing.newest = choices.every((media) => mediaState(job, media).newest);
    job.listing.random = choices.every((media) => mediaState(job, media).random);
    return;
  }
  const state = mediaState(job, choices[0]);
  job.listing.browsePage = state.browsePage;
  job.listing.randomPage = state.randomPage;
  job.listing.newestCachedPages = state.newestCachedPages;
  job.listing.newestEmptyPages = state.newestEmptyPages;
  job.listing.randomEmptyPages = state.randomEmptyPages;
  job.listing.newest = Boolean(state.newest);
  job.listing.random = Boolean(state.random);
}

function maybeBrowseHint(job) {
  if (mediaHasFilter(job) || job.listing?.mediaHintShown) return;
  if ((Number(job.browsePages) || 0) < BROWSE_HINT_PAGES) return;
  if (browseHitRate(job) >= BROWSE_HINT_RATE) return;
  job.listing.mediaHintShown = true;
  if (!job.notes.includes(MEDIA_HINT)) job.notes.push(MEDIA_HINT);
}

async function checkQueued(job, client, rawClient, cache, signal, hooks) {
  refreshQueueStats(job);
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
    if (cache.pending?.[String(item.groupId)]) delete cache.pending[String(item.groupId)];
    job.cursor += 1;
    job.checked = job.cursor;
    job.message = progressMessage(job);
    scheduleSave(job, cache);
  }
}

async function browseMediaPage(job, client, rawClient, cache, signal, hooks, order, media) {
  const state = mediaState(job, media);
  if (state[order.name]) return "done";
  const pageKey = order.name === "newest" ? "browsePage" : "randomPage";
  const emptyKey = order.name === "newest" ? "newestEmptyPages" : "randomEmptyPages";
  const page = Number(state[pageKey]) || 1;
  let cachedStreak = order.name === "newest" ? (Number(state.newestCachedPages) || 0) : 0;
  let emptyStreak = Number(state[emptyKey]) || 0;
  const label = media ? `${order.name}, ${mediaLabel(media)}` : order.name;
  if (signal.aborted) throw abortError();
  let response = null;
  try {
    const params = {
      action: "browse",
      format: "FLAC",
      encoding: "24bit Lossless",
      order_by: order.orderBy,
      order_way: "desc",
      year: job.year || undefined,
      page,
    };
    if (media) params.media = media;
    response = await limitedRequest(client, params, signal);
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError" || isRetryableTranscodeError(error)) throw error;
    job.notes.push(`Browse (${label}) was skipped: ${error.message}`);
    state[order.name] = true;
    syncListingFromMedia(job);
    return "done";
  }
  if (!response) return "stop";
  const rows = browseResults(response);
  const pageIds = rows.map((row) => String(row.groupId ?? row.groupid ?? row.id ?? "")).filter(Boolean);
  const pageCached = pageIds.length > 0 && pageIds.every((groupId) => cache.groups[groupId]);
  const newBefore = pendingCount(job, "new");
  job.browsePages = (Number(job.browsePages) || 0) + 1;
  job.browseGroupsSeen = (Number(job.browseGroupsSeen) || 0) + pageIds.length;
  let filled = false;
  for (const row of rows) {
    const groupId = String(row.groupId ?? row.groupid ?? row.id ?? "");
    if (!groupId) continue;
    const item = { groupId, scope: "any", seedingTorrentIds: [] };
    if (cacheCovers(cache.groups[groupId], item, cache.uploads, cache.skips) || (skipKnownGroup(cache, groupId) && !job.queue.some((queued) => queued.groupId === groupId))) {
      if (!job.queue.some((queued) => queued.groupId === groupId)) job.skippedCached += 1;
      continue;
    }
    const decided = browseGroupDecided(row);
    if (decided) {
      cache.groups[groupId] = {
        complete: true,
        seenTorrentIds: decided.seenTorrentIds,
        sixteenBitIds: decided.sixteenBitIds,
        checkedAt: Date.now(),
        opportunities: [],
        media24: torrentMediaList(row.torrents),
      };
      job.decidedFromBrowse = (Number(job.decidedFromBrowse) || 0) + 1;
      continue;
    }
    const result = rememberGroup(job, groupId, [], "any", { kind: "new", media: torrentMediaList(row.torrents).length ? torrentMediaList(row.torrents) : media });
    if (result === "added") job.browseNewFound = (Number(job.browseNewFound) || 0) + 1;
    if (result === "full") {
      filled = true;
      break;
    }
  }
  const added = pendingCount(job, "new") - newBefore;
  emptyStreak = added ? 0 : emptyStreak + 1;
  state[emptyKey] = emptyStreak;
  const lastPage = !rows.length
    || rows.length < BROWSE_PAGE_SIZE
    || (Number(response.pages) > 0 && page >= Number(response.pages));
  state[pageKey] = page + 1;
  if (order.name === "newest") {
    cachedStreak = pageCached ? cachedStreak + 1 : 0;
    state.newestCachedPages = cachedStreak;
  }
  syncListingFromMedia(job);
  job.browseProgress = browseProgressLine(job, page, media);
  job.message = job.browseProgress;
  maybeBrowseHint(job);
  scheduleSave(job, cache);
  await checkQueued(job, client, rawClient, cache, signal, hooks);
  if (job.capped) return "stop";
  if (emptyStreak >= EMPTY_BROWSE_PAGE_STOP) {
    const note = `Browse (${label}) stopped: 40 pages in a row had nothing new`;
    if (!job.notes.includes(note)) job.notes.push(note);
    state[order.name] = true;
    syncListingFromMedia(job);
    return "done";
  }
  if (filled || lastPage || checkedCounts(job).new >= job.maxGroups || pendingCount(job, "new") >= job.maxGroups || (order.name === "newest" && cachedStreak >= NEWEST_CACHED_PAGE_STOP)) {
    state[order.name] = true;
    syncListingFromMedia(job);
    return "done";
  }
  return "more";
}

async function listBrowse(job, client, rawClient, cache, signal, hooks) {
  ensureMediaBrowse(job);
  const medias = browseMediaChoices(job);
  const orders = [
    { name: "newest", orderBy: "time" },
    { name: "random", orderBy: "random" },
  ];
  for (const order of orders) {
    if (job.listing[order.name]) continue;
    if (checkedCounts(job).new >= job.maxGroups || job.capped) break;
    if (signal.aborted) throw abortError();
    while (checkedCounts(job).new < job.maxGroups && pendingCount(job, "new") < job.maxGroups && !job.capped) {
      const open = medias.filter((media) => !mediaState(job, media)[order.name]);
      if (!open.length) {
        job.listing[order.name] = true;
        break;
      }
      for (const media of open) {
        if (signal.aborted) throw abortError();
        if (checkedCounts(job).new >= job.maxGroups || pendingCount(job, "new") >= job.maxGroups || job.capped) break;
        const result = await browseMediaPage(job, client, rawClient, cache, signal, hooks, order, media);
        if (result === "stop") return;
      }
    }
    if (
      medias.every((media) => mediaState(job, media)[order.name])
      || checkedCounts(job).new >= job.maxGroups
      || pendingCount(job, "new") >= job.maxGroups
    ) {
      job.listing[order.name] = true;
    }
  }
  scheduleSave(job, cache);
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
    uploadedAt: text(torrent.time || torrent.addedTime || torrent.lastTime || ""),
    folder: decision.conversion?.folder || "",
    longestPath: decision.conversion?.longest || "",
    longestLength: decision.conversion?.longestLength || 0,
    seeding,
    files: files?.status || "",
    filesLabel: files?.label || "",
    zeroDownload: Boolean(files?.zeroDownload),
    warnings,
    lineage: decision.lineage || "",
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
  job.apiCallsTotal = (Number(job.apiCallsTotal) || 0) + 1;
  noteCall(job, "download");
  const bytes = hooks?.readTorrent
    ? await hooks.readTorrent(torrentIdOf(torrent), signal)
    : await readTorrentBytes(rawClient, torrentIdOf(torrent), signal);
  return infoHashFromTorrent(bytes);
}

function qbitMatch(job, torrent) {
  const redId = String(torrentIdOf(torrent) ?? "");
  const mapped = redId && job.filesByRedId instanceof Map ? job.filesByRedId.get(redId) : null;
  if (mapped) {
    job.downloadsAvoided = (Number(job.downloadsAvoided) || 0) + 1;
    return mapped;
  }
  return null;
}

async function cachedOpenRequests(job, client, album, signal) {
  const artist = text(album.artist);
  const key = artist ? `artist:${norm(artist)}` : `title:${norm(album.title)}`;
  if (!job.requestCache || typeof job.requestCache !== "object") job.requestCache = {};
  if (!Object.prototype.hasOwnProperty.call(job.requestCache, key)) {
    const search = artist || album.title;
    const response = typeof client.requestsSearch === "function"
      ? await client.requestsSearch(search, signal)
      : await client.request({
        action: "requests",
        search,
        show_filled: "false",
      }, signal);
    job.requestCache[key] = Array.isArray(response?.results) ? response.results : [];
  }
  return matchingRequests(album, job.requestCache[key], client.tracker?.baseUrl || "https://redacted.sh").map((request) => ({
    ...request,
    bountyText: formatBounty(request.bounty),
  }));
}

async function checkGroup(job, client, rawClient, cache, item, signal, hooks) {
  const known = (cache.groups[String(item.groupId)]?.opportunities || [])[0]
    || job.opportunities.find((entry) => String(entry.groupId) === String(item.groupId));
  job.currentGroup = {
    groupId: String(item.groupId),
    artist: known?.artist || "",
    title: known?.title || `Group ${item.groupId}`,
  };
  if (cacheCovers(cache.groups[item.groupId], item, cache.uploads, cache.skips)) {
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
    scheduleSave(job, cache);
    return true;
  }
  if (!response) return false;
  let group = response.group || {};
  if (!group.id) group.id = item.groupId;
  job.currentGroup = {
    groupId: String(group.id),
    artist: artistOf(group),
    title: text(group.name || group.title || ""),
  };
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
        media: "",
      });
      seenTorrentIds.push(torrentId);
    }
  }
  const candidates = torrents.filter((torrent) => {
    if (!is24BitFlac(torrent)) return false;
    if (item.scope === "seeding") return seedingIds.has(String(torrentIdOf(torrent)));
    return true;
  });
  const assessed = candidates.map((torrent) => ({ torrent, decision: assessTranscode(group, torrent, torrents) }));
  const possible = assessed.some(({ torrent, decision }) => decision.show && !cache.uploads?.[String(torrentIdOf(torrent))]);
  if (possible && !commentText(group)) {
    try {
      const comments = await limitedRequest(client, { action: "comments", type: "torrent", id: group.id }, signal);
      const list = comments?.comments || comments?.posts || [];
      if (Array.isArray(list) && list.length) group = { ...group, comments: list };
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
    }
  }
  for (const { torrent } of assessed) {
    if (signal.aborted) throw abortError();
    const decision = assessTranscode(group, torrent, torrents);
    const base = {
      groupId: group.id,
      torrentId: torrentIdOf(torrent),
      artist: artistOf(group),
      title: text(group.name || ""),
      url: groupUrl(group.id, torrentIdOf(torrent)),
      media: text(torrent.media),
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
    if (isSkipped(cache, base.torrentId)) continue;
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
      requests = await cachedOpenRequests(job, client, album, signal);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.cap || isRetryableTranscodeError(error)) throw error;
      requests = [];
    }
    const seeding = seedingKnown ? seedingIds.has(String(base.torrentId)) || job.seedingIds.includes(String(base.torrentId)) : null;
    let files = null;
    if (job.filesByHash && seeding) {
      try {
        const mapped = qbitMatch(job, torrent);
        if (mapped) files = classifyQbitTorrent(mapped);
        else {
          const hash = await resolveInfoHash(torrent, rawClient, signal, hooks, job);
          if (hash) files = classifyQbitTorrent(job.filesByHash.get(hash));
          else warnings.push("The info hash was not available, so qBittorrent was not checked.");
        }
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
    media24: torrentMediaList(torrents),
  };
  scheduleSave(job, cache);
  return true;
}

function cachedOpportunities(cache) {
  const uploads = cache.uploads || {};
  const items = [];
  for (const entry of Object.values(cache.groups || {})) {
    if (!entry || typeof entry !== "object") continue;
    for (const item of entry.opportunities || []) {
      if (uploads[String(item.torrentId)] || cache.skips?.[String(item.torrentId)]) continue;
      items.push({ ...item, cached: true });
    }
  }
  return items;
}

function pendingEntries(cache) {
  return Object.entries(cache?.pending || {})
    .filter(([groupId, entry]) => groupId && entry && typeof entry === "object")
    .sort((left, right) => (Number(left[1].queuedAt) || 0) - (Number(right[1].queuedAt) || 0) || String(left[0]).localeCompare(String(right[0])));
}

function queuePendingGroups(job, cache) {
  if (!cache.pending || typeof cache.pending !== "object") cache.pending = {};
  let carried = Number(job.carriedOver) || 0;
  for (const [groupId, entry] of pendingEntries(cache)) {
    if (job.queue.some((item) => item.groupId === String(groupId))) continue;
    if (!pendingMatchesRun(entry, cache, groupId, job)) continue;
    const result = rememberGroup(job, groupId, entry.seedingTorrentIds || [], entry.scope || "any", {
      kind: "carried",
      media: pendingMedia(entry, cache, groupId),
    });
    if (result === "added") carried += 1;
    if (result === "full") break;
  }
  job.carriedOver = carried;
}

async function stashUnchecked(job, cache = null) {
  if (!job || !Array.isArray(job.queue)) return cache;
  const target = cache || liveCache || await readCache();
  if (!target.pending || typeof target.pending !== "object") target.pending = {};
  const cursor = Math.max(0, Number(job.cursor) || 0);
  const base = Date.now();
  job.queue.slice(cursor).forEach((item, index) => {
    const groupId = String(item?.groupId || "");
    if (!groupId) return;
    const previous = target.pending[groupId];
    target.pending[groupId] = {
      scope: item.scope || previous?.scope || "any",
      seedingTorrentIds: [...new Set((item.seedingTorrentIds || previous?.seedingTorrentIds || []).map(String).filter(Boolean))],
      kind: queueKind(item) === "carried" ? (previous?.kind || "new") : queueKind(item),
      queuedAt: Number(previous?.queuedAt) || (base + index),
      media: pendingMedia({ media: item.media || previous?.media }, target, groupId),
    };
  });
  await saveCache(target);
  return target;
}

function queueOpenGroups(job, cache) {
  const uploads = cache.uploads || {};
  const openGroups = [];
  const recheckGroups = [];
  const now = Date.now();
  for (const [groupId, entry] of Object.entries(cache.groups || {})) {
    if (!entry || typeof entry !== "object") continue;
    const open = (entry.opportunities || [])
      .filter((item) => item?.torrentId && !uploads[String(item.torrentId)] && !cache.skips?.[String(item.torrentId)] && mediaAllowed(job, item.media))
      .map((item) => String(item.torrentId));
    const again = (entry.sixteenBitIds || [])
      .map(String)
      .filter((id) => id && !uploads[id] && !open.includes(id));
    const checkedAt = Number(entry.checkedAt) || 0;
    if (open.length) openGroups.push({ groupId, ids: open, checkedAt });
    else if (again.length && now - checkedAt >= RECHECK_AGE_MS) recheckGroups.push({ groupId, ids: again, checkedAt });
  }
  openGroups.sort((left, right) => left.checkedAt - right.checkedAt || String(left.groupId).localeCompare(String(right.groupId)));
  recheckGroups.sort((left, right) => left.checkedAt - right.checkedAt || String(left.groupId).localeCompare(String(right.groupId)));
  const queuedOpen = new Set();
  for (const item of openGroups.slice(0, OPEN_LIMIT)) {
    rememberGroup(job, item.groupId, item.ids, "seeding", { kind: "open" });
    queuedOpen.add(String(item.groupId));
  }
  for (const item of recheckGroups.slice(0, RECHECK_LIMIT)) {
    rememberGroup(job, item.groupId, item.ids, "seeding", { kind: "recheck" });
  }
  for (const item of job.opportunities) {
    if (queuedOpen.has(String(item.groupId))) {
      delete item.fromEarlierRun;
      continue;
    }
    if (item.cached) item.fromEarlierRun = true;
  }
}

function markReason(record) {
  return record?.uploadedTorrentId
    ? `Marked as uploaded. The 16-bit torrent is ${record.uploadedTorrentId}.`
    : "Marked as uploaded.";
}

function sourceIds(value) {
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map(torrentIdText).filter(Boolean))];
}

function torrentIdText(value) {
  const id = String(value ?? "").trim();
  return /^[1-9]\d*$/.test(id) ? id : "";
}

function latestJob() {
  if (activeId && jobs.has(activeId)) return jobs.get(activeId);
  return [...jobs.values()].sort((left, right) => (right.startedAt || 0) - (left.startedAt || 0))[0] || null;
}

async function writableCache() {
  return liveCache || await readCache();
}

function skippedFrom(cache) {
  return Object.values(cache?.skips || {}).map((record) => ({
    ...(record?.opportunity || {}),
    torrentId: record?.opportunity?.torrentId ?? record?.torrentId,
    skippedReason: record?.reason || "",
    skippedAt: record?.skippedAt || null,
  })).filter((item) => item.torrentId);
}

function restoredOpportunity(record) {
  if (!record?.opportunity || typeof record.opportunity !== "object") return null;
  const opportunity = { ...record.opportunity };
  delete opportunity.skippedReason;
  delete opportunity.skippedAt;
  return opportunity;
}

function findOpportunity(job, cache, source) {
  const live = (job?.opportunities || []).find((item) => String(item.torrentId) === source)
    || (job?.skipped || []).find((item) => String(item.torrentId) === source);
  if (live) return live;
  for (const entry of Object.values(cache.groups || {})) {
    const saved = (entry.opportunities || []).find((item) => String(item.torrentId) === source);
    if (saved) return saved;
  }
  return cache.skips?.[source]?.opportunity || null;
}

async function presentScan(job) {
  const scan = publicJob(job);
  if (!scan) return null;
  const cache = liveCache || await readCache();
  const skipped = skippedFrom(cache);
  const ids = new Set(skipped.map((item) => String(item.torrentId)));
  const unskipped = (scan.opportunities || []).filter((item) => !ids.has(String(item.torrentId)));
  scan.hiddenByMedia = unskipped.filter((item) => !mediaAllowed(job, item.media)).length;
  scan.opportunities = unskipped.filter((item) => mediaAllowed(job, item.media));
  scan.excluded = (scan.excluded || []).filter((item) => !item.media || mediaAllowed(job, item.media));
  scan.skipped = skipped;
  scan.copyTorrentIds = torrentIdsToCopy(scan.opportunities);
  return scan;
}

function uploadedIdText(value) {
  if (value == null || String(value).trim() === "") return "";
  const uploaded = torrentIdText(value);
  if (!uploaded) throw new Error("Enter the RED torrent ID of the new 16-bit.");
  return uploaded;
}

function applyUpload(cache, job, source, uploaded) {
  if (uploaded && source === uploaded) throw new Error("Enter the torrent ID of the new 16-bit, not the 24-bit source.");
  const live = (job?.opportunities || []).find((item) => String(item.torrentId) === source);
  let saved = null;
  for (const entry of Object.values(cache.groups || {})) {
    saved = (entry.opportunities || []).find((item) => String(item.torrentId) === source) || saved;
  }
  const previous = cache.uploads?.[source];
  if (!live && !saved && !previous) return false;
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
  }
  return true;
}

export async function markTranscodeUploaded(sourceTorrentId, uploadedTorrentId = "") {
  return markTranscodeUploads([sourceTorrentId], uploadedTorrentId);
}

export async function markTranscodeUploads(sourceTorrentIds, uploadedTorrentId = "") {
  const sources = sourceIds(sourceTorrentIds);
  if (!sources.length) throw new Error("That opportunity is not in the current transcode list.");
  const uploaded = sources.length === 1 ? uploadedIdText(uploadedTorrentId) : "";
  const cache = await writableCache();
  const job = latestJob();
  let marked = 0;
  for (const source of sources) {
    if (applyUpload(cache, job, source, uploaded)) marked += 1;
  }
  if (!marked) throw new Error("That opportunity is not in the current transcode list.");
  await saveCache(cache);
  if (job) await saveJob(job);
  return job ? presentScan(job) : null;
}

function editionFromOpportunity(item) {
  return {
    media: norm(item?.media),
    year: Number(item?.editionYear) || 0,
    label: norm(item?.label),
    catalogue: norm(item?.catalogueNumber),
    title: norm(item?.editionTitle),
  };
}

export async function detectTranscodeUpload(sourceTorrentId, hooks = {}) {
  const source = torrentIdText(sourceTorrentId);
  if (!source) throw new Error("That opportunity is not in the current transcode list.");
  const cache = await writableCache();
  const job = latestJob();
  const current = findOpportunity(job, cache, source);
  if (!current?.groupId) throw new Error("That opportunity is not in the current transcode list.");
  const config = await readConfig();
  if (!hooks.clients?.redacted && !config.keys.redacted) {
    throw new Error("Add a Redacted API key on the Settings page before searching for transcode opportunities.");
  }
  const client = hooks.clients?.redacted || new GazelleClient("redacted", config.keys.redacted);
  const index = await client.request({ action: "index" });
  const username = text(index?.username || index?.user || "");
  const response = await client.request({ action: "torrentgroup", id: current.groupId });
  const group = response?.group || {};
  if (!group.id) group.id = current.groupId;
  const torrents = Array.isArray(response?.torrents) ? response.torrents : (Array.isArray(group.torrents) ? group.torrents : []);
  const sourceTorrent = torrents.find((torrent) => String(torrentIdOf(torrent) ?? "") === source);
  const edition = sourceTorrent ? editionOf(sourceTorrent, group) : editionFromOpportunity(current);
  const found = torrents.filter((torrent) => {
    if (String(torrentIdOf(torrent) ?? "") === source) return false;
    if (!is16BitFlac(torrent)) return false;
    return sameEdition(editionOf(torrent, group), edition);
  }).map((torrent) => {
    const name = text(torrent.username || torrent.user || "");
    return {
      torrentId: String(torrentIdOf(torrent)),
      username: name,
      yours: Boolean(username) && norm(name) === norm(username),
    };
  });
  const yours = found.filter((item) => item.yours);
  const pool = yours.length ? yours : found;
  if (pool.length === 1) {
    const scan = await markTranscodeUploaded(source, pool[0].torrentId);
    return { marked: true, uploadedTorrentId: pool[0].torrentId, found, scan };
  }
  return { marked: false, uploadedTorrentId: "", found, scan: job ? await presentScan(job) : null };
}

function applySkip(cache, job, source, reason) {
  const current = findOpportunity(job, cache, source);
  if (!current) return false;
  cache.skips[source] = {
    torrentId: source,
    reason,
    skippedAt: Date.now(),
    opportunity: restoredOpportunity({ opportunity: current }) || { ...current },
  };
  for (const entry of Object.values(cache.groups || {})) {
    entry.opportunities = (entry.opportunities || []).filter((item) => String(item.torrentId) !== source);
  }
  if (job) {
    job.opportunities = (job.opportunities || []).filter((item) => String(item.torrentId) !== source);
    job.skipped = skippedFrom(cache);
  }
  return true;
}

export async function skipTranscodeOpportunity(sourceTorrentId, reason = "") {
  return skipTranscodeOpportunities([sourceTorrentId], reason);
}

export async function skipTranscodeOpportunities(sourceTorrentIds, reason = "") {
  const sources = sourceIds(sourceTorrentIds);
  const chosen = String(reason ?? "").trim().toLowerCase();
  if (!sources.length) throw new Error("That opportunity is not in the current transcode list.");
  if (!SKIP_REASONS.has(chosen)) throw new Error("Choose a skip reason or leave it blank.");
  const cache = await writableCache();
  const job = latestJob();
  let skipped = 0;
  for (const source of sources) {
    if (applySkip(cache, job, source, chosen)) skipped += 1;
  }
  if (!skipped) throw new Error("That opportunity is not in the current transcode list.");
  await saveCache(cache);
  if (job) await saveJob(job);
  return job ? presentScan(job) : { opportunities: [], skipped: skippedFrom(cache), copyTorrentIds: [] };
}

export async function unskipTranscodeOpportunity(sourceTorrentId) {
  const source = torrentIdText(sourceTorrentId);
  const cache = await writableCache();
  const record = cache.skips?.[source];
  if (!record) throw new Error("That skip was not found.");
  delete cache.skips[source];
  const opportunity = restoredOpportunity(record);
  if (opportunity?.groupId) {
    const entry = cache.groups[String(opportunity.groupId)];
    if (entry) {
      entry.opportunities = [...(entry.opportunities || []).filter((item) => String(item.torrentId) !== source), opportunity];
    }
  }
  await saveCache(cache);
  const job = latestJob();
  if (job) {
    if (opportunity && !(job.opportunities || []).some((item) => String(item.torrentId) === source)) {
      job.opportunities = [...(job.opportunities || []), opportunity];
    }
    job.skipped = skippedFrom(cache);
    await saveJob(job);
  }
  return job ? presentScan(job) : { opportunities: opportunity ? [opportunity] : [], skipped: skippedFrom(cache), copyTorrentIds: opportunity ? [source] : [] };
}

export async function clearTranscodeSkips() {
  const cache = await writableCache();
  const records = Object.values(cache.skips || {});
  cache.skips = {};
  const job = latestJob();
  for (const record of records) {
    const opportunity = restoredOpportunity(record);
    const source = String(opportunity?.torrentId || record?.torrentId || "");
    if (!opportunity?.groupId || !source) continue;
    const entry = cache.groups[String(opportunity.groupId)];
    if (entry) {
      entry.opportunities = [...(entry.opportunities || []).filter((item) => String(item.torrentId) !== source), opportunity];
    }
    if (job && !(job.opportunities || []).some((item) => String(item.torrentId) === source)) {
      job.opportunities = [...(job.opportunities || []), opportunity];
    }
  }
  await saveCache(cache);
  if (job) {
    job.skipped = [];
    await saveJob(job);
  }
  return job ? presentScan(job) : { opportunities: [], skipped: [], copyTorrentIds: [] };
}

export async function resetTranscodeChecks() {
  const backup = await backupTranscodeCache({ force: true });
  const cache = await writableCache();
  cache.groups = {};
  cache.seedingOffset = 0;
  if (!cache.uploads || typeof cache.uploads !== "object") cache.uploads = {};
  if (!cache.skips || typeof cache.skips !== "object") cache.skips = {};
  if (!cache.pending || typeof cache.pending !== "object") cache.pending = {};
  await saveCache(cache);
  return { ok: true, backup };
}

async function runScan(job, config, provided, hooks) {
  const signal = job.controller.signal;
  const rawClient = provided?.redacted || new GazelleClient("redacted", config.keys.redacted);
  const client = readOnlyClient(rawClient, job);
  job.filesByHash = null;
  job.filesByRedId = null;
  if (job.sources.includes("seeding")) {
    try {
      const listed = hooks?.qbitTorrents
        ? await hooks.qbitTorrents(signal)
        : (qbitConfigured(config.keys) ? await qbitTorrents(config.keys, fetch, signal) : null);
      if (listed instanceof Map) {
        job.filesByHash = listed;
        job.filesByRedId = listed.byRedId instanceof Map ? listed.byRedId : new Map();
      } else if (listed?.byHash instanceof Map) {
        job.filesByHash = listed.byHash;
        job.filesByRedId = listed.byRedId instanceof Map ? listed.byRedId : new Map();
      }
    } catch (error) {
      if (signal.aborted || error?.name === "AbortError" || isRetryableTranscodeError(error)) throw error;
      job.notes.push("qBittorrent could not be checked.");
    }
  }
  const cache = await readCache();
  liveCache = cache;
  if (!job.preloaded) {
    const known = new Set(job.opportunities.map((item) => String(item.torrentId)));
    for (const item of cachedOpportunities(cache)) {
      if (known.has(String(item.torrentId))) continue;
      job.opportunities.push(item);
    }
    job.preloaded = true;
  }
  job.opportunities = (job.opportunities || []).filter((item) => !cache.skips?.[String(item.torrentId)]);
  job.skipped = skippedFrom(cache);
  queuePendingGroups(job, cache);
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
  refreshQueueStats(job);
  job.message = checkingMessage(job);
  scheduleSave(job, cache);
  await checkQueued(job, client, rawClient, cache, signal, hooks);
  if (job.sources.includes("browse") && !job.listing.browseDone && !job.capped && checkedCounts(job).new < job.maxGroups) {
    await listBrowse(job, client, rawClient, cache, signal, hooks);
    if (!job.capped) job.listing.browseDone = true;
  }
  if (!job.capped) await checkQueued(job, client, rawClient, cache, signal, hooks);
  const found = visibleOpportunities(job).length;
  job.currentGroup = null;
  if (job.capped) {
    job.message = "Paused at the API limit, Resume to continue";
  } else if (found) {
    job.message = `Finished. Checked ${count(job.checked, "group")}. Found ${found}.`;
  } else {
    job.message = `Finished. Checked ${count(job.checked, "group")}. No 24-bit edition still needs a 16-bit FLAC.`;
  }
  job.finishedAt = Date.now();
  job.status = job.capped ? "interrupted" : "done";
  if (job.capped) await stashUnchecked(job, cache);
  scheduleSave(job, cache);
  await flushSaves(job, cache);
}

function finishJob(job, error) {
  if (job.status === "cancelled") return;
  if (error?.name === "AbortError" && job.controller?.signal?.aborted) {
    job.status = "cancelled";
    job.error = null;
    job.currentGroup = null;
    job.message = "Stopped by you";
  } else if (error?.name === "AbortError") {
    job.status = "interrupted";
    job.error = null;
    job.currentGroup = null;
    job.message = "The search was interrupted. Resume to continue.";
  } else if (isRetryableTranscodeError(error)) {
    job.status = "interrupted";
    job.error = null;
    job.currentGroup = null;
    job.message = "Redacted or qBittorrent asked Gaplist to wait. Resume to continue.";
  } else if (error) {
    job.status = "error";
    job.error = error.message;
    job.currentGroup = null;
    job.message = error.message;
  }
  job.finishedAt = Date.now();
  stashUnchecked(job).catch((error) => logError(`Could not keep unchecked transcode groups: ${error.message}`));
  flushSaves(job).catch((error) => logError(`Could not save the transcode search: ${error.message}`));
}

function publicJob(job) {
  if (!job) return null;
  const copy = { ...job };
  delete copy.controller;
  delete copy.filesByHash;
  delete copy.filesByRedId;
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
    browsePage: 1,
    randomPage: 1,
    newestCachedPages: 0,
    newestEmptyPages: 0,
    randomEmptyPages: 0,
    mediaHintShown: false,
    mediaBrowse: {},
  };
}

function clampCalls(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_API_CALLS;
  return Math.max(MIN_MAX_API_CALLS, Math.round(number));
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

function normalizeSavedJob(saved) {
  const listing = { ...blankListing(), ...(saved.listing && typeof saved.listing === "object" ? saved.listing : {}) };
  listing.browsePage = Number(listing.browsePage) || 1;
  listing.randomPage = Number(listing.randomPage) || 1;
  listing.seedingOffset = Number(listing.seedingOffset) || 0;
  listing.newestCachedPages = Number(listing.newestCachedPages) || 0;
  listing.newestEmptyPages = Number(listing.newestEmptyPages) || 0;
  listing.randomEmptyPages = Number(listing.randomEmptyPages) || 0;
  listing.mediaHintShown = Boolean(listing.mediaHintShown);
  listing.mediaBrowse = listing.mediaBrowse && typeof listing.mediaBrowse === "object" && !Array.isArray(listing.mediaBrowse)
    ? listing.mediaBrowse
    : {};
  const queue = Array.isArray(saved.queue) ? saved.queue.map((item) => ({
    ...item,
    groupId: String(item?.groupId || ""),
    scope: item?.scope || "any",
    seedingTorrentIds: Array.isArray(item?.seedingTorrentIds) ? item.seedingTorrentIds.map(String) : [],
    kind: queueKind(item),
    recheck: queueKind(item) === "recheck",
  })).filter((item) => item.groupId) : [];
  const cursor = Math.max(0, Math.min(queue.length, Number(saved.cursor) || 0));
  return {
    ...saved,
    sources: normalizeSources(saved),
    media: normalizeMediaList(saved.media),
    year: text(saved.year || ""),
    maxGroups: clampGroups(saved.maxGroups),
    maxApiCalls: clampCalls(saved.maxApiCalls),
    apiCalls: Number(saved.apiCalls) || 0,
    apiCallsTotal: Number(saved.apiCallsTotal) || Number(saved.apiCalls) || 0,
    apiCallsByAction: { ...emptyCallCounts(), ...(saved.apiCallsByAction && typeof saved.apiCallsByAction === "object" ? saved.apiCallsByAction : {}) },
    downloadsAvoided: Number(saved.downloadsAvoided) || 0,
    requestCache: saved.requestCache && typeof saved.requestCache === "object" ? saved.requestCache : {},
    capped: Boolean(saved.capped),
    currentGroup: saved.currentGroup || null,
    checked: Number(saved.checked) || cursor,
    total: Number(saved.total) || queue.length,
    counts: saved.counts && typeof saved.counts === "object" ? saved.counts : { new: 0, open: 0, recheck: 0 },
    skippedCached: Number(saved.skippedCached) || 0,
    decidedFromBrowse: Number(saved.decidedFromBrowse) || 0,
    browsePages: Number(saved.browsePages) || 0,
    browseGroupsSeen: Number(saved.browseGroupsSeen) || 0,
    browseNewFound: Number(saved.browseNewFound) || 0,
    browseProgress: text(saved.browseProgress || ""),
    carriedOver: Number(saved.carriedOver) || 0,
    cursor,
    queue,
    opportunities: Array.isArray(saved.opportunities) ? saved.opportunities : [],
    skipped: Array.isArray(saved.skipped) ? saved.skipped : [],
    excluded: Array.isArray(saved.excluded) ? saved.excluded : [],
    notes: Array.isArray(saved.notes) ? saved.notes : [],
    seedingIds: Array.isArray(saved.seedingIds) ? saved.seedingIds.map(String) : [],
    listing,
    preloaded: Boolean(saved.preloaded),
    startedAt: Number(saved.startedAt) || Date.now(),
    finishedAt: saved.finishedAt || null,
    controller: new AbortController(),
  };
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
  const job = normalizeSavedJob(saved);
  jobs.set(job.id, job);
  if (["cancelled", "interrupted", "error"].includes(job.status) && job.cursor < job.queue.length) {
    await stashUnchecked(job);
  }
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
  if (activeId && jobs.has(activeId)) return presentScan(jobs.get(activeId));
  const memory = [...jobs.values()].sort((left, right) => right.startedAt - left.startedAt)[0];
  if (memory) return presentScan(memory);
  const saved = await readJson(scanFile(), null);
  return saved?.id ? presentScan(saved) : null;
}

export async function getTranscodeScan(id) {
  await loadLatest();
  if (jobs.has(id)) return presentScan(jobs.get(id));
  const saved = await readJson(scanFile(), null);
  return saved?.id === id ? presentScan(saved) : null;
}

export async function waitForTranscodeScan(id) {
  const run = runs.get(id);
  if (run) await run.catch(() => undefined);
  await flushSaves().catch(() => undefined);
  await writeQueue.catch(() => undefined);
  return getTranscodeScan(id);
}

export function cancelTranscodeScan(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.currentGroup = null;
    job.message = "Stopped by you";
    job.finishedAt = Date.now();
    stashUnchecked(job).catch((error) => logError(`Could not keep unchecked transcode groups: ${error.message}`));
    flushSaves(job).catch((error) => logError(`Could not save the transcode search: ${error.message}`));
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
    else {
      const avoided = Number(job.downloadsAvoided) || 0;
      const avoidedText = avoided ? `, ${count(avoided, "torrent download")} avoided` : "";
      log(`[transcode ${id}] Checked ${count(job.checked, "group")} with ${job.apiCalls} Redacted calls (${callSummary(job)})${avoidedText}, ${elapsed}.`);
    }
    if (["cancelled", "interrupted", "error"].includes(job.status)) {
      await stashUnchecked(job).catch((error) => logError(`Could not keep unchecked transcode groups: ${error.message}`));
    }
    await flushSaves(job);
    if ((!activeId || activeId === job.id) && liveCache && job.status !== "queued" && job.status !== "running") liveCache = null;
  }));
}

export async function startTranscodeScan(input = {}, hooks = {}) {
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("A transcode search is already running.");
  }
  starting = true;
  try {
    await loadLatest();
    const previous = latestJob();
    const previousRun = previous ? runs.get(previous.id) : null;
    if (previousRun) {
      previous.message = "Waiting for the stopped search to finish";
      await previousRun.catch(() => undefined);
    }
    if (previous && previous.cursor < (previous.queue || []).length) await stashUnchecked(previous);
    const config = await readConfig();
    if (!config.keys.redacted) throw new Error("Add a Redacted API key on the Settings page before searching for transcode opportunities.");
    const maxGroups = clampGroups(input.maxGroups);
    const job = {
      id: randomUUID(),
      status: "queued",
      message: "Queued.",
      error: null,
      sources: normalizeSources(input),
      media: normalizeMediaList(input.media),
      year: text(input.year || ""),
      maxGroups,
      background: input.background === true || input.background === "true",
      maxApiCalls: clampCalls(input.maxApiCalls),
      apiCalls: 0,
      apiCallsTotal: 0,
      apiCallsByAction: emptyCallCounts(),
      downloadsAvoided: 0,
      requestCache: {},
      capped: false,
      currentGroup: null,
      checked: 0,
      total: 0,
      counts: { new: 0, open: 0, recheck: 0 },
      skippedCached: 0,
      decidedFromBrowse: 0,
      browsePages: 0,
      browseGroupsSeen: 0,
      browseNewFound: 0,
      browseProgress: "",
      carriedOver: 0,
      cursor: 0,
      queue: [],
      opportunities: [],
      skipped: [],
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
    return presentScan(job);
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
    job.apiCallsTotal = Number(job.apiCallsTotal) || Number(job.apiCalls) || 0;
    job.apiCalls = 0;
    job.apiCallsByAction = emptyCallCounts();
    job.message = "Resuming.";
    job.finishedAt = null;
    job.controller = new AbortController();
    if (!job.listing) job.listing = blankListing();
    else job.listing = { ...blankListing(), ...job.listing };
    hooksByJob.set(job.id, hooks);
    activeId = job.id;
    log(`[transcode ${shortId(job.id)}] Resumed after checking ${job.checked} of ${count(job.total, "group")}.`);
    await saveJob(job);
    launch(job, config, hooks.clients);
    return presentScan(job);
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
  cacheWrite = Promise.resolve();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  pendingJob = null;
  pendingCache = null;
}
