import { albumKey, normalizeArtist } from "./match.js";
import { classifyReleaseType, releaseTypeAllowed } from "./release-types.js";
import { deezerThrottle } from "./throttle.js";

const API = "https://api.deezer.com";

const WORDS = [
  "love", "night", "dream", "blue", "fire", "rain", "sun", "moon", "gold", "heart",
  "home", "river", "ocean", "star", "light", "shadow", "ghost", "summer", "winter", "spring",
  "autumn", "city", "road", "sky", "black", "white", "red", "green", "wild", "lost",
  "time", "life", "world", "soul", "song", "dance", "sweet", "lonely", "forever", "tomorrow",
  "yesterday", "memory", "silence", "noise", "electric", "magic", "angel", "devil", "king", "queen",
  "child", "mother", "brother", "sister", "friend", "stranger", "mountain", "desert", "forest", "garden",
  "flower", "bird", "wolf", "lion", "horse", "train", "car", "street", "house", "door",
  "window", "mirror", "smoke", "water", "stone", "silver", "diamond", "crystal", "velvet", "neon",
  "midnight", "morning", "evening", "sunset", "sunrise", "storm", "thunder", "wind", "snow", "ice",
  "heaven", "paradise", "journey", "freedom", "revolution", "peace", "war", "hero", "legend", "secret",
  "mystery", "promise", "goodbye", "hello", "again", "always", "never", "maybe", "somewhere", "anywhere",
  "jazz", "blues", "folk", "soul", "funk", "disco", "punk", "metal", "classical", "piano",
  "guitar", "violin", "orchestra", "choir", "gospel", "reggae", "latin", "tango", "samba", "opera",
  "ambient", "techno", "house", "trance", "acoustic", "sessions", "live", "anthology", "collection", "stories",
  "letters", "portrait", "horizon", "island", "valley", "bridge", "tower", "castle", "village", "country",
  "northern", "southern", "eastern", "western", "american", "african", "french", "spanish", "italian", "german",
  "japanese", "brazilian", "irish", "scottish", "nordic", "tropical", "cosmic", "lunar", "solar", "atomic",
  "velvet", "paper", "glass", "iron", "copper", "honey", "sugar", "coffee", "wine", "whiskey",
  "rose", "violet", "lily", "daisy", "willow", "cedar", "maple", "oak", "pine", "river",
  "alpha", "omega", "echo", "orbit", "gravity", "signal", "radio", "cinema", "theatre", "carnival",
  "circus", "parade", "festival", "holiday", "birthday", "wedding", "sunday", "monday", "friday", "saturday",
];

const GENRES = [
  132, 116, 122, 152, 113, 165, 85, 186, 106, 466, 144, 129, 84, 67, 65, 98, 173, 464, 169, 2, 16, 153, 75, 71, 81, 197,
];

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(abortError());
      },
      { once: true },
    );
  });

export function abortError() {
  const error = new Error("Discovery stopped.");
  error.name = "AbortError";
  return error;
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function deezerGet(path, signal, attempt = 0) {
  if (signal?.aborted) throw abortError();
  const response = await deezerThrottle.schedule(() => {
    if (signal?.aborted) throw abortError();
    return fetch(`${API}${path}`, {
      signal,
      headers: { Accept: "application/json", "User-Agent": "Gaplist/1.0 (http://127.0.0.1:3847)" },
    });
  });
  if (!response.ok) {
    if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
      await sleep(1000 * (attempt + 1), signal);
      return deezerGet(path, signal, attempt + 1);
    }
    throw new Error(`Deezer returned HTTP ${response.status}.`);
  }
  const json = await response.json();
  if (json?.error) {
    const code = json.error.code;
    if (attempt < 4 && (code === 4 || code === 700)) {
      await sleep(1500 * (attempt + 1), signal);
      return deezerGet(path, signal, attempt + 1);
    }
    throw new Error(json.error.message || "Deezer returned an error.");
  }
  return json;
}

function streamingLinks(album) {
  const query = encodeURIComponent(`${album.artist} ${album.title}`);
  return {
    deezer: album.link || `https://www.deezer.com/search/${query}`,
    apple: `https://music.apple.com/us/search?term=${query}`,
    tidal: `https://tidal.com/search?q=${query}`,
    qobuz: `https://www.qobuz.com/us-en/search?q=${query}`,
    amazon: `https://music.amazon.com/search/${query}`,
    spotify: `https://open.spotify.com/search/${query}`,
  };
}

const albumDetails = new Map();
const albumBarcodes = new Map();

function rememberBarcode(album, details) {
  const upc = String(details?.upc || "").trim();
  albumBarcodes.set(album.id, upc);
  if (upc && !album.upc) album.upc = upc;
}
const albumCredits = new Map();

function applyCredits(album, details) {
  if (!details) return album;
  const primary = String(details.artist?.name || "").trim();
  const contributors = [
    ...new Set(
      (Array.isArray(details.contributors) ? details.contributors : [])
        .filter((contributor) => !contributor.role || /main/i.test(contributor.role))
        .map((contributor) => String(contributor.name || "").trim())
        .filter(Boolean),
    ),
  ];
  if (primary && normalizeArtist(primary) !== normalizeArtist(album.artist)) album.artist = primary;
  if (contributors.length > 1) {
    album.contributors = contributors;
    if (primary && !contributors.some((name) => normalizeArtist(name) === normalizeArtist(primary))) contributors.unshift(primary);
    album.artist = contributors.join(", ");
  }
  album.key = albumKey(album.artist, album.title);
  return album;
}

async function loadCredits(album, signal) {
  if (albumCredits.has(album.id)) {
    if (!album.upc && albumBarcodes.get(album.id)) album.upc = albumBarcodes.get(album.id);
    return applyCredits(album, albumCredits.get(album.id));
  }
  try {
    const details = await deezerGet(`/album/${encodeURIComponent(album.id)}`, signal);
    const date = details?.release_date && /^\d{4}-\d{2}-\d{2}$/.test(details.release_date) ? details.release_date : null;
    albumDetails.set(album.id, date);
    rememberBarcode(album, details);
    albumCredits.set(album.id, {
      artist: details?.artist || null,
      contributors: details?.contributors || [],
    });
    if (!album.releaseDate && date) {
      album.releaseDate = date;
      album.year = date.slice(0, 4);
    }
    applyCredits(album, albumCredits.get(album.id));
  } catch (error) {
    if (error.name === "AbortError" || signal?.aborted) throw abortError();
  }
  return album;
}

async function fillCredits(albums, signal) {
  let next = 0;
  const workers = Array.from({ length: Math.min(4, albums.length) }, async () => {
    while (next < albums.length) {
      if (signal?.aborted) throw abortError();
      const album = albums[next++];
      await loadCredits(album, signal);
    }
  });
  await Promise.all(workers);
}

export function yearInRange(album, yearFrom, yearTo) {
  if (!yearFrom && !yearTo) return true;
  const year = Number(album.year);
  if (!Number.isInteger(year) || year < 1000) return false;
  if (yearFrom && year < yearFrom) return false;
  if (yearTo && year > yearTo) return false;
  return true;
}

async function loadReleaseDate(album, signal) {
  if (album.releaseDate) return album;
  if (albumDetails.has(album.id)) {
    if (!album.upc && albumBarcodes.get(album.id)) album.upc = albumBarcodes.get(album.id);
    const cached = albumDetails.get(album.id);
    album.releaseDate = cached;
    album.year = cached ? cached.slice(0, 4) : null;
    return album;
  }
  try {
    const details = await deezerGet(`/album/${encodeURIComponent(album.id)}`, signal);
    const date = details?.release_date && /^\d{4}-\d{2}-\d{2}$/.test(details.release_date) ? details.release_date : null;
    albumDetails.set(album.id, date);
    rememberBarcode(album, details);
    if (!album.releaseDate) {
      album.releaseDate = date;
      album.year = date ? date.slice(0, 4) : null;
    }
  } catch (error) {
    if (error.name === "AbortError" || signal?.aborted) throw abortError();
  }
  return album;
}

async function fillReleaseDates(albums, signal, onProgress) {
  let next = 0;
  let done = 0;
  const missing = albums.filter((album) => !album.releaseDate);
  const workers = Array.from({ length: Math.min(4, missing.length) }, async () => {
    while (next < missing.length) {
      if (signal?.aborted) throw abortError();
      const album = missing[next++];
      await loadReleaseDate(album, signal);
      done += 1;
      if (done % 10 === 0 || done === missing.length) {
        onProgress?.(`Looking up release years on Deezer… ${done} of ${missing.length}`);
      }
    }
  });
  await Promise.all(workers);
}

function toCandidate(item, fallbackArtist, allowedTypes) {
  const title = String(item.title || "").trim();
  const artist = String(item.artist?.name || fallbackArtist || "").trim();
  const recordType = item.record_type || "album";
  if (!title || !artist || !item.id) return null;
  const releaseType = classifyReleaseType({ title, artist, recordType });
  if (!releaseTypeAllowed({ releaseType }, allowedTypes)) return null;
  const album = {
    id: String(item.id),
    title,
    artist,
    artistId: item.artist?.id ? String(item.artist.id) : null,
    recordType,
    releaseType,
    releaseDate: item.release_date || null,
    year: item.release_date ? String(item.release_date).slice(0, 4) : null,
    cover: item.cover_medium || item.cover || null,
    link: item.link || `https://www.deezer.com/album/${item.id}`,
    tracks: item.nb_tracks ?? null,
    explicit: Boolean(item.explicit_lyrics),
    streamingSource: "Deezer",
  };
  album.links = streamingLinks(album);
  album.key = albumKey(album.artist, album.title);
  return album;
}

function buildQueries() {
  const queries = [];
  for (const word of shuffle(WORDS)) queries.push({ kind: "search", q: word });
  for (const genre of shuffle(GENRES)) {
    queries.push({ kind: "genreArtists", genre });
    queries.push({ kind: "chart", genre });
  }
  queries.push({ kind: "chart", genre: 0 });
  for (let year = 1900; year <= new Date().getFullYear() + 1; year++) {
    queries.push({ kind: "search", q: String(year) });
  }
  const letters = "abcdefghijklmnopqrstuvwxyz".split("");
  for (const a of letters) {
    for (const b of letters) queries.push({ kind: "search", q: `${a}${b}` });
  }
  const triples = new Set();
  while (triples.size < 300) {
    triples.add([0, 1, 2].map(() => letters[Math.floor(Math.random() * letters.length)]).join(""));
  }
  for (const triple of triples) queries.push({ kind: "search", q: triple });
  for (const word of shuffle(WORDS)) queries.push({ kind: "artistSearch", q: word });
  return shuffle(queries);
}

async function albumsForArtist(artist, allowedTypes, signal) {
  const albums = [];
  let path = `/artist/${artist.id}/albums?limit=100`;
  let pages = 0;
  while (path && pages < 5) {
    const json = await deezerGet(path, signal);
    for (const item of json.data || []) {
      const candidate = toCandidate(item, artist.name, allowedTypes);
      if (candidate) {
        candidate.artistId = String(artist.id);
        albums.push(candidate);
      }
    }
    pages += 1;
    if (json.next) {
      const next = new URL(json.next);
      path = next.pathname.replace(/^\/(?=artist)/, "/") + next.search;
      if (!path.startsWith("/")) path = "/" + path;
      path = path.replace(/^\/?/, "/");
      path = new URL(json.next).pathname + new URL(json.next).search;
    } else {
      path = null;
    }
  }
  return albums;
}

export async function findArtist(name, signal) {
  const json = await deezerGet(`/search/artist?q=${encodeURIComponent(name)}&limit=10`, signal);
  const results = json.data || [];
  if (!results.length) return null;
  const wanted = normalizeArtist(name);
  return results.find((artist) => normalizeArtist(artist.name) === wanted) || null;
}

export async function discoverAlbums({ count, artist, recordTypes, yearFrom, yearTo, skipKeys, excludeWords, qualityAccept, signal, onProgress, skipMarked = false, skipPrevious = true }) {
  const skippedReason = skipMarked && skipPrevious
    ? "found as new in an earlier run or marked as uploaded or skipped"
    : skipMarked
      ? "marked as uploaded or skipped"
      : "found as new in an earlier run";
  const allowedTypes = new Set(recordTypes?.length ? recordTypes : ["album"]);
  const found = new Map();
  const ids = new Set();
  const seen = new Set();
  const filterByYear = Boolean(yearFrom || yearTo);
  let skippedPrevious = 0;
  const previous = skipKeys instanceof Set ? skipKeys : new Set();
  const artistCounts = new Map();
  const perArtist = artist?.trim() ? Infinity : 2;
  const blocked = (Array.isArray(excludeWords) ? excludeWords : []).map((word) => String(word).trim().toLowerCase()).filter(Boolean);
  let successfulRequests = 0;
  let failedRequests = 0;
  const hasBlockedWord = (album) => {
    if (!blocked.length) return false;
    const text = `${album.artist} ${album.title}`.toLowerCase();
    return blocked.some((word) => {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(text);
    });
  };

  const yearLabel = yearFrom && yearTo
    ? yearFrom === yearTo ? `from ${yearFrom}` : `from ${yearFrom} to ${yearTo}`
    : yearFrom ? `from ${yearFrom} onward` : `up to ${yearTo}`;

  const accept = async (candidates) => {
    const fresh = [];
    for (const album of candidates) {
      if (!album || seen.has(album.id) || ids.has(album.id)) continue;
      seen.add(album.id);
      // Skip release-year lookups for releases that other filters will leave out anyway.
      if (filterByYear) {
        if (found.has(album.key) || hasBlockedWord(album)) continue;
        if ((artistCounts.get(normalizeArtist(album.artist)) || 0) >= perArtist) continue;
        if (previous.has(album.key) || previous.has(`id:${album.id}`)) {
          skippedPrevious += 1;
          continue;
        }
      }
      fresh.push(album);
    }
    // Load release years a few candidates at a time, so lookups stop once enough releases are collected.
    const chunkSize = filterByYear ? 4 : Math.max(1, fresh.length);
    for (let start = 0; start < fresh.length && found.size < count; start += chunkSize) {
      const chunk = fresh.slice(start, start + chunkSize);
      if (filterByYear) {
        await fillReleaseDates(chunk, signal, (message) => onProgress?.({ collected: found.size, target: count, message }));
      }
      for (const album of chunk) {
        if (found.size >= count) break;
        if (filterByYear && !yearInRange(album, yearFrom, yearTo)) continue;
        if (found.has(album.key)) continue;
        if (hasBlockedWord(album)) continue;
        const artistKey = normalizeArtist(album.artist);
        if ((artistCounts.get(artistKey) || 0) >= perArtist) continue;
        if (previous.has(album.key) || previous.has(`id:${album.id}`)) {
          skippedPrevious += 1;
          continue;
        }
        if (qualityAccept && !(await qualityAccept(album))) continue;
        ids.add(album.id);
        found.set(album.key, album);
        artistCounts.set(artistKey, (artistCounts.get(artistKey) || 0) + 1);
      }
    }
  };

  const report = (message) => onProgress?.({ collected: found.size, target: count, message });

  const yearNote = () => {
    const parts = [];
    if (filterByYear && found.size < count) {
      parts.push(`Found ${found.size} release${found.size === 1 ? "" : "s"} ${yearLabel}, fewer than the ${count} requested.`);
    }
    return parts.length ? parts.join(" ") : null;
  };

  if (artist?.trim()) {
    report(`Looking up ${artist.trim()} on Deezer…`);
    const match = await findArtist(artist.trim(), signal);
    if (!match) {
      return { albums: [], artistName: artist.trim(), note: `No Deezer artist matched “${artist.trim()}”.` };
    }
    const albums = shuffle(await albumsForArtist(match, allowedTypes, signal));
    await fillCredits(albums, signal);
    await accept(albums);
    if (!filterByYear) await fillReleaseDates([...found.values()], signal, report);
    report(`Found ${found.size} releases by ${match.name} on Deezer.`);
    const notes = [];
    if (found.size < count) {
      notes.push(
        filterByYear
          ? `${match.name} has ${found.size} matching release${found.size === 1 ? "" : "s"} ${yearLabel} on Deezer, fewer than the ${count} requested.`
          : `${match.name} has ${found.size} matching release${found.size === 1 ? "" : "s"} on Deezer, fewer than the ${count} requested.`,
      );
    }
    if (skippedPrevious) notes.push(`${skippedPrevious} release${skippedPrevious === 1 ? " was" : "s were"} skipped because ${skippedPrevious === 1 ? "it was" : "they were"} ${skippedReason}.`);
    return { albums: [...found.values()], artistName: match.name, note: notes.length ? notes.join(" ") : null, source: "Deezer", unavailable: false };
  }

  let queries = buildQueries();
  if (filterByYear) {
    queries = [...queries.filter((query) => query.kind === "artistSearch"), ...queries.filter((query) => query.kind !== "artistSearch")];
  }
  let queryIndex = 0;
  let requests = 0;
  const maxRequests = Math.max(1200, count * 6);

  while (found.size < count && queryIndex < queries.length && requests < maxRequests) {
    if (signal?.aborted) throw abortError();
    const query = queries[queryIndex++];
    requests += 1;

    try {
      if (query.kind === "search") {
        const offset = Math.floor(Math.random() * 3) * 100;
        const json = await deezerGet(
          `/search/album?q=${encodeURIComponent(query.q)}&limit=100&index=${offset}`,
          signal,
        );
        let items = json.data || [];
        if (!items.length && offset > 0) {
          requests += 1;
          const retry = await deezerGet(`/search/album?q=${encodeURIComponent(query.q)}&limit=100`, signal);
          items = retry.data || [];
        }
        const perQuery = Math.max(3, Math.min(6, Math.ceil(count / 8)));
        const candidates = shuffle(items).map((item) => toCandidate(item, null, allowedTypes)).filter(Boolean);
        if (filterByYear) {
          await accept(candidates);
        } else {
          const limited = [];
          const keys = new Set();
          for (const album of candidates) {
            if (limited.length >= perQuery) break;
            if (found.has(album.key) || keys.has(album.key) || seen.has(album.id)) continue;
            if (previous.has(album.key) || previous.has(`id:${album.id}`)) continue;
            keys.add(album.key);
            limited.push(album);
          }
          await accept(limited);
        }
      } else if (query.kind === "artistSearch") {
        const json = await deezerGet(`/search/artist?q=${encodeURIComponent(query.q)}&limit=25`, signal);
        requests += 1;
        const artists = shuffle(json.data || []).slice(0, filterByYear ? 8 : 4);
        for (const foundArtist of artists) {
          if (found.size >= count) break;
          if (signal?.aborted) throw abortError();
          requests += 1;
          const albums = shuffle(await albumsForArtist(foundArtist, allowedTypes, signal));
          const selected = albums
            .filter((album) => !filterByYear || yearInRange(album, yearFrom, yearTo))
            .filter((album) => !previous.has(album.key) && !previous.has(`id:${album.id}`))
            .slice(0, 2);
          await fillCredits(selected, signal);
          await accept(selected);
        }
      } else if (query.kind === "chart") {
        const json = await deezerGet(`/chart/${query.genre}/albums?limit=100`, signal);
        const candidates = shuffle(json.data || []).map((item) => toCandidate(item, null, allowedTypes)).filter(Boolean);
        const perQuery = Math.max(3, Math.min(6, Math.ceil(count / 8)));
        const limited = [];
        const keys = new Set();
        for (const album of candidates) {
          if (limited.length >= perQuery) break;
          if (found.has(album.key) || keys.has(album.key) || seen.has(album.id)) continue;
          if (previous.has(album.key) || previous.has(`id:${album.id}`)) continue;
          keys.add(album.key);
          limited.push(album);
        }
        await accept(limited);
      } else {
        const json = await deezerGet(`/genre/${query.genre}/artists?limit=100`, signal);
        const artists = shuffle(json.data || []).slice(0, filterByYear ? 12 : 6);
        for (const genreArtist of artists) {
          if (found.size >= count) break;
          if (signal?.aborted) throw abortError();
          requests += 1;
          const albums = shuffle(await albumsForArtist(genreArtist, allowedTypes, signal));
          const selected = albums
            .filter((album) => !previous.has(album.key) && !previous.has(`id:${album.id}`))
            .slice(0, filterByYear ? 20 : 2);
          await fillCredits(selected, signal);
          await accept(selected);
        }
      }
      successfulRequests += 1;
    } catch (error) {
      if (error.name === "AbortError" || signal?.aborted) throw abortError();
      failedRequests += 1;
      if (successfulRequests === 0 && failedRequests >= 3 && found.size === 0) {
        return {
          albums: [],
          artistName: null,
          note: "Deezer did not return album results.",
          source: "Deezer",
          unavailable: true,
        };
      }
    }

    report(`Collecting streamable releases from Deezer… ${found.size} of ${count}`);
  }

  const albums = shuffle([...found.values()]).slice(0, count);
  if (!filterByYear) {
    await fillReleaseDates(albums, signal, report);
  }
  let note =
    albums.length < count
      ? `Deezer returned ${albums.length} unique albums for the selected release types, fewer than the ${count} requested.`
      : null;
  if (filterByYear) note = yearNote();
  if (skippedPrevious) {
    const skipped = `${skippedPrevious} release${skippedPrevious === 1 ? " was" : "s were"} skipped because ${skippedPrevious === 1 ? "it was" : "they were"} ${skippedReason}.`;
    note = note ? `${note} ${skipped}` : skipped;
  }
  return { albums, artistName: null, note, source: "Deezer", unavailable: successfulRequests === 0 && failedRequests > 0 };
}
