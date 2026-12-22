import http from "node:http";
import net from "node:net";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { WEBUI_DIR } from "./lib/paths.js";
import {
  passwordEnabled,
  passwordMatches,
  sessionValid,
  sessionCookie,
  clearedCookie,
  revokeSessions,
  loginBlocked,
  recordLoginFailure,
  clearLoginFailures,
  clientAddress,
} from "./lib/auth.js";
import { startJob, getJob, getJobOrHistory, cancelJob, hasRunningJob, hasPendingJobs, findAlbumInJob, listActiveJobs, isJobActive, markInterruptedRuns, markDiscoveryNotDuplicate } from "./lib/jobs.js";
import { listRuns, readRun, deleteRun, updateRunAlbumLinks, previousNewAlbumKeys, pruneHistory, clearHistory, historyRetention, seedFoundReleases } from "./lib/history.js";
import { applyMarks, setAlbumMark, MARK_VALUES } from "./lib/marks.js";
import {
  readLists,
  createList,
  renameList,
  deleteList,
  addToList,
  removeFromList,
  setListItemStatus,
  saveNote,
  setMarksForAlbums,
} from "./lib/lists.js";
import { recheckHistoryRun, recheckList, getRecheck, cancelRecheck } from "./lib/recheck.js";
import {
  startComparison,
  getComparison,
  cancelComparison,
  latestComparison,
  savedComparison,
  listComparisonHistory,
  listActiveComparisons,
  deleteComparisonHistory,
  readComparisonHistory,
  pruneComparisonHistoryFiles,
  clearComparisonHistory,
  markComparisonNotDuplicate,
} from "./lib/compare.js";
import { isCompareItem, compareListItem, updateCompareListRecheck } from "./lib/lists.js";
import { HISTORY_DIR } from "./lib/history.js";
import { openReview, rowsForList } from "./lib/results.js";
import { annotateListItem } from "./lib/upload-rules.js";
import { RELEASE_TYPES } from "./lib/release-types.js";
import { findDirectLinks, tidalAccessToken } from "./lib/links.js";
import { applyCacheToJob, applyCachedLinksToListItems, seedCacheFromHistory, writeCachedLinks, readCachedLinks, enabledLinkServices, missingLinkServices, linkCacheKey, DISCOGS_LOOKUP_VERSION } from "./lib/link-cache.js";
import { backfillHistoryLinks, scheduleAlbumLinks } from "./lib/backfill-links.js";
import { discogsThrottle, DISCOGS_USER_AGENT, retryAfterMs } from "./lib/throttle.js";
import { GazelleClient, TRACKERS, dicSessionCookie } from "./lib/gazelle.js";
import { downloadComparisonTorrents } from "./lib/torrent-download.js";
import {
  startUploadAudit,
  latestUploadAudit,
  getUploadAudit,
  cancelUploadAudit,
  resumeUploadAudit,
  uploadAuditAvailable,
} from "./lib/upload-audit.js";
import {
  startTranscodeScan,
  latestTranscodeScan,
  getTranscodeScan,
  cancelTranscodeScan,
  resumeTranscodeScan,
  markTranscodeUploaded,
  markTranscodeUploads,
  detectTranscodeUpload,
  skipTranscodeOpportunity,
  skipTranscodeOpportunities,
  unskipTranscodeOpportunity,
  clearTranscodeSkips,
  resetTranscodeChecks,
  backupTranscodeCache,
  flushTranscodeSaves,
  transcodeAvailable,
} from "./lib/transcode.js";
import {
  startFillableScan,
  latestFillableScan,
  getFillableScan,
  cancelFillableScan,
  resumeFillableScan,
  fillableAvailable,
} from "./lib/fillable.js";
import {
  startSnipeScan,
  latestSnipeScan,
  getSnipeScan,
  cancelSnipeScan,
  resumeSnipeScan,
  resetSnipePosition,
  snipeAvailable,
} from "./lib/snipe.js";
import { readConfig, saveApiKey, saveHiddenLinkServices, saveHistoryRetention, saveHideMarkedReleases, configIsWritable, formatStoredConfig, saveSetupCompleted, initializeSetupState } from "./lib/config.js";
import { normalizeQbitUrl, testQbit } from "./lib/qbit.js";
import { log, logError, shortId } from "./lib/log.js";

const SETUP_PAGES = new Set(["/", "/index.html", "/settings", "/settings.html", "/history", "/history.html", "/lists", "/lists.html", "/compare", "/compare.html", "/uploads", "/uploads.html", "/transcode", "/transcode.html", "/fillable", "/fillable.html", "/snipe", "/snipe.html"]);

function setupPostponed(req) {
  return String(req.headers.cookie || "")
    .split(";")
    .some((part) => part.trim() === "gaplist-setup-later=1");
}

async function setupRedirect(req, url) {
  if (!SETUP_PAGES.has(url.pathname) || setupPostponed(req)) return false;
  const config = await readConfig();
  if (config.setupCompleted) return false;
  return configIsWritable();
}

const PUBLIC_DIR = WEBUI_DIR;
const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || "127.0.0.1";
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 10_000_000) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const error = new Error("Request body must be a JSON object.");
    error.statusCode = 400;
    throw error;
  }
  return body;
}

function supportedCompareItem(item) {
  return ["redacted", "orpheus"].includes(item.compareSource) && ["redacted", "orpheus"].includes(item.compareTarget);
}

async function compareAvailable() {
  const config = await readConfig();
  return Boolean(config.keys.redacted && config.keys.orpheus);
}

async function uploadsAvailable() {
  return uploadAuditAvailable(await readConfig());
}

async function transcodePageAvailable() {
  return transcodeAvailable(await readConfig());
}

async function fillablePageAvailable() {
  return fillableAvailable(await readConfig());
}

async function snipePageAvailable() {
  return snipeAvailable(await readConfig());
}

async function pruneComparisonHistory(limit) {
  const keep = limit ?? (await historyRetention());
  if (!(await compareAvailable())) return 0;
  return pruneComparisonHistoryFiles(keep);
}

async function settingsSummary() {
  const config = await readConfig();
  const summary = {
    hiddenLinkServices: config.hiddenLinkServices,
    historyRetention: config.historyRetention,
    hideMarkedReleases: config.hideMarkedReleases,
    configReadOnly: !(await configIsWritable()),
    setupCompleted: config.setupCompleted,
  };
  for (const [id, tracker] of Object.entries(TRACKERS)) {
    summary[id] = {
      name: tracker.name,
      saved: Boolean(config.keys[id]),
      source: config.sources[id],
      limit: tracker.scope,
    };
  }
  summary.discogs = {
    name: "Discogs",
    saved: Boolean(config.keys.discogs),
    source: config.sources.discogs,
    limit: "personal access token, documented limit of 60 requests per minute",
  };
  summary.tidalClientId = {
    name: "TIDAL client ID",
    saved: Boolean(config.keys.tidalClientId),
    source: config.sources.tidalClientId,
  };
  summary.tidalClientSecret = {
    name: "TIDAL client secret",
    saved: Boolean(config.keys.tidalClientSecret),
    source: config.sources.tidalClientSecret,
  };
  summary.qbit = {
    saved: Boolean(config.keys.qbitUrl && config.keys.qbitUser && config.keys.qbitPassword),
  };
  return summary;
}

async function checkDiscogsToken(token) {
  return discogsThrottle.schedule(async () => {
    const response = await fetch("https://api.discogs.com/oauth/identity", {
      headers: {
        Authorization: `Discogs token=${token}`,
        "User-Agent": DISCOGS_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 429) {
      discogsThrottle.pauseFor(retryAfterMs(response, 60_000));
      throw new Error("Discogs rate limit reached. Try again in a minute.");
    }
    if (!response.ok) throw new Error(`Discogs rejected the token (HTTP ${response.status}).`);
    const json = await response.json();
    return { ok: true, username: json.username || null };
  });
}

async function checkTidalCredentials(clientId, clientSecret) {
  await tidalAccessToken(clientId, clientSecret);
  return { ok: true };
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function decodeCodePoint(entity, code) {
  return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
}

function decodeEntities(value) {
  return String(value ?? "")
    .replace(/&#(\d+);/g, (entity, code) => decodeCodePoint(entity, Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (entity, code) => decodeCodePoint(entity, parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const EXPORT_SERVICES = [
  ["deezer", "Deezer"],
  ["tidal", "TIDAL"],
  ["qobuz", "Qobuz"],
  ["apple", "Apple Music"],
  ["amazon", "Amazon Music"],
  ["spotify", "Spotify"],
];

function deezerReleaseUrl(album, links) {
  const candidates = [links.deezer, album.links?.deezer, album.link];
  return candidates.find((url) => url && /deezer\.com\/(?:[a-z]{2}\/)?album\//i.test(url)) || "";
}

function selectedKeySet(keys) {
  if (!Array.isArray(keys)) return null;
  const selected = new Set(keys.filter((key) => typeof key === "string" && key).map(String));
  return selected.size ? selected : null;
}

function discoverExportKey(album) {
  return String(album.key || `${album.artist || ""}\u0000${album.title || ""}`.toLowerCase());
}

function sendCsv(res, filename, csv) {
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": downloadDisposition(filename, "csv"),
    "Cache-Control": "no-store",
  });
  res.end("\uFEFF" + csv);
}

function downloadDisposition(filename, extension) {
  const full = `${filename}.${extension}`;
  const ascii = full.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(full)}`;
}

function albumLinks(album) {
  if (album.directLinks && album.directLinksVersion !== 7 && album.partialLinksVersion === 7) {
    return { ...(album.directLinks || {}), ...(album.partialLinks || {}) };
  }
  return { ...(album.partialLinks || {}), ...(album.directLinks || {}) };
}

function trackerSummary(album) {
  return (album.recheck?.checks || album.checks || [])
    .map((check) => {
      if (check.status === "found" && check.match) {
        return `${check.trackerName}: matched ${decodeEntities(check.match.artist || "")} – ${decodeEntities(check.match.title || "")} (title ${check.titleScore}%, artist ${check.artistScore}%)${check.match.url ? ` ${check.match.url}` : ""}`;
      }
      if (check.status === "error") return `${check.trackerName}: ${check.error || "check failed"}`;
      if (check.status === "skipped") return `${check.trackerName}: not checked because another checked tracker already matched`;
      return `${check.trackerName}: no match`;
    })
    .map((text, index) => {
      const check = (album.recheck?.checks || album.checks || [])[index];
      const formats = check?.status === "found" && Array.isArray(check.match?.formats) ? check.match.formats : [];
      return formats.length ? `${text} [formats: ${formats.join(", ")}]` : text;
    })
    .join(" | ");
}

function toCsv(rows, listName, hiddenLinkServices = []) {
  const hidden = new Set(hiddenLinkServices);
  const exportServices = EXPORT_SERVICES.filter(([key]) => !hidden.has(key));
  const header = [
    "List",
    "Artist",
    "Release",
    "Year",
    "Release date",
    "Type",
    "Tracks",
    "Deezer release ID",
    "Barcode",
    ...exportServices.map(([, name]) => `${name} release page`),
    ...(hidden.has("discogs") ? [] : ["Discogs release"]),
    "TIDAL quality",
    "Mark",
    "Note",
    ...exportServices.filter(([key]) => key !== "deezer").map(([, name]) => `${name} search`),
    ...(hidden.has("amazon") ? [] : ["Amazon store page"]),
    "Tracker results",
    "Upload rules",
    "Link lookup",
    "Cover",
    ...(rows.some(isCompareItem) ? ["Comparison", "Source FLAC", "Comparison result", "Destination release", "Torrent ID", "Destination", "Target group ID", "Target editions"] : []),
  ];
  const lines = [header.join(",")];
  for (const album of rows) {
    const links = albumLinks(album);
    const deezer = deezerReleaseUrl(album, links);
    const direct = exportServices.map(([key]) => (key === "deezer" ? deezer : links[key] || ""));
    const searches = exportServices.filter(([key]) => key !== "deezer").map(([key]) => (links[key] ? "" : album.links?.[key] || ""));
    lines.push(
      [
        listName,
        album.artist,
        album.title,
        album.year,
        album.releaseDate,
        album.releaseType || album.recordType,
        album.tracks,
        album.id,
        album.upc || "",
        ...direct,
        ...(hidden.has("discogs") ? [] : [links.discogs || ""]),
        album.tidalQuality || "",
        album.mark || "",
        album.note || "",
        ...searches,
        ...(hidden.has("amazon") ? [] : [links.amazonStore || ""]),
        trackerSummary(album),
        [
          ...(album.uploadRestriction || []).map((reason) => `Do Not Upload: ${reason}`),
          ...(album.uploadWarning || []).map((reason) => `Possible Do Not Upload match: ${reason}`),
        ].join(" | "),
        isCompareItem(album) ? "" : album.directLinks && album.directLinksVersion === 7 ? "complete" : album.partialLinks ? "partial" : "not looked up",
        album.cover || "",
        ...(rows.some(isCompareItem) ? compareExportCells(album) : []),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\r\n");
}

function compareExportDetails(album) {
  if (!isCompareItem(album)) return null;
  const source = album.sourceName || "source tracker";
  const target = album.targetName || "destination tracker";
  const recheck = album.compareRecheck;
  let result = album.destination === "add-format"
    ? `Add Format into an existing group on ${target}`
    : album.destination === "missing-flac" ? `On ${target} without FLAC` : `Missing from ${target}`;
  if (recheck?.status === "has-flac") result = `${target} now has FLAC`;
  else if (recheck?.status === "missing-flac") result = `On ${target} without FLAC`;
  else if (recheck?.status === "missing") result = `Missing from ${target}`;
  else if (recheck?.status === "unverified") result = "Unverified";
  return {
    comparison: `FLAC on ${source}, missing FLAC on ${target}`,
    sourceFlac: album.sourceUrl || "",
    result,
    destinationRelease: recheck?.targetUrl || album.targetUrl || "",
    torrentId: album.torrentId ?? "",
    destination: album.destination || "",
    targetGroupId: album.targetGroupId ?? "",
    targetEditions: Array.isArray(album.targetEditions) ? album.targetEditions.join(" | ") : "",
  };
}

function compareExportCells(album) {
  const details = compareExportDetails(album);
  return details
    ? [details.comparison, details.sourceFlac, details.result, details.destinationRelease, details.torrentId, details.destination, details.targetGroupId, details.targetEditions]
    : ["", "", "", "", "", "", "", ""];
}

function showNavigationLink(html, attribute) {
  return html.replace(new RegExp(`(<a\\b[^>]*\\s${attribute}\\b[^>]*?)\\s+hidden(?=[\\s>])`), "$1");
}

async function renderNavigation(html) {
  let page = html;
  try {
    if (await compareAvailable()) page = showNavigationLink(page, "data-compare-link");
    if (await uploadsAvailable()) page = showNavigationLink(page, "data-uploads-link");
    if (await transcodePageAvailable()) page = showNavigationLink(page, "data-transcode-link");
    if (await fillablePageAvailable()) page = showNavigationLink(page, "data-fillable-link");
    if (await snipePageAvailable()) page = showNavigationLink(page, "data-snipe-link");
  } catch {
  }
  if (passwordEnabled()) page = showNavigationLink(page, "data-logout");
  return page;
}

const discogsRefreshAttempted = new Set();

async function scheduleStaleDiscogsLinks(job, runId = job?.id || null) {
  if (!job) return;
  const enabled = await enabledLinkServices();
  if (!enabled.includes("discogs")) return;
  const stale = [];
  for (const list of ["results", "differences", "excluded", "unverified"]) {
    for (const album of job[list] || []) {
      const key = linkCacheKey(album);
      if (discogsRefreshAttempted.has(`${runId}:${key}`)) continue;
      const links = { ...(album.partialLinks || {}), ...(album.directLinks || {}) };
      if (links.discogs) continue;
      const cached = await readCachedLinks(album);
      const source = cached || {
        lookedUpServices: Array.isArray(album.linkServices) ? album.linkServices : undefined,
        directLinks: links,
        discogsLookupVersion: album.discogsLookupVersion,
      };
      if (!missingLinkServices(source, ["discogs"]).includes("discogs")) continue;
      if (cached?.directLinks?.discogs) continue;
      if (!cached && source.discogsLookupVersion === DISCOGS_LOOKUP_VERSION) continue;
      discogsRefreshAttempted.add(`${runId}:${key}`);
      stale.push(album);
    }
  }
  if (stale.length) scheduleAlbumLinks(stale, runId);
}

async function serveStatic(req, res, pathname) {
  const relative =
    pathname === "/"
      ? "index.html"
      : pathname === "/settings"
        ? "settings.html"
        : pathname === "/history"
          ? "history.html"
          : pathname === "/lists"
            ? "lists.html"
            : pathname === "/compare"
              ? "compare.html"
            : pathname === "/uploads"
              ? "uploads.html"
            : pathname === "/transcode"
              ? "transcode.html"
            : pathname === "/fillable"
              ? "fillable.html"
            : pathname === "/snipe"
              ? "snipe.html"
          : pathname === "/setup"
            ? "setup.html"
          : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, relative));
  const withinPublic = path.relative(PUBLIC_DIR, filePath);
  if (withinPublic.startsWith("..") || path.isAbsolute(withinPublic)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    let data = await fs.readFile(filePath);
    if (path.extname(filePath) === ".html") data = await renderNavigation(data.toString("utf8"));
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  } catch {
    if (String(req.headers.accept || "").includes("text/html") && !path.extname(pathname)) {
      try {
        const page = await renderNavigation(await fs.readFile(path.join(PUBLIC_DIR, "not-found.html"), "utf8"));
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        res.end(page);
        return;
      } catch {
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === "GET" && pathname === "/api/settings") {
    return sendJson(res, 200, await settingsSummary());
  }

  const changesSettings =
    req.method === "POST" &&
    (pathname === "/api/settings" || pathname === "/api/settings/history" || pathname === "/api/settings/links" || pathname === "/api/settings/marked" || pathname === "/api/setup");
  if (req.method === "POST" && pathname === "/api/setup" && !(await configIsWritable())) {
    return sendJson(res, 403, { error: "Settings are read-only because the config file is read-only." });
  }
  if (req.method === "POST" && pathname === "/api/setup") {
    const body = await readBody(req);
    if (body.historyRetention !== undefined) {
      try {
        const retention = await saveHistoryRetention(body.historyRetention);
        await pruneHistory(retention, listActiveJobs().map((run) => run.id));
        await pruneComparisonHistory(retention);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    await saveSetupCompleted(true);
    log("[setup] Setup completed.");
    return sendJson(res, 200, await settingsSummary());
  }
  if (changesSettings && !(await configIsWritable())) {
    return sendJson(res, 403, { error: "Settings are read-only because the config file is read-only." });
  }

  if (req.method === "POST" && pathname === "/api/settings/history") {
    const body = await readBody(req);
    try {
      const retention = await saveHistoryRetention(body.historyRetention);
      const removedDiscovery = await pruneHistory(retention, listActiveJobs().map((run) => run.id));
      const removed = removedDiscovery + (await pruneComparisonHistory(retention));
      return sendJson(res, 200, { historyRetention: retention, removed });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/settings/marked") {
    const body = await readBody(req);
    const hideMarkedReleases = await saveHideMarkedReleases(body.hideMarkedReleases === true);
    return sendJson(res, 200, { hideMarkedReleases });
  }

  if (req.method === "POST" && pathname === "/api/settings/links") {
    const body = await readBody(req);
    try {
      const hiddenLinkServices = await saveHiddenLinkServices(body.hiddenLinkServices);
      return sendJson(res, 200, { hiddenLinkServices });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/settings") {
    const body = await readBody(req);
    for (const id of Object.keys(TRACKERS)) {
      if (body[`clear_${id}`]) {
        await saveApiKey(id, "");
        continue;
      }
      if (typeof body[id] !== "string" || !body[id].trim()) continue;
      let value = body[id].trim();
      if (id === "dic") {
        try {
          value = dicSessionCookie(value);
        } catch (error) {
          return sendJson(res, 400, { error: `DIC session cookie was not saved. ${error.message}`, tracker: id });
        }
        if (!value) continue;
      }
      try {
        await new GazelleClient(id, value).test();
      } catch (error) {
        return sendJson(res, 400, {
          error: `${TRACKERS[id].name} ${TRACKERS[id].cookie ? "session cookie" : "key"} was not saved. ${error.message}`,
          tracker: id,
        });
      }
      await saveApiKey(id, value);
    }

    if (body.clear_discogs) await saveApiKey("discogs", "");
    if (typeof body.discogs === "string" && body.discogs.trim()) {
      try {
        await checkDiscogsToken(body.discogs.trim());
      } catch (error) {
        return sendJson(res, 400, { error: `Discogs token was not saved. ${error.message}` });
      }
      await saveApiKey("discogs", body.discogs.trim());
    }

    if (body.clear_tidal) {
      await saveApiKey("tidalClientId", "");
      await saveApiKey("tidalClientSecret", "");
    }
    const tidalId = typeof body.tidalClientId === "string" ? body.tidalClientId.trim() : "";
    const tidalSecret = typeof body.tidalClientSecret === "string" ? body.tidalClientSecret.trim() : "";
    if (tidalId || tidalSecret) {
      const current = await readConfig();
      const clientId = tidalId || current.keys.tidalClientId;
      const clientSecret = tidalSecret || current.keys.tidalClientSecret;
      if (!clientId || !clientSecret) {
        return sendJson(res, 400, { error: "Enter both the TIDAL client ID and client secret." });
      }
      try {
        await checkTidalCredentials(clientId, clientSecret);
      } catch (error) {
        return sendJson(res, 400, { error: `TIDAL credentials were not saved. ${error.message}` });
      }
      await saveApiKey("tidalClientId", clientId);
      await saveApiKey("tidalClientSecret", clientSecret);
    }

    if (body.clear_qbit) {
      await saveApiKey("qbitUrl", "");
      await saveApiKey("qbitUser", "");
      await saveApiKey("qbitPassword", "");
    }
    const qbitUrlInput = typeof body.qbitUrl === "string" ? body.qbitUrl.trim() : "";
    const qbitUserInput = typeof body.qbitUser === "string" ? body.qbitUser.trim() : "";
    const qbitPasswordInput = typeof body.qbitPassword === "string" ? body.qbitPassword : "";
    if (qbitUrlInput || qbitUserInput || qbitPasswordInput) {
      const current = await readConfig();
      const qbitUrl = qbitUrlInput || current.keys.qbitUrl;
      const qbitUser = qbitUserInput || current.keys.qbitUser;
      const qbitPassword = qbitPasswordInput || current.keys.qbitPassword;
      if (!qbitUrl || !qbitUser || !qbitPassword) {
        return sendJson(res, 400, { error: "Enter the qBittorrent address, username, and password." });
      }
      let origin;
      try {
        origin = normalizeQbitUrl(qbitUrl);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      try {
        await testQbit({ qbitUrl: origin, qbitUser, qbitPassword });
      } catch (error) {
        return sendJson(res, 400, { error: `qBittorrent was not saved. ${error.message}` });
      }
      await saveApiKey("qbitUrl", origin);
      await saveApiKey("qbitUser", qbitUser);
      await saveApiKey("qbitPassword", qbitPassword);
    }
    return sendJson(res, 200, await settingsSummary());
  }

  if (req.method === "POST" && pathname === "/api/test-tracker") {
    const body = await readBody(req);
    if (body.tracker === "discogs") {
      const config = await readConfig();
      const token = String(body.apiKey || "").trim() || config.keys.discogs;
      if (!token) return sendJson(res, 400, { ok: false, error: "No Discogs token is saved." });
      try {
        return sendJson(res, 200, await checkDiscogsToken(token));
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (body.tracker === "qbit") {
      const config = await readConfig();
      const qbitUrl = String(body.qbitUrl || "").trim() || config.keys.qbitUrl;
      const qbitUser = String(body.qbitUser || "").trim() || config.keys.qbitUser;
      const qbitPassword = (typeof body.qbitPassword === "string" && body.qbitPassword ? body.qbitPassword : "") || config.keys.qbitPassword;
      if (!qbitUrl || !qbitUser || !qbitPassword) {
        return sendJson(res, 400, { ok: false, error: "Enter the qBittorrent address, username, and password." });
      }
      try {
        const origin = normalizeQbitUrl(qbitUrl);
        await testQbit({ qbitUrl: origin, qbitUser, qbitPassword });
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (body.tracker === "tidal") {
      const config = await readConfig();
      if (!config.keys.tidalClientId || !config.keys.tidalClientSecret) {
        return sendJson(res, 400, { ok: false, error: "No TIDAL credentials are saved." });
      }
      try {
        return sendJson(res, 200, await checkTidalCredentials(config.keys.tidalClientId, config.keys.tidalClientSecret));
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (!TRACKERS[body.tracker]) return sendJson(res, 400, { error: "Unknown tracker." });
    const config = await readConfig();
    let key = String(body.apiKey || "").trim() || config.keys[body.tracker];
    if (body.tracker === "dic" && key) {
      try {
        key = dicSessionCookie(key);
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    try {
      const result = await new GazelleClient(body.tracker, key).test();
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/discover") {
    const body = await readBody(req);
    const threshold = Math.min(100, Math.max(70, Math.round(Number(body.threshold) || 88)));
    const trackers = Array.isArray(body.trackers)
      ? [...new Set(body.trackers.filter((id) => TRACKERS[id]))]
      : [];
    const allowed = new Set(RELEASE_TYPES);
    const recordTypes = Array.isArray(body.recordTypes)
      ? body.recordTypes.filter((type) => allowed.has(type))
      : ["album", "ep"];
    if (!recordTypes.length) recordTypes.push("album");

    let yearFrom = null;
    let yearTo = null;
    const yearRange = String(body.yearRange ?? "").trim();
    if (yearRange) {
      const currentYear = new Date().getFullYear();
      const match = yearRange.match(/^(\d{4})?\s*(?:[-–—]|to)\s*(\d{4})?$|^(\d{4})$/i);
      if (!match || (!match[1] && !match[2] && !match[3])) {
        return sendJson(res, 400, { error: "Enter the release year as a range such as 2000-2026, or as a single year such as 1999." });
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
          return sendJson(res, 400, { error: `Release years must be from 1000 to ${currentYear + 1}.` });
        }
      }
      if (yearFrom && yearTo && yearFrom > yearTo) {
        return sendJson(res, 400, { error: "The first year in the range must be the same as or earlier than the second year." });
      }
    }

    const artistNames = [...new Set(String(body.artist || "").split(";").map((name) => name.trim()).filter(Boolean))];
    if (artistNames.length > 20) {
      return sendJson(res, 400, { error: "Enter up to 20 artist names, separated by semicolons." });
    }

    const countValue = body.count === undefined || body.count === null || String(body.count).trim() === "" ? 100 : Number(body.count);
    if (!Number.isFinite(countValue)) return sendJson(res, 400, { error: "Releases to check must be a number." });
    const requestedCount = Math.min(1000, Math.max(1, Math.floor(countValue)));

    const background = body.background === true;
    const config = await readConfig();
    const keys = {};
    for (const id of trackers) {
      keys[id] = config.keys[id] || "";
      if (!keys[id]) {
        return sendJson(res, 400, {
          error: TRACKERS[id].cookie
            ? `Add the ${TRACKERS[id].name} session cookie on the Settings page, or uncheck that tracker.`
            : `Add an API key for ${TRACKERS[id].name} on the Settings page, or uncheck that tracker.`,
        });
      }
    }

    const excludeWords = String(body.excludeWords ?? "")
      .split(",")
      .map((word) => word.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 50);

    const skipPrevious = body.skipPrevious === true;
    const skipKeys = new Set();

    const qualityOptions = ["24-bit", "16-bit", "unknown"];
    const qualities = Array.isArray(body.qualities)
      ? [...new Set(body.qualities.filter((quality) => qualityOptions.includes(quality)))]
      : qualityOptions;
    if (!qualities.length) {
      return sendJson(res, 400, { error: "Choose at least one TIDAL quality: 24-bit, 16-bit, or unknown." });
    }

    if (!background && hasPendingJobs()) {
      return sendJson(res, 409, {
        error: hasRunningJob()
          ? "A discovery run is already in progress. Stop it before starting another, or check Run in background to queue this search."
          : "Background searches are waiting to run. Check Run in background to add this search to the queue.",
      });
    }

    const job = startJob({
      count: requestedCount,
      skipPrevious,
      skipKeys,
      excludeWords,
      qualities,
      threshold,
      trackers,
      recordTypes,
      artist: String(body.artist || "").trim(),
      hideMarkedReleases: config.hideMarkedReleases,
      yearFrom,
      yearTo,
      keys,
      background,
    });
    return sendJson(res, 202, job);
  }

  if (req.method === "GET" && pathname === "/api/history") {
    await pruneHistory(undefined, listActiveJobs().map((run) => run.id));
    await pruneComparisonHistory();
    const saved = await listRuns();
    const active = listActiveJobs();
    const activeIds = new Set(active.map((run) => run.id));
    const includeCompare = await compareAvailable();
    const savedComparisons = includeCompare ? await listComparisonHistory() : [];
    const activeComparisons = includeCompare ? listActiveComparisons() : [];
    const activeComparisonIds = new Set(activeComparisons.map((run) => run.id));
    const comparisons = [...activeComparisons, ...savedComparisons.filter((run) => !activeComparisonIds.has(run.id))];
    const runs = [...active, ...saved.filter((run) => !activeIds.has(run.id)), ...comparisons]
      .sort((a, b) => {
        const rank = (run) => (run.status === "running" ? 0 : run.status === "queued" ? 1 : 2);
        return rank(a) - rank(b) || (b.startedAt || 0) - (a.startedAt || 0);
      });
    return sendJson(res, 200, { runs, historyRetention: await historyRetention(), compareAvailable: includeCompare });
  }

  if (req.method === "DELETE" && pathname === "/api/history") {
    const removedDiscovery = await clearHistory(listActiveJobs().map((run) => run.id));
    const removedCompare = (await compareAvailable()) ? await clearComparisonHistory() : 0;
    log(`[history] Cleared ${removedDiscovery + removedCompare} saved ${removedDiscovery + removedCompare === 1 ? "run" : "runs"}.`);
    return sendJson(res, 200, { removed: removedDiscovery + removedCompare });
  }

  const markMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/marks\/([^/]+)$/);
  if (markMatch && req.method === "POST") {
    const runId = markMatch[1];
    const albumId = decodeURIComponent(markMatch[2]);
    const body = await readBody(req);
    const mark = body.mark === null || body.mark === "" ? null : String(body.mark);
    if (mark !== null && !MARK_VALUES.includes(mark)) {
      return sendJson(res, 400, { error: "Mark a release as uploaded or skipped." });
    }
    let album = findAlbumInJob(runId, albumId);
    if (!album) {
      const saved = await readRun(runId);
      for (const list of ["results", "differences", "excluded", "unverified"]) {
        album ||= (saved?.[list] || []).find((item) => String(item.id) === albumId) || null;
      }
    }
    if (!album) return sendJson(res, 404, { error: "That release was not found in this run." });
    const savedMark = await setAlbumMark(album, mark);
    const live = findAlbumInJob(runId, albumId);
    if (live) live.mark = savedMark;
    return sendJson(res, 200, { mark: savedMark });
  }

  if (pathname === "/api/lists" && req.method === "GET") {
    const lists = await readLists();
    const includeCompare = await compareAvailable();
    for (const list of lists.lists) {
      await applyCachedLinksToListItems(list.items);
      if (!includeCompare) list.items = list.items.filter((item) => !isCompareItem(item));
      list.items = list.items.filter((item) => !isCompareItem(item) || supportedCompareItem(item)).map(annotateListItem);
      scheduleStaleDiscogsLinks({ results: list.items.filter((item) => !isCompareItem(item)) }, null)
        .catch((error) => logError(`Could not refresh Discogs links: ${error.message}`));
    }
    return sendJson(res, 200, { ...lists, compareAvailable: includeCompare });
  }
  if (pathname === "/api/lists" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 201, await createList(body.name));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const listExport = pathname.match(/^\/api\/lists\/([a-f0-9-]+)\/export$/);
  if (listExport && req.method === "GET") {
    const { lists } = await readLists();
    const list = lists.find((item) => item.id === listExport[1]);
    if (!list) return sendJson(res, 404, { error: "That list was not found." });
    await applyCachedLinksToListItems(list.items);
    const includeCompare = await compareAvailable();
    const rows = list.items
      .filter((item) => includeCompare || !isCompareItem(item))
      .filter((item) => !isCompareItem(item) || supportedCompareItem(item))
      .map((item) => annotateListItem({ ...item, mark: item.mark || null }));
    const filename = list.name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "list";
    const { hiddenLinkServices } = await readConfig();
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": downloadDisposition(filename, "csv"),
    });
    return res.end("\uFEFF" + toCsv(rows, list.name, hiddenLinkServices));
  }

  if (listExport && req.method === "POST") {
    const { lists } = await readLists();
    const list = lists.find((item) => item.id === listExport[1]);
    if (!list) return sendJson(res, 404, { error: "That list was not found." });
    const body = await readBody(req);
    const selected = selectedKeySet(body.keys);
    if (!selected) return sendJson(res, 400, { error: "Select at least one release to export." });
    await applyCachedLinksToListItems(list.items);
    const includeCompare = await compareAvailable();
    const rows = list.items
      .filter((item) => includeCompare || !isCompareItem(item))
      .filter((item) => !isCompareItem(item) || supportedCompareItem(item))
      .filter((item) => selected.has(String(item.entryId || item.key)))
      .map((item) => annotateListItem({ ...item, mark: item.mark || null }));
    if (!rows.length) return sendJson(res, 400, { error: "The selected releases are not on this list." });
    const filename = `${list.name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "list"}-selected`;
    const { hiddenLinkServices } = await readConfig();
    return sendCsv(res, filename, toCsv(rows, list.name, hiddenLinkServices));
  }

  const listMatch = pathname.match(/^\/api\/lists\/([a-f0-9-]+)(?:\/(items|remove|status|recheck))?$/);
  if (listMatch) {
    const listId = listMatch[1];
    const action = listMatch[2] || "";
    try {
      if (!action && req.method === "PATCH") {
        const body = await readBody(req);
        return sendJson(res, 200, await renameList(listId, body.name));
      }
      if (!action && req.method === "DELETE") {
        return sendJson(res, 200, await deleteList(listId));
      }
      if (action === "items" && req.method === "POST") {
        const body = await readBody(req);
        if (typeof body.comparisonId === "string") {
          if (!(await compareAvailable())) return sendJson(res, 400, { error: "Compare needs access saved for Redacted and Orpheus." });
          const comparison = await savedComparison(body.comparisonId);
          if (!comparison) return sendJson(res, 404, { error: "That comparison was not found." });
          const wanted = new Set(Array.isArray(body.keys) ? body.keys.map(String) : []);
          const albums = [...(comparison.results || []), ...(comparison.possibleDuplicates || []).filter((item) => item.notDuplicate)]
            .filter((item) => wanted.has(`${item.groupId || ""}:${item.torrentId}`))
            .map((item) => compareListItem(item, comparison));
          if (!albums.length) return sendJson(res, 400, { error: "Select the releases to add to a list." });
          return sendJson(res, 200, await addToList(listId, albums, [], body.allowDuplicates === true));
        }
        let albums = (Array.isArray(body.albums) ? body.albums.slice(0, 2000) : [])
          .filter((album) => album?.origin !== "compare");
        let sourceTrackers = [];
        if (typeof body.runId === "string" && /^[a-f0-9-]{36}$/.test(body.runId)) {
          const run = await getJobOrHistory(body.runId);
          sourceTrackers = (run?.options?.trackers || run?.trackers || []).filter((id) => TRACKERS[id]);
          const blocked = new Set(
            rowsForList(run, "possible-duplicates")
              .filter((album) => (album.checks || []).some(openReview))
              .flatMap((album) => [String(album.key || ""), String(album.id || "")].filter(Boolean)),
          );
          albums = albums.filter((album) => !blocked.has(String(album.key || "")) && !blocked.has(String(album.id || "")));
        }
        if (!albums.length) {
          return sendJson(res, 400, {
            error: body.runId
              ? "Mark a possible duplicate as checked, not a duplicate, before adding it to a list."
              : "Select the releases to add to a list.",
          });
        }
        return sendJson(res, 200, await addToList(listId, albums, sourceTrackers, body.allowDuplicates === true, !(await compareAvailable())));
      }
      if (action === "remove" && req.method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 200, await removeFromList(listId, body.keys));
      }
      if (action === "status" && req.method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 200, await setListItemStatus(listId, body.keys, body.status));
      }
      if (action === "recheck" && req.method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 202, await recheckList(listId, Array.isArray(body.keys) ? body.keys : null));
      }
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/notes" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, await saveNote(body.album || {}, body.note));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/marks" && req.method === "POST") {
    const body = await readBody(req);
    const mark = MARK_VALUES.includes(body.mark) ? body.mark : null;
    if (body.mark && !mark) return sendJson(res, 400, { error: "Choose uploaded or skipped." });
    const albums = Array.isArray(body.albums) ? body.albums.slice(0, 2000).filter((album) => album && album.title && album.artist) : [];
    try {
      const updated = await setMarksForAlbums(albums, mark);
      return sendJson(res, 200, { updated, mark });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const historyRecheck = pathname.match(/^\/api\/history\/([a-f0-9-]+)\/recheck$/);
  if (historyRecheck && req.method === "POST") {
    const body = await readBody(req);
    const list = ["new", "differences", "excluded", "missing-flac", "unverified", "all"].includes(body.list) ? body.list : "new";
    try {
      return sendJson(res, 202, await recheckHistoryRun(historyRecheck[1], list, body.keys));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/compare/latest" && req.method === "GET") {
    if (!(await compareAvailable())) return sendJson(res, 200, { comparison: null });
    return sendJson(res, 200, { comparison: await latestComparison() });
  }

  if (pathname === "/api/compare" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 202, await startComparison(body));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const compareMarkMatch = pathname.match(/^\/api\/compare\/([a-f0-9-]+)\/not-duplicate$/);
  if (compareMarkMatch && req.method === "POST") {
    if (!(await compareAvailable())) return sendJson(res, 404, { error: "That comparison was not found." });
    const body = await readBody(req);
    const comparison = await markComparisonNotDuplicate(compareMarkMatch[1], body.key, body.notDuplicate !== false);
    if (!comparison) return sendJson(res, 404, { error: "That possible duplicate was not found." });
    return sendJson(res, 200, comparison);
  }

  const torrentDownloadMatch = pathname.match(/^\/api\/compare\/([a-f0-9-]+)\/torrents$/);
  if (torrentDownloadMatch && req.method === "POST") {
    if (!(await compareAvailable())) return sendJson(res, 404, { error: "That comparison was not found." });
    const body = await readBody(req);
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const download = await downloadComparisonTorrents(torrentDownloadMatch[1], body.keys, controller.signal);
      log(`[compare ${shortId(torrentDownloadMatch[1])}] Prepared ${download.filename} for download.`);
      const ascii = download.filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      res.writeHead(200, {
        "Content-Type": download.contentType,
        "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(download.filename)}`,
        "Content-Length": download.body.length,
        "Cache-Control": "no-store",
      });
      return res.end(download.body);
    } catch (error) {
      if (controller.signal.aborted) return;
      logError(`[compare ${shortId(torrentDownloadMatch[1])}] Torrent download failed: ${error.message || "unknown error"}`);
      return sendJson(res, error.statusCode || 502, { error: error.message || "The torrent files could not be downloaded." });
    }
  }

  if (pathname === "/api/uploads/latest" && req.method === "GET") {
    return sendJson(res, 200, { audit: await latestUploadAudit() });
  }

  if (pathname === "/api/uploads" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 202, await startUploadAudit(body));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const uploadMatch = pathname.match(/^\/api\/uploads\/([a-f0-9-]+)(\/cancel|\/resume)?$/);
  if (uploadMatch) {
    const audit = await getUploadAudit(uploadMatch[1]);
    if (!audit) return sendJson(res, 404, { error: "That upload check was not found." });
    if (uploadMatch[2] === "/cancel" && req.method === "POST") {
      cancelUploadAudit(uploadMatch[1]);
      return sendJson(res, 200, await getUploadAudit(uploadMatch[1]));
    }
    if (uploadMatch[2] === "/resume" && req.method === "POST") {
      try {
        return sendJson(res, 202, await resumeUploadAudit(uploadMatch[1]));
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (!uploadMatch[2] && req.method === "GET") return sendJson(res, 200, audit);
  }

  if (pathname === "/api/transcode/latest" && req.method === "GET") {
    return sendJson(res, 200, { scan: await latestTranscodeScan() });
  }

  if (pathname === "/api/transcode" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 202, await startTranscodeScan(body));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/uploaded" && req.method === "POST") {
    const body = await readBody(req);
    try {
      const ids = Array.isArray(body.sourceTorrentIds) ? body.sourceTorrentIds : body.sourceTorrentId;
      const scan = Array.isArray(body.sourceTorrentIds)
        ? await markTranscodeUploads(ids)
        : await markTranscodeUploaded(body.sourceTorrentId, body.uploadedTorrentId);
      return sendJson(res, 200, scan || { opportunities: [], excluded: [] });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/detect-upload" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, await detectTranscodeUpload(body.sourceTorrentId));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/skip" && req.method === "POST") {
    const body = await readBody(req);
    try {
      const scan = Array.isArray(body.sourceTorrentIds)
        ? await skipTranscodeOpportunities(body.sourceTorrentIds, body.reason)
        : await skipTranscodeOpportunity(body.sourceTorrentId, body.reason);
      return sendJson(res, 200, scan);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/unskip" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, await unskipTranscodeOpportunity(body.sourceTorrentId));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/clear-skips" && req.method === "POST") {
    try {
      return sendJson(res, 200, await clearTranscodeSkips());
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/backup" && req.method === "POST") {
    try {
      return sendJson(res, 200, { backup: await backupTranscodeCache({ force: true }) });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/transcode/reset" && req.method === "POST") {
    try {
      return sendJson(res, 200, await resetTranscodeChecks());
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/fillable/latest" && req.method === "GET") {
    return sendJson(res, 200, { scan: await latestFillableScan() });
  }

  if (pathname === "/api/fillable" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 202, await startFillableScan(body));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const fillableMatch = pathname.match(/^\/api\/fillable\/([a-f0-9-]+)(\/cancel|\/resume)?$/);
  if (fillableMatch) {
    const scan = await getFillableScan(fillableMatch[1]);
    if (!scan) return sendJson(res, 404, { error: "That fillable search was not found." });
    if (fillableMatch[2] === "/cancel" && req.method === "POST") {
      cancelFillableScan(fillableMatch[1]);
      return sendJson(res, 200, await getFillableScan(fillableMatch[1]));
    }
    if (fillableMatch[2] === "/resume" && req.method === "POST") {
      try {
        return sendJson(res, 202, await resumeFillableScan(fillableMatch[1]));
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (!fillableMatch[2] && req.method === "GET") return sendJson(res, 200, scan);
  }

  if (pathname === "/api/snipe/latest" && req.method === "GET") {
    return sendJson(res, 200, { scan: await latestSnipeScan() });
  }

  if (pathname === "/api/snipe" && req.method === "POST") {
    const body = await readBody(req);
    try {
      return sendJson(res, 202, await startSnipeScan(body));
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (pathname === "/api/snipe/reset" && req.method === "POST") {
    try {
      return sendJson(res, 200, await resetSnipePosition());
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  const snipeMatch = pathname.match(/^\/api\/snipe\/([a-f0-9-]+)(\/cancel|\/resume)?$/);
  if (snipeMatch) {
    const scan = await getSnipeScan(snipeMatch[1]);
    if (!scan) return sendJson(res, 404, { error: "That request sniping search was not found." });
    if (snipeMatch[2] === "/cancel" && req.method === "POST") {
      cancelSnipeScan(snipeMatch[1]);
      return sendJson(res, 200, await getSnipeScan(snipeMatch[1]));
    }
    if (snipeMatch[2] === "/resume" && req.method === "POST") {
      try {
        return sendJson(res, 202, await resumeSnipeScan(snipeMatch[1]));
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (!snipeMatch[2] && req.method === "GET") return sendJson(res, 200, scan);
  }

  const transcodeMatch = pathname.match(/^\/api\/transcode\/([a-f0-9-]+)(\/cancel|\/resume)?$/);
  if (transcodeMatch) {
    const scan = await getTranscodeScan(transcodeMatch[1]);
    if (!scan) return sendJson(res, 404, { error: "That transcode search was not found." });
    if (transcodeMatch[2] === "/cancel" && req.method === "POST") {
      cancelTranscodeScan(transcodeMatch[1]);
      return sendJson(res, 200, await getTranscodeScan(transcodeMatch[1]));
    }
    if (transcodeMatch[2] === "/resume" && req.method === "POST") {
      try {
        return sendJson(res, 202, await resumeTranscodeScan(transcodeMatch[1]));
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (!transcodeMatch[2] && req.method === "GET") return sendJson(res, 200, scan);
  }

  const compareMatch = pathname.match(/^\/api\/compare\/([a-f0-9-]+)(\/cancel)?$/);
  if (compareMatch) {
    const comparison = compareMatch[2] ? getComparison(compareMatch[1]) : await savedComparison(compareMatch[1]);
    if (!comparison || !(await compareAvailable())) return sendJson(res, 404, { error: "That comparison was not found." });
    if (compareMatch[2] && req.method === "POST") {
      cancelComparison(compareMatch[1]);
      return sendJson(res, 200, getComparison(compareMatch[1]));
    }
    if (!compareMatch[2] && req.method === "GET") return sendJson(res, 200, comparison);
  }

  const recheckMatch = pathname.match(/^\/api\/rechecks\/([a-f0-9-]+)(\/cancel)?$/);
  if (recheckMatch) {
    if (recheckMatch[2] && req.method === "POST") {
      if (!cancelRecheck(recheckMatch[1])) return sendJson(res, 404, { error: "That check was not found." });
      return sendJson(res, 200, getRecheck(recheckMatch[1]));
    }
    if (!recheckMatch[2] && req.method === "GET") {
      const status = getRecheck(recheckMatch[1]);
      if (!status) return sendJson(res, 404, { error: "That check was not found." });
      return sendJson(res, 200, status);
    }
  }

  const historyMatch = pathname.match(/^\/api\/history\/([a-f0-9-]+)$/);
  if (historyMatch && req.method === "DELETE") {
    if (await compareAvailable()) {
      const comparison = await readComparisonHistory(historyMatch[1]);
      if (comparison) {
        if (comparison.status === "running" || comparison.status === "queued") {
          return sendJson(res, 409, { error: "Stop this comparison before deleting it from history." });
        }
        const deleted = await deleteComparisonHistory(historyMatch[1]);
        if (deleted) log(`[history] Deleted comparison ${shortId(historyMatch[1])}.`);
        return sendJson(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: "That run was not found in history." });
      }
    }
    if (isJobActive(historyMatch[1])) {
      return sendJson(res, 409, { error: "Stop this search before deleting it from history." });
    }
    const deleted = await deleteRun(historyMatch[1]);
    if (deleted) log(`[history] Deleted discovery run ${shortId(historyMatch[1])}.`);
    return sendJson(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: "That run was not found in history." });
  }

  const linksMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/links\/(\d+)$/);
  if (linksMatch && req.method === "POST") {
    const runId = linksMatch[1];
    const albumId = linksMatch[2];
    let album = findAlbumInJob(runId, albumId);
    if (!album) {
      const saved = await readRun(runId);
      for (const list of ["results", "differences", "excluded", "unverified"]) {
        album ||= (saved?.[list] || []).find((item) => String(item.id) === albumId) || null;
      }
    }
    if (!album) return sendJson(res, 404, { error: "That release was not found in this run." });
    try {
      const { directLinks, incomplete, tidalQuality, lookedUpServices, upc, discogsLookupVersion } = await findDirectLinks(album, {
        force: url.searchParams.get("retry") === "1",
      });
      await writeCachedLinks(album, { directLinks, incomplete, tidalQuality, lookedUpServices, upc, discogsLookupVersion });
      album.linkServices = lookedUpServices;
      if (upc && !album.upc) album.upc = upc;
      if (tidalQuality) album.tidalQuality = tidalQuality;
      if (!incomplete) {
        album.directLinks = directLinks;
        album.directLinksVersion = 7;
        delete album.partialLinks;
        delete album.partialLinksVersion;
        await updateRunAlbumLinks(runId, albumId, directLinks, false, tidalQuality, lookedUpServices, upc || album.upc);
      } else if (album.directLinks && album.directLinksVersion === 7) {
        album.directLinks = { ...album.directLinks, ...directLinks };
        await updateRunAlbumLinks(runId, albumId, album.directLinks, false, tidalQuality, lookedUpServices, upc || album.upc);
      } else {
        const previousPartial = album.partialLinksVersion === 7 ? album.partialLinks || {} : {};
        album.partialLinks = { ...previousPartial, ...directLinks };
        album.partialLinksVersion = 7;
        await updateRunAlbumLinks(runId, albumId, album.partialLinks, true, tidalQuality, lookedUpServices, upc || album.upc);
      }
      const responseIncomplete = incomplete && !(album.directLinks && album.directLinksVersion === 7);
      const responseLinks = responseIncomplete ? album.partialLinks : album.directLinks || directLinks;
      return sendJson(res, 200, { directLinks: responseLinks, incomplete: responseIncomplete, tidalQuality, linkServices: lookedUpServices, upc: upc || album.upc || null });
    } catch (error) {
      return sendJson(res, 502, { error: `Could not look up direct links: ${error.message}` });
    }
  }

  const jobMarkMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/not-duplicate$/);
  if (jobMarkMatch && req.method === "POST") {
    const body = await readBody(req);
    const marked = await markDiscoveryNotDuplicate(jobMarkMatch[1], body.key, body.tracker, body.notDuplicate !== false);
    if (!marked) return sendJson(res, 404, { error: "That possible duplicate was not found." });
    const job = await applyMarks(await applyCacheToJob(await getJobOrHistory(jobMarkMatch[1])));
    return sendJson(res, 200, job);
  }

  const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)(\/cancel|\/export)?$/);
  if (jobMatch) {
    const found = await getJobOrHistory(jobMatch[1]);
    if (!found) return sendJson(res, 404, { error: "That discovery run was not found." });
    const job = await applyMarks(await applyCacheToJob(found));
    if ((req.method === "GET" || req.method === "POST") && !jobMatch[2] && job.status !== "running" && job.status !== "queued") {
      scheduleStaleDiscogsLinks(job).catch((error) => logError(`Could not refresh Discogs links: ${error.message}`));
    }

    if (req.method === "POST" && jobMatch[2] === "/cancel") {
      cancelJob(jobMatch[1]);
      return sendJson(res, 200, getJob(jobMatch[1]) || job);
    }

    if ((req.method === "GET" || req.method === "POST") && jobMatch[2] === "/export") {
      const body = req.method === "POST" ? await readBody(req) : {};
      const requestedList = req.method === "POST" ? body.list : url.searchParams.get("list");
      const list = requestedList || "new";
      const listName = ["new", "differences", "excluded", "missing-flac", "unverified", "possible-duplicates"].includes(list) ? list : "new";
      let rows = rowsForList(job, listName);
      let selectedSuffix = "";
      if (req.method === "POST") {
        const selected = selectedKeySet(body.keys);
        if (!selected) return sendJson(res, 400, { error: "Select at least one release to export." });
        rows = rows.filter((album) => selected.has(discoverExportKey(album)));
        if (listName === "possible-duplicates") {
          rows = rows.filter((album) => !(album.checks || []).some(openReview));
        }
        if (!rows.length) return sendJson(res, 400, { error: "The selected releases are not in this list." });
        selectedSuffix = "-selected";
      }
      const artist = String(job.artistName || job.options?.artist || "any-artist")
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "releases";
      const filename = `${artist}-${listName}${selectedSuffix}`;
      const { hiddenLinkServices } = await readConfig();
      return sendCsv(res, filename, toCsv(rows, listName, hiddenLinkServices));
    }

    if (req.method === "GET" && !jobMatch[2]) return sendJson(res, 200, job);
  }

  return sendJson(res, 404, { error: "Not found." });
}

function loginRedirect(req, res, url) {
  const next = encodeURIComponent(url.pathname + url.search);
  res.writeHead(302, { Location: `/login?next=${next}`, "Cache-Control": "no-store" });
  res.end();
}

async function handleLogin(req, res, url) {
  const address = clientAddress(req);
  if (url.pathname === "/api/session" && req.method === "GET") {
    return sendJson(res, 200, { passwordEnabled: passwordEnabled(), loggedIn: await sessionValid(req) });
  }
  if (url.pathname === "/api/login" && req.method === "POST") {
    if (!passwordEnabled()) return sendJson(res, 200, { loggedIn: true });
    if (loginBlocked(address)) {
      logError(`[login] Blocked a login attempt from ${address} after repeated failures.`);
      return sendJson(res, 429, { error: "Too many failed attempts. Try again in a few minutes." });
    }
    const body = await readBody(req);
    if (!passwordMatches(body.password)) {
      recordLoginFailure(address);
      logError(`[login] Failed login attempt from ${address}.`);
      return sendJson(res, 401, { error: "That password is not correct." });
    }
    clearLoginFailures(address);
    log(`[login] Signed in from ${address}.`);
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": await sessionCookie(req),
    });
    return res.end(JSON.stringify({ loggedIn: true }));
  }
  if (url.pathname === "/api/logout" && req.method === "POST") {
    if (passwordEnabled() && (await sessionValid(req))) {
      await revokeSessions();
      log("[login] Signed out.");
    }
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": clearedCookie(req),
    });
    return res.end(JSON.stringify({ loggedIn: false }));
  }
  return null;
}

function normalizeHost(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function localAddresses() {
  const addresses = new Set();
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      const address = normalizeHost(entry.address.split("%")[0]);
      if (address) addresses.add(address);
      if (address.startsWith("::ffff:") && net.isIPv4(address.slice(7))) addresses.add(address.slice(7));
    }
  }
  return addresses;
}

const ALLOWED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  normalizeHost(os.hostname()),
  ...localAddresses(),
  ...String(process.env.GAPLIST_ALLOWED_HOSTS || "")
    .split(",")
    .map(normalizeHost)
    .filter(Boolean),
]);

function hostAllowed(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw || /[\s/@\\]/.test(raw)) return false;
  const host = normalizeHost(raw);
  if (!host) return false;
  if (ALLOWED_HOSTS.has(host)) return true;
  return net.isIP(host) !== 0;
}

function originAllowed(req) {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === String(req.headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  );
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  try {
    if (!hostAllowed(req.headers.host)) {
      return sendJson(res, 403, { error: "This host name is not allowed." });
    }
    if (!originAllowed(req)) {
      return sendJson(res, 403, { error: "Requests from another site are not allowed." });
    }
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("ok");
    }
    await handleLogin(req, res, url);
    if (res.headersSent) return;

    const loginAssets = ["/login", "/login.js", "/styles.css"];
    if (passwordEnabled() && !(await sessionValid(req))) {
      if (url.pathname === "/login" && (req.method === "GET" || req.method === "HEAD")) {
        return serveStatic(req, res, "/login.html");
      }
      if (loginAssets.includes(url.pathname) && (req.method === "GET" || req.method === "HEAD")) {
        return serveStatic(req, res, url.pathname);
      }
      if (url.pathname.startsWith("/api/")) return sendJson(res, 401, { error: "Log in to continue." });
      if (req.method === "GET" || req.method === "HEAD") return loginRedirect(req, res, url);
      return sendJson(res, 401, { error: "Log in to continue." });
    }
    if (url.pathname === "/login") {
      res.writeHead(302, { Location: "/" });
      return res.end();
    }
    if ((req.method === "GET" || req.method === "HEAD") && (await setupRedirect(req, url))) {
      res.writeHead(302, { Location: "/setup", "Cache-Control": "no-store" });
      return res.end();
    }
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res, url.pathname);
      return;
    }
    res.writeHead(405).end("Method not allowed");
  } catch (error) {
    if ((error.statusCode || 500) >= 500) logError(`[server] ${req.method} ${url.pathname} failed: ${error.message || "Server error."}`);
    if (!res.headersSent) sendJson(res, error.statusCode || 500, { error: error.message || "Server error." });
    else res.end();
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    log(`Gaplist is stopping (${signal}).`);
    flushTranscodeSaves().catch((error) => logError(`Could not save the transcode cache: ${error.message}`)).finally(() => {
      server.close(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

process.on("unhandledRejection", (reason) => {
  logError(`[server] Unhandled error: ${reason?.message || reason}`);
});

formatStoredConfig()
  .catch((error) => logError(`Could not add comments to config.json: ${error.message}`))
  .then(() => initializeSetupState())
  .catch((error) => logError(`Could not check first-time setup: ${error.message}`))
  .then(() => markInterruptedRuns())
  .then(() => seedFoundReleases())
  .then(async () => {
    const summaries = await listRuns();
    const runs = [];
    for (const summary of summaries) {
      const run = await readRun(summary.id);
      if (run) runs.push(run);
    }
    await seedCacheFromHistory(runs);
  })
  .catch((error) => logError(`Could not load saved store links: ${error.message}`))
  .catch((error) => logError(`Could not update interrupted runs: ${error.message}`))
  .finally(() => {
    server.listen(PORT, HOST, () => {
      log(`Gaplist is running at http://${HOST}:${PORT}`);
      log(`Config file: ${process.env.GAPLIST_CONFIG || "config/config.json"}. Data folder: ${process.env.GAPLIST_DATA || "data"}.`);
      log(passwordEnabled() ? "Login is required." : "Login is off. Set GAPLIST_PASSWORD to require a password.");
      readConfig()
        .then((config) => {
          const saved = Object.entries(TRACKERS).filter(([id]) => config.keys[id]).map(([, tracker]) => tracker.name);
          log(`Tracker access saved for: ${saved.length ? saved.join(", ") : "none"}.`);
          if (!config.setupCompleted) log("[setup] First-time setup has not been completed. Opening Gaplist shows the setup steps.");
        })
        .catch((error) => logError(`Could not read the config file: ${error.message}`));
      backfillHistoryLinks().catch((error) => logError(`Could not save store links for earlier runs: ${error.message}`));
    });
  });
