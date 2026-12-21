import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { GazelleClient, TRACKERS } from "./gazelle.js";
import { lookupAlbumWithTrace } from "./jobs.js";
import { reviewEvidence } from "./match.js";
import { distinctiveTrackNames } from "./torrent-download.js";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { log, logError, shortId, duration, count } from "./log.js";

const PAGE_SIZE = 500;
const AUDIT_TRACKERS = ["redacted", "orpheus"];
const READ_ACTIONS = new Set(["index", "user_torrents", "torrentgroup", "browse", "artist", "endpoint"]);
const jobs = new Map();
const runs = new Map();
let activeId = null;
let starting = false;
let importedLatest = false;
let writeQueue = Promise.resolve();

function dataDir() {
  return process.env.GAPLIST_DATA ? path.resolve(process.env.GAPLIST_DATA) : DATA_DIR;
}

function auditFile() {
  return path.join(dataDir(), "upload-audit.json");
}

function cacheFile() {
  return path.join(dataDir(), "upload-audit-cache.json");
}

function abortError() {
  const error = new Error("Upload check stopped.");
  error.name = "AbortError";
  return error;
}

function decodeEntities(value) {
  return String(value ?? "")
    .replace(/&#(\d+);/g, (entity, code) => {
      const point = Number(code);
      return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
    })
    .replace(/&#x([0-9a-f]+);/gi, (entity, code) => {
      const point = parseInt(code, 16);
      return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function text(value) {
  return decodeEntities(String(value ?? "").trim());
}

function torrentIdOf(torrent) {
  return torrent?.id ?? torrent?.torrentId ?? null;
}

function isFlac(torrent) {
  return String(torrent?.format || "").trim().toUpperCase() === "FLAC";
}

function editionYearOf(torrent, group) {
  const year = Number(torrent?.remasterYear || group?.year || 0);
  return Number.isFinite(year) && year > 0 ? year : null;
}

function labelOf(torrent, group) {
  return text(torrent?.remasterRecordLabel || group?.recordLabel || "");
}

function editionKey(torrent, group) {
  return [
    text(torrent?.media).toLowerCase(),
    text(torrent?.encoding).toLowerCase(),
    String(editionYearOf(torrent, group) || ""),
    labelOf(torrent, group).toLowerCase(),
  ].join("\0");
}

function sameIds(left, right) {
  const a = [...new Set((left || []).map(String))].sort();
  const b = [...new Set((right || []).map(String))].sort();
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function artistNames(group, upload) {
  const names = [];
  const add = (value) => {
    if (!value) return;
    if (typeof value === "string" && value.trim()) names.push(text(value));
    else if (Array.isArray(value)) value.forEach(add);
    else if (typeof value === "object") {
      if (value.name) names.push(text(value.name));
      else Object.values(value).forEach(add);
    }
  };
  add(group?.musicInfo);
  add(group?.artists);
  add(upload?.artists);
  if (upload?.artistName) names.push(text(upload.artistName));
  return [...new Set(names.filter(Boolean))];
}

function displayArtist(group, upload) {
  const names = artistNames(group, upload);
  if (names.length > 3) return "Various Artists";
  if (names.length) return names.join(", ");
  return text(upload?.artistName || "Unknown artist");
}

function groupUrl(tracker, groupId) {
  return `${TRACKERS[tracker].baseUrl}/torrents.php?id=${encodeURIComponent(groupId)}`;
}

function torrentUrl(tracker, torrentId) {
  return `${TRACKERS[tracker].baseUrl}/torrents.php?torrentid=${encodeURIComponent(torrentId)}`;
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    message: job.message,
    error: job.error,
    trackers: job.trackers,
    trackerNames: job.trackers.map((id) => TRACKERS[id].name),
    listedTrackers: job.listedTrackers || [],
    checked: job.checked,
    total: job.total,
    listed: job.listed,
    skippedCached: job.skippedCached,
    findings: job.findings,
    groups: job.groups.map((group) => ({
      tracker: group.tracker,
      groupId: group.groupId,
      torrentIds: group.torrentIds,
      uploads: group.uploads || [],
      checked: Boolean(group.checked),
    })),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function writeJson(file, value) {
  const write = writeQueue.catch(() => undefined).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value, null, 2));
    try {
      await fs.rename(temporary, file);
    } catch (error) {
      if (error.code !== "EPERM" && error.code !== "EEXIST") throw error;
      await fs.rm(file, { force: true });
      await fs.rename(temporary, file);
    }
  });
  writeQueue = write.catch(() => undefined);
  return write;
}

async function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

async function saveJob(job) {
  await writeJson(auditFile(), publicJob(job));
}

async function readCache() {
  const cache = await readJson(cacheFile(), {});
  for (const tracker of AUDIT_TRACKERS) {
    if (!cache[tracker] || typeof cache[tracker] !== "object") cache[tracker] = {};
  }
  return cache;
}

async function saveCache(cache) {
  await writeJson(cacheFile(), cache);
}

function readOnlyClient(client) {
  const original = client.request.bind(client);
  client.request = async (params, signal, options) => {
    const action = String(params?.action || "");
    if (!READ_ACTIONS.has(action)) {
      throw new Error("Upload checks are read-only.");
    }
    return original(params, signal, options);
  };
  return client;
}

function excludeGroup(client, groupId) {
  const originalBrowse = client.browse;
  const originalArtist = client.artistReleases;
  const keep = (group) => String(group?.groupId ?? "") !== String(groupId);
  client.browse = async (...args) => {
    const groups = await originalBrowse.call(client, ...args);
    const filtered = (Array.isArray(groups) ? groups : []).filter(keep);
    if (groups && groups.incomplete) Object.defineProperty(filtered, "incomplete", { value: true, enumerable: false });
    return filtered;
  };
  client.artistReleases = async (...args) => {
    const releases = await originalArtist.call(client, ...args);
    return { ...releases, groups: (releases?.groups || []).filter(keep) };
  };
  return () => {
    client.browse = originalBrowse;
    client.artistReleases = originalArtist;
  };
}

async function currentUserId(client, signal) {
  const response = await client.request({ action: "index" }, signal);
  const id = response?.id ?? response?.userId ?? response?.userid;
  if (!id) throw new Error(`${client.tracker.name} did not return the current user.`);
  return id;
}

async function listUploaded(client, userId, signal, onPage) {
  const uploads = [];
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    if (signal.aborted) throw abortError();
    const response = await client.request({
      action: "user_torrents",
      id: userId,
      userid: userId,
      type: "uploaded",
      limit: PAGE_SIZE,
      offset,
    }, signal);
    const page = Array.isArray(response?.uploaded) ? response.uploaded : [];
    uploads.push(...page);
    const reported = Number(response?.total);
    total = Number.isFinite(reported) ? reported : offset + page.length;
    onPage?.(uploads.length, Number.isFinite(reported) ? reported : uploads.length);
    if (!page.length || page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return uploads;
}

function albumFromGroup(group, torrent, upload) {
  const artist = displayArtist(group, upload);
  const contributors = artistNames(group, upload).filter((name) => name !== artist);
  const album = {
    artist,
    title: text(group?.name || upload?.name || ""),
    year: group?.year ?? null,
    releaseType: group?.releaseTypeName || group?.releaseType || null,
    label: labelOf(torrent, group),
    media: text(torrent?.media),
    catalogueNumber: text(torrent?.remasterCatalogueNumber || group?.catalogueNumber || ""),
    editionYear: torrent?.remasterYear || null,
    musicInfo: group?.musicInfo || null,
  };
  if (contributors.length) album.contributors = contributors;
  const fileNames = distinctiveTrackNames(torrent?.fileList);
  if (fileNames.length) album.fileNames = fileNames;
  const upc = text(torrent?.upc || torrent?.remasterUpc || "");
  if (upc) album.upc = upc;
  return album;
}

export function inGroupDuplicates(group, torrents, userTorrentIds) {
  const userIds = new Set((userTorrentIds || []).map(String));
  const flacs = (torrents || []).filter(isFlac);
  const findings = [];
  for (const torrent of flacs) {
    const torrentId = torrentIdOf(torrent);
    if (!userIds.has(String(torrentId))) continue;
    const key = editionKey(torrent, group);
    for (const other of flacs) {
      const otherId = torrentIdOf(other);
      if (String(otherId) === String(torrentId)) continue;
      if (editionKey(other, group) !== key) continue;
      findings.push({ torrent, other });
    }
  }
  return findings;
}

function findingBase(tracker, group, torrent, upload) {
  const torrentId = torrentIdOf(torrent);
  return {
    tracker,
    trackerName: TRACKERS[tracker].name,
    groupId: group.id,
    torrentId,
    artist: displayArtist(group, upload),
    title: text(group.name || upload?.name || ""),
    year: group.year ?? null,
    media: text(torrent.media),
    encoding: text(torrent.encoding),
    label: labelOf(torrent, group),
    editionYear: editionYearOf(torrent, group),
    url: groupUrl(tracker, group.id),
    torrentUrl: torrentUrl(tracker, torrentId),
  };
}

async function loadLatest() {
  if (importedLatest) return;
  importedLatest = true;
  const saved = await readJson(auditFile(), null);
  if (!saved?.id || jobs.has(saved.id)) return;
  if (saved.status === "running" || saved.status === "queued") {
    saved.status = "interrupted";
    saved.message = "This upload check stopped because Gaplist was restarted.";
    await writeJson(auditFile(), saved);
  }
  jobs.set(saved.id, {
    ...saved,
    groups: Array.isArray(saved.groups) ? saved.groups : [],
    findings: Array.isArray(saved.findings) ? saved.findings : [],
    listedTrackers: Array.isArray(saved.listedTrackers) ? saved.listedTrackers : [],
    controller: new AbortController(),
  });
}

function availableTrackers(config, requested) {
  const wanted = Array.isArray(requested) && requested.length
    ? requested.filter((id) => AUDIT_TRACKERS.includes(id))
    : AUDIT_TRACKERS.filter((id) => config.keys[id]);
  return wanted.filter((id) => config.keys[id]);
}

async function createClients(trackers, config, provided) {
  const clients = {};
  for (const tracker of trackers) {
    clients[tracker] = readOnlyClient(provided?.[tracker] || new GazelleClient(tracker, config.keys[tracker]));
    clients[tracker].cache?.clear?.();
  }
  return clients;
}

async function checkTracker(job, tracker, client, cache, signal) {
  const trackerName = TRACKERS[tracker].name;
  if (!job.listedTrackers.includes(tracker)) {
    job.message = `Loading uploads from ${trackerName}…`;
    await saveJob(job);
    const userId = await currentUserId(client, signal);
    const uploads = await listUploaded(client, userId, signal, (listed, total) => {
      job.listed = listed;
      job.message = `Loading uploads from ${trackerName}: ${listed} of ${total}.`;
    });
    job.listedTrackers.push(tracker);
    const byGroup = new Map();
    for (const upload of uploads) {
      const groupId = upload.groupId ?? upload.groupid;
      const torrentId = upload.torrentId ?? upload.id;
      if (!groupId || !torrentId) continue;
      const key = String(groupId);
      if (!byGroup.has(key)) byGroup.set(key, { groupId, torrentIds: [], uploads: [] });
      byGroup.get(key).torrentIds.push(torrentId);
      byGroup.get(key).uploads.push(upload);
    }
    for (const entry of byGroup.values()) {
      const cached = cache[tracker][String(entry.groupId)];
      if (cached && sameIds(cached.torrentIds, entry.torrentIds)) {
        job.skippedCached += 1;
        continue;
      }
      job.groups.push({
        tracker,
        groupId: entry.groupId,
        torrentIds: entry.torrentIds,
        uploads: entry.uploads,
        checked: false,
      });
    }
    job.total = job.groups.length;
    await saveJob(job);
  }

  for (const groupJob of job.groups) {
    if (groupJob.tracker !== tracker || groupJob.checked) continue;
    if (signal.aborted) throw abortError();
    job.message = `Checking group ${job.checked + 1} of ${job.total} on ${trackerName}…`;
    await saveJob(job);

    const response = await client.request({ action: "torrentgroup", id: groupJob.groupId }, signal, { allowNotFound: true });
    const group = { ...(response?.group || {}), id: response?.group?.id ?? groupJob.groupId };
    const torrents = Array.isArray(response?.torrents) ? response.torrents : [];
    const userIds = new Set(groupJob.torrentIds.map(String));
    const userFlacs = torrents.filter((torrent) => userIds.has(String(torrentIdOf(torrent))) && isFlac(torrent));
    const upload = groupJob.uploads?.[0];

    if (userFlacs.length) {
      job.message = `Checking ${text(group.name || upload?.name || "upload")} on ${trackerName} (${job.checked + 1} of ${job.total})…`;
      for (const pair of inGroupDuplicates(group, torrents, userFlacs.map(torrentIdOf))) {
        job.findings.push({
          kind: "in-group",
          ...findingBase(tracker, group, pair.torrent, upload),
          evidence: ["same media, encoding, edition year and label"],
          otherTorrentId: torrentIdOf(pair.other),
          otherUrl: torrentUrl(tracker, torrentIdOf(pair.other)),
          otherMedia: text(pair.other.media),
          otherEncoding: text(pair.other.encoding),
          otherLabel: labelOf(pair.other, group),
          otherEditionYear: editionYearOf(pair.other, group),
        });
      }

      const torrent = userFlacs[0];
      const album = albumFromGroup(group, torrent, upload);
      if (album.title) {
        const restore = excludeGroup(client, group.id);
        try {
          const { match } = await lookupAlbumWithTrace(client, album, 88, signal);
          if (match?.group && String(match.group.groupId) !== String(group.id) && (match.matched || match.review)) {
            job.findings.push({
              kind: "other-group",
              ...findingBase(tracker, group, torrent, upload),
              review: Boolean(match.review && !match.matched),
              titleScore: match.titleScore ?? null,
              artistScore: match.artistScore ?? null,
              evidence: Array.isArray(match.evidence) && match.evidence.length
                ? match.evidence
                : reviewEvidence(album, match.group),
              otherGroupId: match.group.groupId,
              otherTitle: text(match.group.title),
              otherArtist: text(match.group.artist || (match.group.artists || []).join(", ")),
              otherYear: match.group.year ?? null,
              otherUrl: match.group.url || groupUrl(tracker, match.group.groupId),
            });
          }
        } finally {
          restore();
        }
      }
    }

    cache[tracker][String(groupJob.groupId)] = {
      torrentIds: groupJob.torrentIds,
      checkedAt: Date.now(),
    };
    await saveCache(cache);

    groupJob.checked = true;
    job.checked += 1;
    await saveJob(job);
  }
}

async function runAudit(job, config, providedClients) {
  const signal = job.controller.signal;
  const cache = await readCache();
  const clients = await createClients(job.trackers, config, providedClients);
  job.status = "running";
  for (const tracker of job.trackers) {
    if (signal.aborted) throw abortError();
    await checkTracker(job, tracker, clients[tracker], cache, signal);
  }
  job.message = job.findings.length
    ? `Checked ${count(job.checked, "group")}. Found ${count(job.findings.length, "possible duplicate")}.`
    : `Checked ${count(job.checked, "group")}. No duplicate FLACs stood out.`;
  job.finishedAt = Date.now();
  await saveJob(job);
  job.status = "done";
}

function finishJob(job, error) {
  if (job.status === "cancelled") return;
  if (error?.name === "AbortError") {
    job.status = "cancelled";
    job.error = null;
    job.message = `Stopped after checking ${job.checked} of ${job.total}.`;
  } else if (error) {
    job.status = "error";
    job.error = error.message;
    job.message = error.message;
  }
  job.finishedAt = Date.now();
}

export async function latestUploadAudit() {
  await loadLatest();
  if (activeId && jobs.has(activeId)) return publicJob(jobs.get(activeId));
  const memory = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
  if (memory) return publicJob(memory);
  const saved = await readJson(auditFile(), null);
  return saved?.id ? saved : null;
}

export async function getUploadAudit(id) {
  await loadLatest();
  if (jobs.has(id)) return publicJob(jobs.get(id));
  const saved = await readJson(auditFile(), null);
  return saved?.id === id ? saved : null;
}

export async function waitForUploadAudit(id) {
  const run = runs.get(id);
  if (run) await run.catch(() => undefined);
  await writeQueue.catch(() => undefined);
  return getUploadAudit(id);
}

function trackRun(job, run) {
  runs.set(job.id, run);
  run.finally(() => {
    if (runs.get(job.id) === run) runs.delete(job.id);
  });
  return run;
}

export function cancelUploadAudit(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued" || job.status === "running") {
    job.controller.abort();
    job.status = "cancelled";
    job.message = `Stopped after checking ${job.checked} of ${job.total}.`;
    job.finishedAt = Date.now();
    saveJob(job).catch((error) => logError(`Could not save the upload check: ${error.message}`));
  }
  return true;
}

export async function startUploadAudit(input = {}, { clients } = {}) {
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("An upload check is already running.");
  }
  starting = true;
  try {
    const config = await readConfig();
    const trackers = availableTrackers(config, input.trackers);
    if (!trackers.length) throw new Error("Add access for Redacted or Orpheus on the Settings page before checking uploads.");
    const job = {
      id: randomUUID(),
      status: "queued",
      message: "Queued.",
      error: null,
      trackers,
      listedTrackers: [],
      checked: 0,
      total: 0,
      listed: 0,
      skippedCached: 0,
      findings: [],
      groups: [],
      startedAt: Date.now(),
      finishedAt: null,
      controller: new AbortController(),
    };
    jobs.set(job.id, job);
    importedLatest = true;
    activeId = job.id;
    log(`[uploads ${shortId(job.id)}] Started checking FLAC uploads on ${trackers.map((id) => TRACKERS[id].name).join(" and ")}.`);
    await saveJob(job);
    trackRun(job, runAudit(job, config, clients).catch((error) => {
      finishJob(job, error);
    }).finally(async () => {
      if (activeId === job.id) activeId = null;
      const id = shortId(job.id);
      const elapsed = duration(job.startedAt, job.finishedAt);
      if (job.status === "cancelled") log(`[uploads ${id}] Stopped after checking ${job.checked} of ${count(job.total, "group")} (${elapsed}).`);
      else if (job.status === "error") logError(`[uploads ${id}] Failed after ${elapsed}: ${job.error || job.message}`);
      else log(`[uploads ${id}] Finished in ${elapsed}. Checked ${count(job.checked, "group")}, skipped ${count(job.skippedCached, "cached group")}, found ${count(job.findings.length, "possible duplicate")}.`);
      await saveJob(job);
    }));
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export async function resumeUploadAudit(id, { clients } = {}) {
  await loadLatest();
  if (starting || (activeId && ["running", "queued"].includes(jobs.get(activeId)?.status))) {
    throw new Error("An upload check is already running.");
  }
  const job = jobs.get(id);
  if (!job) throw new Error("That upload check was not found.");
  if (!["cancelled", "interrupted", "error"].includes(job.status)) {
    throw new Error("That upload check cannot be resumed.");
  }
  starting = true;
  try {
    const config = await readConfig();
    job.status = "queued";
    job.error = null;
    job.message = "Resuming.";
    job.finishedAt = null;
    job.controller = new AbortController();
    activeId = job.id;
    log(`[uploads ${shortId(job.id)}] Resumed after checking ${job.checked} of ${count(job.total, "group")}.`);
    await saveJob(job);
    trackRun(job, runAudit(job, config, clients).catch((error) => {
      finishJob(job, error);
    }).finally(async () => {
      if (activeId === job.id) activeId = null;
      await saveJob(job);
    }));
    return publicJob(job);
  } finally {
    starting = false;
  }
}

export function resetUploadAuditState() {
  for (const job of jobs.values()) job.controller?.abort?.();
  jobs.clear();
  runs.clear();
  activeId = null;
  starting = false;
  importedLatest = false;
}

export function uploadAuditAvailable(config) {
  return Boolean(config?.keys?.redacted || config?.keys?.orpheus);
}
