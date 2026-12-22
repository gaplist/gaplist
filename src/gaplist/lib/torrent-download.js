import { crc32 } from "node:zlib";
import { GazelleClient, GazelleError, TRACKERS } from "./gazelle.js";
import { readConfig } from "./config.js";
import { savedComparison } from "./compare.js";

const DOWNLOAD_TRACKERS = new Set(["redacted", "orpheus"]);

function itemKey(item) {
  return `${item.groupId || ""}:${item.torrentId}`;
}

function reviewItem(item) {
  return Boolean(item?.review || item?.dupeUncertain);
}

export function comparisonActionAllowed(item) {
  if (!item || item.hidden || item.uploadBlocked || !item.torrentId) return false;
  if (item.destination === "add-format") return false;
  if (typeof item.reason === "string" && item.reason.includes("Add Format into group")) return false;
  if (item.matched || item.destination === "matched" || item.present) return false;
  if (reviewItem(item) && !item.notDuplicate) return false;
  return true;
}

export function comparisonActionItems(comparison, keys) {
  const wanted = new Set((keys || []).map((key) => String(key)));
  const pool = [
    ...(comparison?.results || []),
    ...(comparison?.possibleDuplicates || []),
    ...(comparison?.unverified || []).filter(reviewItem),
  ];
  const seen = new Set();
  const items = [];
  for (const item of pool) {
    const key = itemKey(item);
    if (!wanted.has(key) || seen.has(key) || !comparisonActionAllowed(item)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

export function parseTorrentFileList(fileList) {
  return String(fileList || "")
    .split("|||")
    .map((entry) => entry.replace(/\{\{\{\d+\}\}\}\s*$/, "").trim())
    .filter(Boolean);
}

const SKIP_FILE = /\.(?:jpe?g|png|gif|bmp|webp|pdf|log|cue|nfo|sfv|m3u8?|txt|accurip|md5|ffp)$/i;
const GENERIC_TRACK = /^(?:\d{1,3}|track[\s._-]*\d+)\.[a-z0-9]+$/i;
const AUDIO_FILE = /\.(?:flac|wav|ape|wv|mp3|m4a|aiff?)$/i;

export function distinctiveTrackNames(fileList, limit = 2) {
  const names = parseTorrentFileList(fileList)
    .map((name) => name.split(/[/\\]/).pop())
    .filter((name) => name && !SKIP_FILE.test(name) && !GENERIC_TRACK.test(name));
  const audio = names.filter((name) => AUDIO_FILE.test(name));
  const pool = audio.length ? audio : names;
  const complete = pool.filter((name) => !name.includes("..."));
  const ranked = complete.length ? complete : pool;
  return [...new Set(ranked)]
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .slice(0, limit);
}

export function safeFileName(value, fallback = "torrent") {
  const cleaned = String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 150)
    .trim();
  return cleaned || fallback;
}

function filenameFromDisposition(header) {
  if (!header) return "";
  const encoded = header.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ""));
    } catch {
      // Fall back to the plain filename.
    }
  }
  const plain = header.match(/filename\s*=\s*"([^"]+)"/i) || header.match(/filename\s*=\s*([^;]+)/i);
  return plain ? plain[1].trim() : "";
}

function looksLikeTorrent(buffer) {
  return buffer.length > 20 && buffer[0] === 0x64 && buffer.includes(Buffer.from("4:info"));
}

function uniqueName(name, used) {
  const base = name.replace(/\.torrent$/i, "");
  let candidate = `${base}.torrent`;
  let index = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base} (${index}).torrent`;
    index += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function createZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.data);
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, data);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, end]);
}

export async function readTorrentBytes(client, torrentId, signal) {
  const torrent = await fetchTorrent(client, torrentId, signal);
  return torrent.data;
}

async function fetchTorrent(client, torrentId, signal) {
  const tracker = client.tracker;
  if (!client.apiKey) {
    throw new GazelleError(`Add access for ${tracker.name} on the Settings page.`, { auth: true });
  }
  await client.loadEndpointCosts(signal);

  const url = new URL("/ajax.php", tracker.baseUrl);
  url.searchParams.set("action", "download");
  url.searchParams.set("id", String(torrentId));

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      const error = new Error("Download stopped.");
      error.name = "AbortError";
      throw error;
    }
    const received = await client.limiter.schedule(async () => {
      const response = await fetch(url, {
        signal,
        redirect: "manual",
        headers: {
          Accept: "application/x-bittorrent, application/octet-stream, */*",
          "User-Agent": "gaplist/1.0",
          Authorization: tracker.authorization(client.apiKey),
        },
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 10.5 * 2 ** attempt;
        client.limiter.updateCredit(0, Date.now() + waitSeconds * 1000, 0);
        client.limiter.blockFor(waitSeconds * 1000);
      }
      return { response, body };
    }, signal, "download");

    const { response, body } = received;
    if (response.status === 429) {
      if (attempt < 3) {
        attempt += 1;
        continue;
      }
      throw new GazelleError(`${tracker.name} rate limit was exceeded.`, { status: 429 });
    }
    if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
      throw new GazelleError(`${tracker.name} rejected the saved access. Check it on the Settings page.`, { auth: true, status: response.status });
    }
    if (response.status >= 500 && attempt < 2) {
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      continue;
    }
    if (!response.ok || !looksLikeTorrent(body)) {
      let detail = "";
      try {
        detail = String(JSON.parse(body.toString("utf8"))?.error || "");
      } catch {
        detail = "";
      }
      throw new GazelleError(
        detail
          ? `${tracker.name} could not provide the torrent file: ${detail}`
          : `${tracker.name} did not return a torrent file (HTTP ${response.status}).`,
        { status: response.status },
      );
    }
    return {
      data: body,
      filename: filenameFromDisposition(response.headers.get("content-disposition")),
    };
  }
}

export async function downloadComparisonTorrents(comparisonId, keys, signal) {
  const comparison = await savedComparison(comparisonId);
  if (!comparison) {
    const error = new Error("That comparison was not found.");
    error.statusCode = 404;
    throw error;
  }
  const source = comparison.source || comparison.options?.source;
  if (!DOWNLOAD_TRACKERS.has(source)) {
    const error = new Error("Torrent downloads are available for Redacted and Orpheus.");
    error.statusCode = 400;
    throw error;
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    const error = new Error("Select at least one release.");
    error.statusCode = 400;
    throw error;
  }

  const items = comparisonActionItems(comparison, keys);
  if (!items.length) {
    const error = new Error("Select at least one release that is missing, or a possible duplicate marked checked, not a duplicate.");
    error.statusCode = 400;
    throw error;
  }
  if (items.length !== new Set(keys.map((key) => String(key))).size) {
    const error = new Error("Matched releases and possible duplicates stay out of torrent downloads until a possible duplicate is marked checked, not a duplicate.");
    error.statusCode = 400;
    throw error;
  }

  if (signal?.aborted) {
    const error = new Error("Download stopped.");
    error.name = "AbortError";
    throw error;
  }

  const config = await readConfig();
  const client = new GazelleClient(source, config.keys[source]);
  const used = new Set();
  const files = [];
  const failed = [];

  for (const item of items) {
    if (signal?.aborted) {
      const error = new Error("Download stopped.");
      error.name = "AbortError";
      throw error;
    }
    try {
      const torrent = await fetchTorrent(client, item.torrentId, signal);
      const fallback = safeFileName(
        [item.artist, item.title].filter(Boolean).join(" - ") + ` [${item.torrentId}]`,
        `torrent-${item.torrentId}`,
      );
      const fromTracker = torrent.filename ? safeFileName(torrent.filename.replace(/\.torrent$/i, ""), "") : "";
      files.push({
        name: uniqueName(fromTracker || fallback, used),
        data: torrent.data,
      });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      if (error.auth || error.status === 429) throw error;
      failed.push(`${item.artist || "Unknown artist"} – ${item.title || "Unknown release"}`);
    }
  }

  if (failed.length) {
    const error = new Error(
      failed.length === 1
        ? `${TRACKERS[source].name} could not provide the torrent file for ${failed[0]}. Nothing was downloaded.`
        : `${TRACKERS[source].name} could not provide ${failed.length} of the torrent files. Nothing was downloaded.`,
    );
    error.statusCode = 502;
    throw error;
  }

  const trackerName = TRACKERS[source].name;
  if (files.length === 1) {
    return {
      body: files[0].data,
      filename: files[0].name,
      contentType: "application/x-bittorrent",
      count: 1,
      trackerName,
    };
  }
  return {
    body: createZip(files),
    filename: `${trackerName.toLowerCase()}-torrents.zip`,
    contentType: "application/zip",
    count: files.length,
    trackerName,
  };
}
