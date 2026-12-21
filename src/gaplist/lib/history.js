import fs from "node:fs/promises";
import path from "node:path";
import { readConfig } from "./config.js";
import { DATA_DIR } from "./paths.js";
import { markKey } from "./marks.js";
import { applyResultViews, resultViews, isTrackerDifference } from "./results.js";
import { logError } from "./log.js";

export const HISTORY_DIR = path.join(DATA_DIR, "history");
const FOUND_FILE = path.join(DATA_DIR, "found-releases.json");

let foundWriteQueue = Promise.resolve();

function keysFromRun(run) {
  const keys = [];
  if (!(run.options?.trackers || run.trackers || []).length) return keys;
  for (const album of resultViews(run).results) {
    if (album.key) keys.push(album.key);
    if (album.id) keys.push(`id:${album.id}`);
  }
  return keys;
}

async function readFoundKeys() {
  try {
    const saved = JSON.parse(await fs.readFile(FOUND_FILE, "utf8"));
    return Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeFoundKeys(keys) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temporary = `${FOUND_FILE}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(keys));
  await fs.rename(temporary, FOUND_FILE);
}

export function rememberFoundReleases(run) {
  const keys = keysFromRun(run);
  if (!keys.length) return Promise.resolve();
  const write = foundWriteQueue.then(async () => {
    const saved = new Set(await readFoundKeys().catch(() => []));
    const before = saved.size;
    for (const key of keys) saved.add(key);
    if (saved.size !== before) await writeFoundKeys([...saved]);
  });
  foundWriteQueue = write.catch((error) => logError(`Could not remember previously found releases: ${error.message}`));
  return foundWriteQueue;
}

export function seedFoundReleases() {
  const write = foundWriteQueue.then(async () => {
    let existing = true;
    try {
      await fs.access(FOUND_FILE);
    } catch {
      existing = false;
    }
    const saved = new Set(await readFoundKeys().catch(() => []));
    const before = saved.size;
    let files = [];
    try {
      files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith(".json"));
    } catch {
    }
    for (const name of files) {
      try {
        const run = JSON.parse(await fs.readFile(path.join(HISTORY_DIR, name), "utf8"));
        for (const key of keysFromRun(run)) saved.add(key);
      } catch {
      }
    }
    if (!existing || saved.size !== before) await writeFoundKeys([...saved]);
  });
  foundWriteQueue = write.catch((error) => logError(`Could not remember previously found releases: ${error.message}`));
  return foundWriteQueue;
}

function clearFoundReleases() {
  const write = foundWriteQueue.then(() => writeFoundKeys([]));
  foundWriteQueue = write.catch((error) => logError(`Could not clear previously found releases: ${error.message}`));
  return foundWriteQueue;
}

function fileFor(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null;
  return path.join(HISTORY_DIR, `${id}.json`);
}

let linkWriteQueue = Promise.resolve();

async function writeJsonFile(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function saveRun(job, options) {
  const write = linkWriteQueue.then(() => writeRun(job, options));
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

async function writeRun(job, options) {
  const file = fileFor(job.id);
  if (!file) return;
  await fs.mkdir(HISTORY_DIR, { recursive: true });
  const previous = await readRun(job.id);
  const savedBarcodes = new Map();
  if (previous) {
  for (const list of ["results", "differences", "excluded", "unverified", "possibleDuplicates", "candidates"]) {
    for (const album of previous[list] || []) {
        if (album.upc) savedBarcodes.set(`${album.streamingSource || "Deezer"}:${album.id}`, album);
      }
    }
  }
  const record = {
    ...job,
    options: {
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
    },
  };
  for (const list of ["results", "differences", "excluded", "unverified", "possibleDuplicates", "candidates"]) {
    if (!Array.isArray(record[list])) continue;
    record[list] = record[list].map((album) => {
      const saved = savedBarcodes.get(`${album.streamingSource || "Deezer"}:${album.id}`);
      if (!saved) return album;
      return {
        ...album,
        ...(!album.upc && saved.upc ? { upc: saved.upc } : {}),
      };
    });
  }
  await writeJsonFile(file, record);
  await rememberFoundReleases(record);
  await pruneHistoryFiles();
}

export async function historyRetention() {
  const config = await readConfig();
  return config.historyRetention;
}

export function pruneHistory(limit, keepIds = []) {
  const write = linkWriteQueue.then(() => pruneHistoryFiles(limit, keepIds));
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

async function pruneHistoryFiles(limit, keepIds = []) {
  const keep = limit ?? (await historyRetention());
  const protectedIds = new Set(keepIds);
  let files = [];
  try {
    files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith(".json") && !protectedIds.has(name.slice(0, -5)));
  } catch {
    return 0;
  }
  if (files.length <= keep) return 0;

  const entries = await Promise.all(
    files.map(async (name) => {
      let startedAt = 0;
      let active = false;
      try {
        const run = JSON.parse(await fs.readFile(path.join(HISTORY_DIR, name), "utf8"));
        startedAt = Number(run.startedAt) || 0;
        active = run.status === "running" || run.status === "queued";
      } catch {
        startedAt = 0;
      }
      if (!startedAt) {
        try {
          startedAt = (await fs.stat(path.join(HISTORY_DIR, name))).mtimeMs;
        } catch {
          startedAt = 0;
        }
      }
      return { name, time: startedAt, active };
    }),
  );
  const finished = entries.filter((entry) => !entry.active).sort((a, b) => a.time - b.time);
  const remove = finished.slice(0, Math.max(0, entries.length - keep));
  for (const entry of remove) {
    await fs.unlink(path.join(HISTORY_DIR, entry.name)).catch(() => undefined);
  }
  return remove.length;
}

export function clearHistory(keepIds = []) {
  const write = linkWriteQueue.then(() => clearHistoryFiles(keepIds));
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

async function clearHistoryFiles(keepIds = []) {
  const protectedIds = new Set(keepIds);
  let files = [];
  try {
    files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith(".json") && !protectedIds.has(name.slice(0, -5)));
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of files) {
    try {
      const run = JSON.parse(await fs.readFile(path.join(HISTORY_DIR, name), "utf8"));
      if (run.status === "running" || run.status === "queued") continue;
    } catch {}
    await fs.unlink(path.join(HISTORY_DIR, name)).catch(() => undefined);
    removed += 1;
  }
  await clearFoundReleases();
  for (const id of protectedIds) {
    const run = await readRun(id);
    if (run) await rememberFoundReleases(run);
  }
  return removed;
}

export async function listRuns() {
  let files = [];
  try {
    files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const runs = [];
  for (const name of files) {
    try {
      const run = JSON.parse(await fs.readFile(path.join(HISTORY_DIR, name), "utf8"));
      runs.push({
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        options: run.options,
        counts: applyResultViews({ ...run }).counts,
        collected: run.collected,
        checked: run.checked,
        background: Boolean(run.background || run.options?.background),
        queuePosition: run.queuePosition || null,
      });
    } catch {
    }
  }
  return runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export async function readRun(id) {
  const file = fileFor(id);
  if (!file) return null;
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export async function previousNewAlbumKeys() {
  await foundWriteQueue;
  const keys = new Set(await readFoundKeys().catch(() => []));
  let files = [];
  try {
    files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith(".json"));
  } catch {
    return keys;
  }
  for (const name of files) {
    try {
      const run = JSON.parse(await fs.readFile(path.join(HISTORY_DIR, name), "utf8"));
      if (!(run.options?.trackers || run.trackers || []).length) continue;
      for (const album of resultViews(run).results) {
        if (album.key) keys.add(album.key);
        if (album.id) keys.add(`id:${album.id}`);
      }
    } catch {
    }
  }
  return keys;
}

export function deleteRun(id) {
  const write = linkWriteQueue.then(async () => {
    const file = fileFor(id);
    if (!file) return false;
    try {
      await fs.unlink(file);
      return true;
    } catch {
      return false;
    }
  });
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

function regroupCheckedAlbums(run) {
  const moved = { results: [], differences: [], excluded: [], unverified: [], possibleDuplicates: [] };
  for (const list of ["results", "differences", "excluded", "unverified", "possibleDuplicates"]) {
    for (const album of run[list] || []) {
      if (!album.recheckedAt) {
        moved[list].push(album);
        continue;
      }
      const checks = album.checks || [];
      if (isTrackerDifference(album)) moved.differences.push(album);
      else if (checks.some((check) => check.status === "found")) moved.excluded.push(album);
      else if (checks.some((check) => check.status === "error")) moved.unverified.push(album);
      else if (checks.some((check) => check.status === "review" && !check.notDuplicate)) moved.possibleDuplicates.push(album);
      else moved.results.push(album);
    }
  }
  run.results = moved.results;
  run.differences = moved.differences;
  run.excluded = moved.excluded;
  run.unverified = moved.unverified;
  run.possibleDuplicates = moved.possibleDuplicates;
  delete run.missingFlac;
  applyResultViews(run);
}

export function applyRecheckToRun(run, updates) {
  for (const list of ["results", "differences", "excluded", "unverified", "possibleDuplicates"]) {
    for (const album of run[list] || []) {
      const update = updates.get(markKey(album));
      if (!update) continue;
      album.checks = update.checks;
      album.recheckedAt = update.checkedAt;
    }
  }
  regroupCheckedAlbums(run);
  run.recheckedAt = Date.now();
  return run;
}

export function updateRunRecheck(id, updates) {
  const write = linkWriteQueue.then(async () => {
    const run = await readRun(id);
    if (!run) return;
    applyRecheckToRun(run, updates);
    await writeJsonFile(fileFor(id), run);
    await rememberFoundReleases(run);
  });
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

export function updateRunAlbumLinks(id, albumId, directLinks, partial = false, tidalQuality = null, linkServices = null, upc = null) {
  const write = linkWriteQueue.then(() => writeRunAlbumLinks(id, albumId, directLinks, partial, tidalQuality, linkServices, upc));
  linkWriteQueue = write.catch(() => undefined);
  return write;
}

async function writeRunAlbumLinks(id, albumId, directLinks, partial, tidalQuality, linkServices, upc) {
  const run = await readRun(id);
  if (!run) return;
  for (const list of ["results", "differences", "excluded", "unverified"]) {
    for (const album of run[list] || []) {
      if (String(album.id) === String(albumId)) {
        if (tidalQuality) album.tidalQuality = tidalQuality;
        if (upc && !album.upc) album.upc = String(upc);
        if (Array.isArray(linkServices)) album.linkServices = linkServices;
        if (partial && album.directLinks && album.directLinksVersion === 7) {
          album.directLinks = { ...album.directLinks, ...directLinks };
        } else if (partial) {
          album.partialLinks = {
            ...(album.partialLinksVersion === 7 ? album.partialLinks || {} : {}),
            ...directLinks,
          };
          album.partialLinksVersion = 7;
        } else {
          album.directLinks = directLinks;
          album.directLinksVersion = 7;
          delete album.partialLinks;
          delete album.partialLinksVersion;
        }
      }
    }
  }
  await writeJsonFile(fileFor(id), run);
}
