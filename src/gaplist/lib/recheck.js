import { randomUUID } from "node:crypto";
import { GazelleClient, TRACKERS } from "./gazelle.js";
import { lookupAlbumWithTrace, hasPendingJobs, applyRecheckToJob, getJob } from "./jobs.js";
import { traceForResult } from "./lookup-trace.js";
import { abortError } from "./deezer.js";
import { readConfig } from "./config.js";
import { readRun, updateRunRecheck, applyRecheckToRun } from "./history.js";
import { getListItems, updateListRecheck, updateCompareListRecheck, isCompareItem } from "./lists.js";
import { isUncertainCheck } from "./results.js";
import { comparisonRunning } from "./compare.js";
import { markKey } from "./marks.js";
import { rowsForList } from "./results.js";
import { scheduleAlbumLinks } from "./backfill-links.js";
import { log, logError, shortId, count } from "./log.js";

const rechecks = new Map();
const queue = [];
let running = false;

export function getRecheck(id) {
  const job = rechecks.get(id);
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    checked: job.checked,
    total: job.albums.length,
    found: job.found,
    missing: job.missing,
    unverified: job.unverified,
    message: job.message,
    error: job.error,
    trackers: job.trackers,
    results: job.results,
  };
}

async function saveHistoryChecks(runId, updates) {
  await updateRunRecheck(runId, updates);
  applyRecheckToJob(runId, updates, applyRecheckToRun);
}

async function checkAlbum(album, clients, threshold, signal) {
  const outcomes = await Promise.all(clients.map(async (client) => {
    try {
      const lookedUp = await lookupAlbumWithTrace(client, album, threshold, signal);
      return { client, match: lookedUp.match, trace: lookedUp.trace };
    } catch (error) {
      return { client, error };
    }
  }));

  const checks = [];
  for (const { client, match, error, trace } of outcomes) {
    if (error) {
      if (error.name === "AbortError" || signal.aborted) throw error;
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
  return checks;
}

async function checkCompareItem(item, config, threshold, signal, clientCache) {
  const target = item.compareTarget;
  const targetName = item.targetName || TRACKERS[target]?.name || "destination tracker";
  if (!TRACKERS[target] || !config.keys[target]) {
    return { status: "unverified", reason: `Add access for ${targetName} on the Settings page before checking again.`, targetUrl: item.targetUrl || null, checkedAt: Date.now() };
  }
  if (!clientCache.has(target)) clientCache.set(target, new GazelleClient(target, config.keys[target]));
  const client = clientCache.get(target);
  const album = { artist: item.artist, title: item.title, year: item.year, releaseType: item.releaseType };
  let match;
  let trace;
  try {
    const lookedUp = await lookupAlbumWithTrace(client, album, threshold, signal);
    match = lookedUp.match;
    trace = lookedUp.trace;
  } catch (error) {
    if (error.name === "AbortError" || signal.aborted) throw error;
    return { status: "unverified", reason: error.message, targetUrl: item.targetUrl || null, checkedAt: Date.now() };
  }
  const check = {
    status: match?.matched ? "found" : "missing",
    titleScore: match?.titleScore ?? null,
    artistScore: match?.artistScore ?? null,
  };
  const targetUrl = match?.group?.url || null;
  if (isUncertainCheck(check, album, threshold)) {
    return { status: "unverified", reason: `The closest match on ${targetName} is near the fuzzy match threshold.`, targetUrl, checkedAt: Date.now() };
  }
  if (!match?.matched && match?.review) {
    return {
      status: "review",
      reason: `Possible duplicate on ${targetName}.`,
      targetUrl,
      titleScore: match.titleScore ?? null,
      artistScore: match.artistScore ?? null,
      evidence: Array.isArray(match.evidence) ? match.evidence : [],
      targetTitle: match.group?.title || "",
      trace: traceForResult("review", trace),
      checkedAt: Date.now(),
    };
  }
  if (!match?.matched) return { status: "missing", targetUrl: null, formats: [], trace: traceForResult("missing", trace), checkedAt: Date.now() };
  const formats = Array.isArray(match.group.formats) ? match.group.formats : null;
  if (formats === null || formats.length === 0) {
    return { status: "unverified", reason: `${targetName} did not list the formats for the matching release.`, targetUrl, checkedAt: Date.now() };
  }
  if (formats.some((format) => String(format).trim().toUpperCase() === "FLAC")) {
    return { status: "has-flac", targetUrl, formats, checkedAt: Date.now() };
  }
  return { status: "missing-flac", targetUrl, formats, trace: traceForResult("missing-flac", trace), checkedAt: Date.now() };
}

async function runRecheck(job) {
  job.status = "running";
  const updates = new Map();
  const id = shortId(job.id);
  log(`[recheck ${id}] Started: checking ${count(job.albums.length, "release")} again${job.listId ? " from a list" : job.runId ? " from history" : ""}.`);
  try {
    const config = await readConfig();
    const available = Object.keys(TRACKERS).filter((id) => config.keys[id]);
    const clientCache = new Map();
    const clientsFor = (ids) => ids
      .filter((id) => config.keys[id] && TRACKERS[id])
      .map((id) => {
        if (!clientCache.has(id)) clientCache.set(id, new GazelleClient(id, config.keys[id]));
        return clientCache.get(id);
      });
    const defaultClients = clientsFor(job.trackers);
    const discoverItems = job.albums.filter((album) => !isCompareItem(album));
    if (discoverItems.length && !defaultClients.length) throw new Error("Add tracker access for Redacted, Orpheus, or DIC on the Settings page before checking again.");
    const usedTrackers = new Set();
    const compareClients = new Map();

    for (const album of job.albums) {
      if (job.controller.signal.aborted) throw abortError();
      if (isCompareItem(album)) {
        while (hasPendingJobs() || comparisonRunning()) {
          job.message = hasPendingJobs() ? "Waiting for the discovery search to finish…" : "Waiting for the comparison to finish…";
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (job.controller.signal.aborted) throw abortError();
        }
        job.message = `Checking ${job.checked + 1} of ${job.albums.length}: ${album.artist} – ${album.title}`;
        if (album.compareTarget && config.keys[album.compareTarget]) {
          const fresh = compareClients.get(album.compareTarget);
          if (!fresh) {
            const client = new GazelleClient(album.compareTarget, config.keys[album.compareTarget]);
            client.cache.clear();
            compareClients.set(album.compareTarget, client);
          }
        }
        const recheck = await checkCompareItem(album, config, job.threshold, job.controller.signal, compareClients);
        if (recheck.status === "has-flac") job.found += 1;
        else if (recheck.status === "unverified" || recheck.status === "review") job.unverified += 1;
        else job.missing += 1;
        if (album.compareTarget) usedTrackers.add(album.compareTarget);
        if (job.listId) await updateCompareListRecheck(job.listId, album.entryId, recheck);
        job.results.push({ key: markKey(album), status: recheck.status, compareRecheck: recheck });
        job.checked += 1;
        continue;
      }
      job.message = `Checking ${job.checked + 1} of ${job.albums.length}: ${album.artist} – ${album.title}`;
      let clients = defaultClients;
      if (job.listId && Array.isArray(album.sourceTrackers) && album.sourceTrackers.length) {
        const original = clientsFor(album.sourceTrackers);
        if (original.length) clients = original;
        else clients = clientsFor(available);
      }
      for (const client of clients) usedTrackers.add(client.tracker.id);
      const checks = await checkAlbum(album, clients, job.threshold, job.controller.signal);
      const checkedAt = Date.now();
      const status = checks.some((check) => check.status === "found")
        ? "found"
        : checks.some((check) => check.status === "error")
          ? "unverified"
          : checks.some((check) => check.status === "review" && !check.notDuplicate)
            ? "review"
            : "missing";
      if (status === "found") job.found += 1;
      else if (status === "unverified" || status === "review") job.unverified += 1;
      else job.missing += 1;
      const key = markKey(album);
      updates.set(key, { checks, checkedAt });
      job.results.push({ id: album.id, key, status, checks, checkedAt });
      if (job.listId) {
        await updateListRecheck(job.listId, key, { status, checks, checkedAt, trackers: clients.map((client) => client.tracker.id) });
      }
      job.checked += 1;
    }
    if (job.runId) await saveHistoryChecks(job.runId, updates);
    job.status = "done";
    job.trackers = [...usedTrackers];
    const names = job.trackers.map((id) => TRACKERS[id].name).join(" and ");
    job.message = `Checked ${job.checked} ${job.checked === 1 ? "release" : "releases"} against ${names}. ${job.missing} still missing, ${job.found} found, ${job.unverified} unverified.`;
    log(`[recheck ${id}] Finished. ${job.message}${job.runId ? " Results saved to history." : job.listId ? " Results saved to the list." : ""}`);
  } catch (error) {
    if (job.runId && updates.size) await saveHistoryChecks(job.runId, updates).catch(() => undefined);
    if (error.name === "AbortError" || job.controller.signal.aborted) {
      job.status = "cancelled";
      job.message = `Stopped after checking ${job.checked} of ${job.albums.length}.`;
      log(`[recheck ${id}] ${job.message}`);
    } else {
      job.status = "error";
      job.error = error.message || "The check failed.";
      job.message = job.error;
      logError(`[recheck ${id}] Failed: ${job.error}`);
    }
  }
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      if (hasPendingJobs()) {
        const next = rechecks.get(queue[0]);
        if (next) next.message = "Waiting for the discovery search to finish…";
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      const job = rechecks.get(queue.shift());
      if (!job || job.status !== "queued") continue;
      await runRecheck(job);
    }
  } finally {
    running = false;
  }
}

async function enqueue({ albums, trackers, threshold, runId = null, listId = null }) {
  if (!albums.length) throw new Error("There are no releases to check.");
  const config = await readConfig();
  let chosen = (Array.isArray(trackers) ? trackers : []).filter((id) => TRACKERS[id] && config.keys[id]);
  if (!chosen.length) chosen = Object.keys(TRACKERS).filter((id) => config.keys[id]);
  if (!chosen.length) throw new Error("Add tracker access for Redacted, Orpheus, or DIC on the Settings page before checking again.");
  const job = {
    id: randomUUID(),
    status: "queued",
    albums,
    trackers: chosen,
    threshold: Math.min(100, Math.max(70, Number(threshold) || 88)),
    runId,
    listId,
    checked: 0,
    found: 0,
    missing: 0,
    unverified: 0,
    message: "Queued.",
    error: null,
    results: [],
    controller: new AbortController(),
  };
  rechecks.set(job.id, job);
  queue.push(job.id);
  log(`[recheck ${shortId(job.id)}] Queued ${count(albums.length, "release")} to check again.`);
  // Check again looks up links for the selected releases, including services turned on later.
  // Wait while the check is queued or a discovery search is running, and stop if the check is stopped.
  if (runId) {
    scheduleAlbumLinks(albums, runId, {
      canRun: () => job.status !== "queued" && !hasPendingJobs(),
      cancelled: () => job.status === "cancelled" || job.controller.signal.aborted,
    });
  }
  pump().catch((error) => logError(`[recheck] ${error.message}`));
  return getRecheck(job.id);
}

function selectedKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) throw new Error("Select the releases to check again.");
  return new Set(keys.map(String));
}

function matchesSelection(album, selected) {
  const fallback = `${album.artist || ""}\u0000${album.title || ""}`.toLowerCase();
  return selected.has(markKey(album)) || selected.has(fallback) || (album.key != null && selected.has(String(album.key))) || (album.entryId != null && selected.has(String(album.entryId)));
}

export async function recheckHistoryRun(runId, listName = "new", keys = null) {
  const selected = selectedKeys(keys);
  const run = (await readRun(runId)) || getJob(runId);
  if (!run) throw new Error("That run was not found in history.");
  if (run.status === "running" || run.status === "queued") throw new Error("Wait for this search to finish before checking it again.");
  const source = rowsForList(run, listName);
  return enqueue({
    albums: source.filter((album) => matchesSelection(album, selected)),
    trackers: run.options?.trackers || run.trackers || [],
    threshold: run.threshold || run.options?.threshold,
    runId,
  });
}

export async function recheckList(listId, keys = null) {
  const selected = selectedKeys(keys);
  let items = await getListItems(listId);
  const config = await readConfig();
  const compareVisible = Boolean(config.keys.redacted && config.keys.orpheus);
  if (!compareVisible) items = items.filter((item) => !isCompareItem(item));
  items = items.filter((item) => !isCompareItem(item) || (["redacted", "orpheus"].includes(item.compareSource) && ["redacted", "orpheus"].includes(item.compareTarget)));
  items = items.filter((item) => matchesSelection(item, selected));
  const seen = new Set();
  items = items.filter((item) => {
    const key = isCompareItem(item) ? `compare:${item.entryId}` : markKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return enqueue({ albums: items, trackers: [], threshold: 88, listId });
}

export function cancelRecheck(id) {
  const job = rechecks.get(id);
  if (!job) return false;
  if (job.status === "queued") {
    job.status = "cancelled";
    job.message = "Stopped before it started.";
    log(`[recheck ${shortId(job.id)}] Stopped before it started.`);
  } else if (job.status === "running") {
    job.controller.abort();
    job.message = "Stopping…";
    log(`[recheck ${shortId(job.id)}] Stop requested.`);
  }
  return true;
}
