import { albumKey, normalizeArtist, artistSimilarity } from "./match.js";
import { classifyReleaseType, releaseTypeAllowed } from "./release-types.js";
import { searchTidalAlbums, qualityFromTidalAlbum } from "./links.js";
import { readConfig } from "./config.js";
import { discogsThrottle, retryAfterMs, DISCOGS_USER_AGENT } from "./throttle.js";
import { yearInRange, abortError } from "./deezer.js";

const WORDS = [
  "love", "night", "dream", "blue", "fire", "rain", "sun", "moon", "gold", "heart",
  "home", "river", "ocean", "star", "light", "summer", "winter", "city", "road", "sky",
  "time", "life", "world", "soul", "song", "dance", "jazz", "blues", "folk", "funk",
  "punk", "metal", "piano", "guitar", "live", "collection", "stories", "morning", "storm", "peace",
];

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function streamingLinks(album) {
  const query = encodeURIComponent(`${album.artist} ${album.title}`);
  return {
    deezer: `https://www.deezer.com/search/${query}`,
    apple: `https://music.apple.com/us/search?term=${query}`,
    tidal: album.tidalUrl || `https://tidal.com/search?q=${query}`,
    qobuz: `https://www.qobuz.com/us-en/search?q=${query}`,
    amazon: `https://music.amazon.com/search/${query}`,
    spotify: `https://open.spotify.com/search/${query}`,
  };
}

function blockedByWords(album, excludeWords) {
  const blocked = (Array.isArray(excludeWords) ? excludeWords : [])
    .map((word) => String(word).trim().toLowerCase())
    .filter(Boolean);
  if (!blocked.length) return false;
  const text = `${album.artist} ${album.title}`.toLowerCase();
  return blocked.some((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(text);
  });
}

function tidalType(item) {
  const type = String(item.attributes?.albumType || item.attributes?.type || "ALBUM").toUpperCase();
  if (type === "EP") return "ep";
  if (type === "SINGLE") return "single";
  return "album";
}

function tidalCandidate(entry) {
  const item = entry.item;
  const title = String(item.attributes?.title || "").trim();
  const artist = entry.artistNames.join(", ").trim();
  if (!title || !artist) return null;
  const releaseDate = item.attributes?.releaseDate || null;
  const album = {
    id: String(item.id),
    title,
    artist,
    recordType: tidalType(item),
    releaseDate,
    year: releaseDate ? String(releaseDate).slice(0, 4) : null,
    cover: entry.cover,
    link: null,
    upc: item.attributes?.barcodeId || "",
    tracks: item.attributes?.numberOfItems ?? null,
    explicit: Boolean(item.attributes?.explicit),
    streamingSource: "TIDAL",
    tidalUrl: `https://tidal.com/browse/album/${item.id}`,
    tidalQuality: qualityFromTidalAlbum(item),
    tidalQualityChecked: true,
  };
  album.links = streamingLinks(album);
  album.key = albumKey(album.artist, album.title);
  return album;
}

async function collect({ sourceName, count, artist, allowedTypes, yearFrom, yearTo, skipKeys, excludeWords, qualityAccept, signal, onProgress, queries, load, skipMarked = false, skipPrevious = true }) {
  const skippedReason = skipMarked && skipPrevious
    ? "found as new in an earlier run or marked as uploaded or skipped"
    : skipMarked
      ? "marked as uploaded or skipped"
      : "found as new in an earlier run";
  const found = new Map();
  const previous = skipKeys instanceof Set ? skipKeys : new Set();
  const artistCounts = new Map();
  const perArtist = artist?.trim() ? Infinity : 2;
  let skippedPrevious = 0;
  let failures = 0;
  let successes = 0;

  for (const query of queries) {
    if (found.size >= count) break;
    if (signal?.aborted) throw abortError();
    let candidates;
    try {
      candidates = await load(query);
      successes += 1;
    } catch (error) {
      if (error.name === "AbortError" || signal?.aborted) throw abortError();
      failures += 1;
      if (successes === 0 && failures >= 3) throw error;
      continue;
    }

    for (const album of shuffle(candidates)) {
      if (found.size >= count) break;
      if (!album) continue;
      album.releaseType = classifyReleaseType(album);
      if (!releaseTypeAllowed(album, allowedTypes)) continue;
      if (artist?.trim()) {
        const wanted = normalizeArtist(artist);
        const credited = normalizeArtist(album.artist);
        if (credited !== wanted && artistSimilarity(artist, album.artist) < 90 && !credited.split(",").map((part) => normalizeArtist(part)).includes(wanted)) {
          continue;
        }
      }
      if (!yearInRange(album, yearFrom, yearTo)) continue;
      if (found.has(album.key)) continue;
      if (blockedByWords(album, excludeWords)) continue;
      if (previous.has(album.key) || previous.has(`id:${album.id}`)) {
        skippedPrevious += 1;
        continue;
      }
      const artistKey = normalizeArtist(album.artist);
      if ((artistCounts.get(artistKey) || 0) >= perArtist) continue;
      if (qualityAccept && !(await qualityAccept(album))) continue;
      found.set(album.key, album);
      artistCounts.set(artistKey, (artistCounts.get(artistKey) || 0) + 1);
    }
    onProgress?.({ collected: found.size, target: count, message: `Collecting releases from ${sourceName}… ${found.size} of ${count}` });
  }

  if (!successes && failures) throw new Error(`${sourceName} did not return album results.`);

  const notes = [];
  if (found.size < count) notes.push(`${sourceName} returned ${found.size} matching release${found.size === 1 ? "" : "s"}, fewer than the ${count} requested.`);
  if (skippedPrevious) notes.push(`${skippedPrevious} release${skippedPrevious === 1 ? " was" : "s were"} skipped because ${skippedPrevious === 1 ? "it was" : "they were"} ${skippedReason}.`);
  return { albums: [...found.values()], artistName: artist?.trim() || null, note: notes.join(" ") || null, source: sourceName };
}

export async function discoverFromTidal(options) {
  const allowedTypes = new Set(options.recordTypes?.length ? options.recordTypes : ["album"]);
  const queries = options.artist?.trim()
    ? [options.artist.trim()]
    : shuffle(WORDS).slice(0, Math.max(12, Math.min(40, options.count * 2)));
  return collect({
    ...options,
    allowedTypes,
    queries,
    sourceName: "TIDAL",
    load: async (query) => (await searchTidalAlbums(query)).map(tidalCandidate).filter(Boolean),
  });
}

async function discogsSearch(query, token, artist) {
  const params = new URLSearchParams({
    type: "release",
    per_page: "50",
    ...(artist ? { artist: query } : { q: query }),
  });
  return discogsThrottle.schedule(async () => {
    const response = await fetch(`https://api.discogs.com/database/search?${params}`, {
      headers: {
        Authorization: `Discogs token=${token}`,
        "User-Agent": DISCOGS_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 429) {
      discogsThrottle.pauseFor(retryAfterMs(response, 60_000));
      throw new Error("Discogs rate limit reached.");
    }
    if (!response.ok) throw new Error(`Discogs returned HTTP ${response.status}.`);
    return response.json();
  });
}

function discogsCandidate(item) {
  const text = String(item.title || "");
  const index = text.indexOf(" - ");
  if (index <= 0 || !item.id) return null;
  const artist = text.slice(0, index).replace(/\s+\(\d+\)$/, "").trim();
  const title = text.slice(index + 3).trim();
  if (!artist || !title) return null;
  const formats = (item.format || []).map((format) => String(format).toLowerCase());
  let recordType = "album";
  if (formats.includes("compilation")) recordType = "compile";
  else if (formats.includes("single")) recordType = "single";
  else if (formats.includes("ep")) recordType = "ep";
  const year = item.year ? String(item.year) : null;
  const uri = item.uri ? (item.uri.startsWith("http") ? item.uri : `https://www.discogs.com${item.uri}`) : null;
  const album = {
    id: String(item.id),
    title,
    artist,
    recordType,
    releaseDate: year ? `${year}-01-01` : null,
    year,
    cover: item.cover_image || item.thumb || null,
    link: null,
    upc: Array.isArray(item.barcode) ? item.barcode[0] || "" : "",
    tracks: null,
    streamingSource: "Discogs",
    discogsUrl: uri,
  };
  album.links = streamingLinks(album);
  album.key = albumKey(album.artist, album.title);
  return album;
}

export async function discoverFromDiscogs(options) {
  const config = await readConfig();
  const token = config.keys.discogs;
  if (!token) throw new Error("No Discogs token is saved.");
  const allowedTypes = new Set(options.recordTypes?.length ? options.recordTypes : ["album"]);
  const byArtist = Boolean(options.artist?.trim());
  const queries = byArtist
    ? [options.artist.trim()]
    : shuffle(WORDS).slice(0, Math.max(8, Math.min(30, options.count)));
  return collect({
    ...options,
    allowedTypes,
    queries,
    sourceName: "Discogs",
    load: async (query) => {
      const json = await discogsSearch(query, token, byArtist);
      return (json.results || [])
        .filter((item) => (item.format || []).some((format) => /album|cd|vinyl|file|lp/i.test(format)))
        .map(discogsCandidate)
        .filter(Boolean);
    },
  });
}
