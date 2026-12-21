import { titleSimilarity, artistSimilarity, splitArtists, normalizeTitle } from "./match.js";
import { readConfig } from "./config.js";
import { logError } from "./log.js";
import { readCachedLinks, writeCachedLinks, enabledLinkServices, missingLinkServices, DISCOGS_LOOKUP_VERSION } from "./link-cache.js";
import { LINK_SERVICES } from "./config.js";
import {
  deezerThrottle,
  itunesThrottle,
  discogsThrottle,
  createThrottle,
  retryAfterMs,
  DISCOGS_USER_AGENT,
  CLIENT_USER_AGENT,
} from "./throttle.js";

const MB = "https://musicbrainz.org/ws/2";
const USER_AGENT = CLIENT_USER_AGENT;
const cache = new Map();

let musicBrainzQueue = Promise.resolve();
let lastMusicBrainzRequest = 0;
let musicBrainzPausedUntil = 0;
let musicBrainzBusyStreak = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function musicBrainz(path, { timeoutMs = 4000 } = {}) {
  const run = async () => {
    if (Date.now() < musicBrainzPausedUntil) {
      throw new Error("MusicBrainz is busy. Link lookup is paused briefly.");
    }
    const wait = lastMusicBrainzRequest + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastMusicBrainzRequest = Date.now();
    for (let attempt = 0; attempt < 1; attempt++) {
      const response = await fetch(`${MB}${path}`, {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 503) {
        musicBrainzBusyStreak += 1;
        if (musicBrainzBusyStreak >= 3) {
          musicBrainzPausedUntil = Date.now() + 60_000;
          throw new Error("MusicBrainz is busy. Link lookup is paused briefly.");
        }
        throw new Error("MusicBrainz is busy.");
      }
      if (!response.ok) throw new Error(`MusicBrainz returned HTTP ${response.status}.`);
      musicBrainzBusyStreak = 0;
      return response.json();
    }
    throw new Error("MusicBrainz is busy.");
  };
  const result = musicBrainzQueue.then(run, run);
  musicBrainzQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function luceneEscape(value) {
  return String(value).replace(/([+\-&|!(){}\[\]^"~*?:\\/])/g, "\\$1");
}

function artistsMatch(album, artist) {
  const wanted = splitArtists(album.artist);
  const credited = splitArtists(artist);
  for (const left of wanted) {
    for (const right of credited) {
      if (artistSimilarity(left, right) >= 88) return true;
    }
  }
  return false;
}

export function sameRelease(album, artist, title) {
  return titleSimilarity(album.title, title) >= 92 && artistsMatch(album, artist);
}

function creditName(credit) {
  return (credit || []).map((entry) => `${entry.name || entry.artist?.name || ""}${entry.joinphrase || ""}`).join("");
}

async function deezerDetails(album) {
  if (!/^\d+$/.test(String(album.id))) return null;
  const response = await deezerThrottle.schedule(() =>
    fetch(`https://api.deezer.com/album/${encodeURIComponent(album.id)}`, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(8000),
    }),
  );
  if (!response.ok) throw new Error(`Deezer returned HTTP ${response.status}.`);
  const json = await response.json();
  if (json?.error) throw new Error(json.error.message || "Deezer returned an error.");
  return json;
}

function barcodeVariants(upc) {
  const digits = String(upc || "").replace(/\D/g, "");
  if (digits.length < 8) return [];
  return [...new Set([digits, digits.replace(/^0+/, ""), digits.padStart(12, "0"), digits.padStart(13, "0"), digits.padStart(14, "0")])];
}

async function appleMusicByBarcode(upc, album) {
  const digits = String(upc || "").replace(/\D/g, "");
  for (const code of [...new Set([digits, digits.padStart(13, "0")])].filter((value) => value.length >= 8)) {
    const response = await itunesThrottle.schedule(() =>
      fetch(`https://itunes.apple.com/lookup?upc=${code}&entity=album`, { signal: AbortSignal.timeout(8000) }),
    );
    if (response.status === 429 || response.status === 403) {
      itunesThrottle.pauseFor(retryAfterMs(response, 60_000));
      throw new Error(`Apple Music lookup was rate limited (HTTP ${response.status}).`);
    }
    if (!response.ok) continue;
    const json = await response.json();
    const collections = (json.results || []).filter((item) => item.wrapperType === "collection" && item.collectionViewUrl);
    if (!collections.length) continue;
    const ranked = collections
      .map((item) => ({ item, score: album ? titleSimilarity(album.title, item.collectionName || "") : 100 }))
      .sort((a, b) => b.score - a.score);
    const match = ranked[0];
    if (match.score >= 92 && (!album || artistsMatch(album, match.item.artistName))) {
      return match.item.collectionViewUrl.replace(/\?uo=\d+$/, "");
    }
  }
  return null;
}

async function appleMusicLink(album, upc) {
  if (upc) {
    const byBarcode = await appleMusicByBarcode(upc, album);
    if (byBarcode) return byBarcode;
  }
  const term = encodeURIComponent(`${album.artist} ${album.title}`);
  const response = await itunesThrottle.schedule(() =>
    fetch(`https://itunes.apple.com/search?term=${term}&entity=album&limit=10`, { signal: AbortSignal.timeout(8000) }),
  );
  if (response.status === 429 || response.status === 403) {
    itunesThrottle.pauseFor(retryAfterMs(response, 60_000));
    throw new Error(`Apple Music search was rate limited (HTTP ${response.status}).`);
  }
  if (!response.ok) return null;
  const json = await response.json();
  const match = (json.results || []).find((item) => sameRelease(album, item.artistName, item.collectionName));
  return match?.collectionViewUrl ? match.collectionViewUrl.replace(/\?uo=\d+$/, "") : null;
}

function platformFor(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
  if (host === "tidal.com" || host.endsWith(".tidal.com")) return "tidal";
  if (host === "qobuz.com" || host.endsWith(".qobuz.com")) return "qobuz";
  if (host === "open.spotify.com") return "spotify";
  if (host === "music.apple.com" || host === "itunes.apple.com") return "apple";
  if (host === "music.amazon.com" || host.endsWith(".music.amazon.com")) return "amazon";
  if (/^amazon\./.test(host) || /\.amazon\./.test(host)) return "amazonStore";
  if (host === "deezer.com" || host.endsWith(".deezer.com")) return "deezer";
  return null;
}

async function groupByBarcode(upc, album, options = {}) {
  const variants = barcodeVariants(upc);
  if (!variants.length) return null;
  const query = variants.map((code) => `barcode:${code}`).join(" OR ");
  const search = await musicBrainz(`/release?query=${encodeURIComponent(query)}&fmt=json&limit=5`, options);
  const barcodes = new Set(variants.map((code) => code.replace(/^0+/, "")));
  const release = (search.releases || []).find((item) => {
    const credit = creditName(item["artist-credit"]);
    const barcode = String(item.barcode || "").replace(/\D/g, "").replace(/^0+/, "");
    return barcodes.has(barcode) && (artistsMatch(album, credit) || titleSimilarity(album.title, item.title) >= 80);
  });
  return release ? { groupId: release["release-group"]?.id || null, releaseId: release.id } : null;
}

function amazonAsin(url) {
  const match = String(url).match(/\/(?:dp|gp\/product|product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?#]|$)/i);
  return match ? match[1].toUpperCase() : null;
}

function collectLinks(releases, links) {
  for (const release of releases) {
    const digital = (release.media || []).some((media) => /digital/i.test(media.format || ""));
    for (const relation of release.relations || []) {
      const url = relation.url?.resource;
      if (!url) continue;
      const platform = platformFor(url);
      if (platform === "amazonStore" && digital && !links.amazon) {
        const asin = amazonAsin(url);
        if (asin) links.amazon = `https://music.amazon.com/albums/${asin}`;
      }
      if (!platform) continue;
      const normalized = url.replace(/^http:/, "https:");
      if (platform === "tidal") {
        const tidal = normalized.replace("/store/album/", "/album/");
        if (!links.tidal || (/\/store\//.test(links.tidal) && !/\/store\//.test(tidal))) links.tidal = tidal;
        continue;
      }
      if (platform === "qobuz" && links.qobuz && !/open\.qobuz\.com/.test(links.qobuz) && !/open\.qobuz\.com\/album\/\d+$/.test(normalized)) continue;
      if (!links[platform] || (platform === "qobuz" && /open\.qobuz\.com/.test(links[platform]))) {
        links[platform] = normalized;
      }
    }
  }
}

const WIKIDATA_IDS = {
  P2205: ["spotify", (id) => `https://open.spotify.com/album/${id}`],
  P4577: ["tidal", (id) => `https://tidal.com/browse/album/${id}`],
  P11770: ["qobuz", (id) => `https://open.qobuz.com/album/${id}`],
  P2281: ["apple", (id) => `https://music.apple.com/us/album/${id}`],
};

let wikidataQueue = Promise.resolve();
let lastWikidataRequest = 0;
let wikidataPausedUntil = 0;

function wikidata(query) {
  const run = async () => {
    if (Date.now() < wikidataPausedUntil) throw new Error("Wikidata rate limit reached. Lookup paused briefly.");
    const wait = lastWikidataRequest + 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    lastWikidataRequest = Date.now();
    const response = await fetch(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`, {
      headers: { Accept: "application/sparql-results+json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(3500),
    });
    if (response.status === 429) {
      wikidataPausedUntil = Date.now() + retryAfterMs(response, 60_000);
      throw new Error("Wikidata rate limit reached.");
    }
    if (!response.ok) throw new Error(`Wikidata returned HTTP ${response.status}.`);
    return response.json();
  };
  const result = wikidataQueue.then(run, run);
  wikidataQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function wikidataLinks(groupId, deezerId) {
  const links = {};
  const matches = [];
  if (groupId && /^[0-9a-f-]{36}$/i.test(groupId)) matches.push(`?item wdt:P436 "${groupId}".`);
  if (/^\d+$/.test(String(deezerId || ""))) matches.push(`?item wdt:P2723 "${deezerId}".`);
  if (!matches.length) return links;
  const optional = Object.keys(WIKIDATA_IDS)
    .map((property) => `OPTIONAL { ?item wdt:${property} ?${property} }`)
    .join(" ");
  const query = `SELECT ?item ${Object.keys(WIKIDATA_IDS)
    .map((property) => `?${property}`)
    .join(" ")} WHERE { { ${matches.join(" } UNION { ")} } ${optional} } LIMIT 20`;
  const json = await wikidata(query);
  for (const row of json?.results?.bindings || []) {
    for (const [property, [platform, toUrl]] of Object.entries(WIKIDATA_IDS)) {
      const value = row[property]?.value;
      if (value && !links[platform] && /^[0-9A-Za-z]+$/.test(value)) links[platform] = toUrl(value);
    }
  }
  return links;
}

function discogsRequest(path, token) {
  return discogsThrottle.schedule(async () => {
    const response = await fetch(`https://api.discogs.com${path}`, {
      headers: {
        Authorization: `Discogs token=${token}`,
        "User-Agent": DISCOGS_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
    const hasRemaining = response.headers.has("x-discogs-ratelimit-remaining");
    const remaining = Number(response.headers.get("x-discogs-ratelimit-remaining"));
    if (response.status === 429 || (hasRemaining && Number.isFinite(remaining) && remaining <= 5)) {
      discogsThrottle.pauseFor(retryAfterMs(response, 60_000));
    }
    if (response.status === 429) throw new Error("Discogs rate limit reached.");
    if (!response.ok) throw new Error(`Discogs returned HTTP ${response.status}.`);
    return response.json();
  });
}

function discogsArtist(title) {
  const text = String(title || "");
  const index = text.indexOf(" - ");
  return (index > 0 ? text.slice(0, index) : "")
    .replace(/\s+\(\d+\)(?=\s*(?:,|&|$))/g, "")
    .replace(/\*+$/, "")
    .trim();
}

function discogsTitle(title) {
  const text = String(title || "");
  const index = text.indexOf(" - ");
  return index > 0 ? text.slice(index + 3) : text;
}

function discogsSearchTitle(title) {
  let text = String(title || "").trim();
  const redundantLive = text.match(/^(.*\blive\b.*?)\s*[\(\[]\s*live\s*[\)\]]\s*$/i);
  if (redundantLive) text = redundantLive[1].trim();
  const simplified = normalizeTitle(text);
  return simplified || text;
}

function discogsTitlesMatch(albumTitle, candidateTitle) {
  if (titleSimilarity(albumTitle, candidateTitle) >= 92) return true;
  const withoutRedundantLive = String(albumTitle || "").replace(/^(.*\blive\b.*?)\s*[\(\[]\s*live\s*[\)\]]\s*$/i, "$1");
  if (withoutRedundantLive !== String(albumTitle || "") && titleSimilarity(withoutRedundantLive, candidateTitle) >= 92) return true;
  const compact = (value) => normalizeTitle(value).replace(/\s+/g, "");
  const left = compact(albumTitle);
  const right = compact(candidateTitle);
  return Boolean(left) && left === right;
}

function discogsUrl(item) {
  return item.uri.startsWith("http") ? item.uri : `https://www.discogs.com${item.uri}`;
}

async function discogsLink(album, upc, token) {
  if (!token) return null;
  const digits = String(upc || "").replace(/\D/g, "").replace(/^0+/, "");
  const accept = (item) => {
    const barcodes = (item.barcode || []).map((code) => String(code).replace(/\D/g, "").replace(/^0+/, ""));
    const barcodeMatch = digits && barcodes.includes(digits);
    const titleMatch = discogsTitlesMatch(album.title, discogsTitle(item.title));
    const artistMatch = artistsMatch(album, discogsArtist(item.title));
    return (barcodeMatch && (titleMatch || artistMatch)) || (titleMatch && artistMatch);
  };
  const findMatch = (json) => (json.results || []).find((item) => item.uri && accept(item));

  if (digits) {
    const barcode = String(upc).replace(/\D/g, "").padStart(13, "0");
    const json = await discogsRequest(`/database/search?${new URLSearchParams({ barcode, type: "release", per_page: "10" })}`, token);
    const match = findMatch(json);
    if (match) return discogsUrl(match);
  }

  const artist = splitArtists(album.artist)[0] || album.artist;
  const json = await discogsRequest(
    `/database/search?${new URLSearchParams({ artist, release_title: album.title, type: "release", per_page: "10" })}`,
    token,
  );
  const match = findMatch(json);
  if (match) return discogsUrl(match);

  const simplified = discogsSearchTitle(album.title);
  if (simplified && basicDiscogsTitle(simplified) !== basicDiscogsTitle(album.title)) {
    const retry = await discogsRequest(
      `/database/search?${new URLSearchParams({ artist, release_title: simplified, type: "release", per_page: "10" })}`,
      token,
    );
    const retryMatch = findMatch(retry);
    if (retryMatch) return discogsUrl(retryMatch);
  }

  // Discogs search misses titles written without spaces, such as "BEASTMODE 2" for "Beast Mode 2".
  const prefix = basicDiscogsTitle(simplified).split(" ")[0] || "";
  if (prefix.length >= 4) {
    const wildcard = await discogsRequest(
      `/database/search?${new URLSearchParams({ artist, release_title: `${prefix.slice(0, 5)}*`, type: "release", per_page: "50" })}`,
      token,
    );
    const wildcardMatch = findMatch(wildcard);
    if (wildcardMatch) return discogsUrl(wildcardMatch);
  }
  return null;
}

function basicDiscogsTitle(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

let tidalToken = null;
let tidalTokenExpires = 0;
let tidalTokenKey = "";
let tidalTokenRequest = null;
export const tidalThrottle = createThrottle({ minGapMs: 500, maxRequests: 100, windowMs: 60_000 });

export async function tidalAccessToken(clientId, clientSecret) {
  const key = `${clientId}:${clientSecret}`;
  if (tidalToken && tidalTokenKey === key && Date.now() < tidalTokenExpires) return tidalToken;
  if (tidalTokenRequest && tidalTokenKey === key) return tidalTokenRequest;
  tidalTokenKey = key;
  tidalTokenRequest = tidalThrottle
    .schedule(async () => {
      const response = await fetch("https://auth.tidal.com/v1/oauth2/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 429) {
        tidalThrottle.pauseFor(retryAfterMs(response, 60_000));
        throw new Error("TIDAL rate limit reached.");
      }
      if (!response.ok) throw new Error(`TIDAL rejected the client credentials (HTTP ${response.status}).`);
      const json = await response.json();
      tidalToken = json.access_token;
      tidalTokenExpires = Date.now() + Math.max(60, Number(json.expires_in || 3600) - 60) * 1000;
      return tidalToken;
    })
    .finally(() => {
      tidalTokenRequest = null;
    });
  return tidalTokenRequest;
}

function tidalRequest(path, token) {
  return tidalThrottle.schedule(async () => {
    const response = await fetch(`https://openapi.tidal.com/v2${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.api+json",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 429) {
      tidalThrottle.pauseFor(retryAfterMs(response, 60_000));
      throw new Error("TIDAL rate limit reached.");
    }
    if (response.status === 401) {
      tidalToken = null;
      tidalTokenExpires = 0;
    }
    if (!response.ok) throw new Error(`TIDAL returned HTTP ${response.status}.`);
    return response.json();
  });
}

function tidalQuality(item) {
  const tags = Array.isArray(item?.attributes?.mediaTags) ? item.attributes.mediaTags : [];
  if (tags.includes("HIRES_LOSSLESS") || tags.includes("HI_RES_LOSSLESS")) return "24-bit";
  if (tags.includes("LOSSLESS")) return "16-bit";
  return null;
}

function tidalAlbumId(url) {
  const match = String(url || "").match(/tidal\.com\/(?:browse\/)?album\/(?:[^/?#]+\/)?(\d+)/i);
  return match ? match[1] : null;
}

let tidalUnavailableUntil = 0;
let tidalFailureStreak = 0;

function noteTidalFailure() {
  tidalFailureStreak += 1;
  if (tidalFailureStreak >= 3) {
    tidalUnavailableUntil = Date.now() + 5 * 60_000;
    tidalFailureStreak = 0;
  }
}

function noteTidalSuccess() {
  tidalFailureStreak = 0;
}

export function tidalTemporarilyUnavailable() {
  return Date.now() < tidalUnavailableUntil;
}

async function tidalSearchAlbums(query, token) {
  const params = new URLSearchParams({
    countryCode: "US",
    include: "albums,albums.artists,albums.coverArt",
    "filter[query]": query,
  });
  const json = await tidalRequest(`/searchResults?${params}`, token);
  const included = Array.isArray(json?.included) ? json.included : [];
  const artists = new Map(
    included.filter((item) => item.type === "artists").map((item) => [String(item.id), item.attributes?.name || ""]),
  );
  const artworks = new Map(
    included.filter((item) => item.type === "artworks").map((item) => [String(item.id), item.attributes?.files || []]),
  );
  return included
    .filter((item) => item.type === "albums" && item.id)
    .map((item) => {
      const artistNames = (item.relationships?.artists?.data || [])
        .map((artist) => artists.get(String(artist.id)))
        .filter(Boolean);
      const artId = item.relationships?.coverArt?.data?.[0]?.id;
      const files = artworks.get(String(artId)) || [];
      const cover = files.find((file) => file.meta?.width === 320)?.href
        || files.find((file) => file.meta?.width === 640)?.href
        || files[0]?.href
        || null;
      return { item, artistNames, cover };
    });
}

function tidalSearchMatch(album, entry) {
  const title = entry.item.attributes?.title || "";
  if (titleSimilarity(album.title, title) < 92) return false;
  if (!entry.artistNames.length) return false;
  return entry.artistNames.some((name) => artistsMatch(album, name))
    || artistsMatch(album, entry.artistNames.join(", "));
}

export async function lookupTidalAlbum(album) {
  const config = await readConfig();
  const clientId = config.keys.tidalClientId;
  const clientSecret = config.keys.tidalClientSecret;
  if (!clientId || !clientSecret) return { quality: null, url: null, unavailable: true, reason: "TIDAL credentials are not saved." };
  if (tidalTemporarilyUnavailable()) return { quality: null, url: null, unavailable: true, reason: "TIDAL is unavailable." };

  if (album.streamingSource === "TIDAL" && album.tidalQualityChecked) {
    return { quality: album.tidalQuality || null, url: album.tidalUrl || null, unavailable: false };
  }

  try {
    const token = await tidalAccessToken(clientId, clientSecret);
    let upc = album.upc || "";
    if (!upc && album.streamingSource !== "TIDAL" && album.streamingSource !== "Discogs" && /^\d+$/.test(String(album.id))) {
      try {
        const details = await deezerDetails(album);
        upc = details?.upc || "";
      } catch {
      }
    }

    const found = await tidalLink(album, upc, clientId, clientSecret, album.tidalUrl || album.directLinks?.tidal || album.partialLinks?.tidal || null);
    if (found) {
      noteTidalSuccess();
      return { quality: found.quality, url: found.url, unavailable: false };
    }

    const results = await tidalSearchAlbums(`${album.artist} ${album.title}`, token);
    const match = results.find((entry) => tidalSearchMatch(album, entry));
    noteTidalSuccess();
    if (!match) return { quality: null, url: null, unavailable: false };
    return {
      quality: tidalQuality(match.item),
      url: `https://tidal.com/browse/album/${match.item.id}`,
      unavailable: false,
    };
  } catch (error) {
    noteTidalFailure();
    return { quality: null, url: null, unavailable: true, reason: error.message || "TIDAL is unavailable." };
  }
}

export function qualityFromTidalAlbum(item) {
  return tidalQuality(item);
}

export async function searchTidalAlbums(query) {
  const config = await readConfig();
  if (!config.keys.tidalClientId || !config.keys.tidalClientSecret) {
    throw new Error("TIDAL credentials are not saved.");
  }
  if (tidalTemporarilyUnavailable()) throw new Error("TIDAL is unavailable.");
  try {
    const token = await tidalAccessToken(config.keys.tidalClientId, config.keys.tidalClientSecret);
    const results = await tidalSearchAlbums(query, token);
    noteTidalSuccess();
    return results;
  } catch (error) {
    noteTidalFailure();
    throw error;
  }
}

async function tidalLink(album, upc, clientId, clientSecret, knownUrl) {
  if (!clientId || !clientSecret) return null;
  const token = await tidalAccessToken(clientId, clientSecret);
  const digits = String(upc || "").replace(/\D/g, "").replace(/^0+/, "");

  if (digits) {
    const raw = String(upc).replace(/\D/g, "");
    for (const barcode of [...new Set([raw, raw.padStart(13, "0")])]) {
      const json = await tidalRequest(
        `/albums?${new URLSearchParams({ countryCode: "US", "filter[barcodeId]": barcode })}`,
        token,
      );
      const match = (json?.data || []).find((item) => {
        const found = String(item.attributes?.barcodeId || "").replace(/\D/g, "").replace(/^0+/, "");
        return item.id && (!found || found === digits);
      });
      if (match) {
        return { url: `https://tidal.com/browse/album/${match.id}`, quality: tidalQuality(match) };
      }
    }
  }

  const knownId = tidalAlbumId(knownUrl);
  if (knownId) {
    const json = await tidalRequest(`/albums/${knownId}?countryCode=US`, token);
    if (json?.data?.id) {
      return { url: knownUrl, quality: tidalQuality(json.data) };
    }
  }
  return null;
}

export async function musicBrainzLinks(album, upc, options = {}) {
  const request = (path) => musicBrainz(path, options);
  const links = {};
  let groupId = null;
  let exactReleaseId = null;

  if (upc) {
    try {
      const found = await groupByBarcode(upc, album, options);
      if (found) {
        groupId = found.groupId;
        exactReleaseId = found.releaseId;
      }
    } catch {
      // Search by title below when the barcode search fails.
    }
  }

  if (!groupId) {
    const query = `releasegroup:"${luceneEscape(album.title)}" AND artist:"${luceneEscape(album.artist)}"`;
    const search = await request(`/release-group?query=${encodeURIComponent(query)}&fmt=json&limit=5`);
    const group = (search["release-groups"] || []).find((item) => sameRelease(album, creditName(item["artist-credit"]), item.title));
    groupId = group?.id || null;
  }
  if (!groupId) return { links, groupId };

  const browse = await request(`/release?release-group=${groupId}&inc=url-rels+media+labels&fmt=json&limit=25`);
  const releases = [...(browse.releases || [])];
  releases.sort((a, b) => {
    if (a.id === exactReleaseId) return -1;
    if (b.id === exactReleaseId) return 1;
    const digital = (release) => ((release.media || []).some((media) => /digital/i.test(media.format || "")) ? 0 : 1);
    return digital(a) - digital(b);
  });
  collectLinks(releases, links);
  const bandcamp = [];
  const labels = [];
  for (const release of releases) {
    for (const relation of release.relations || []) {
      const url = relation.url?.resource || "";
      if (/^https?:\/\/[^/]*bandcamp\.com\/album\//i.test(url) && !bandcamp.includes(url)) bandcamp.push(url.replace(/^http:/, "https:"));
    }
    for (const info of release["label-info"] || []) {
      const name = String(info.label?.name || "").trim();
      if (name && !labels.includes(name)) labels.push(name);
    }
  }
  return { links, groupId, bandcamp, labels };
}

function cachedResult(saved) {
  return {
    directLinks: saved.directLinks || {},
    incomplete: Boolean(saved.incomplete),
    tidalQuality: saved.tidalQuality || null,
    lookedUpServices: Array.isArray(saved.lookedUpServices) ? saved.lookedUpServices : [...LINK_SERVICES],
    upc: saved.upc || null,
    ...(saved.discogsLookupVersion ? { discogsLookupVersion: saved.discogsLookupVersion } : {}),
  };
}

// Look up services that were hidden when the saved links were found and are shown now.
async function addMissingLinks(album, saved, missing) {
  const direct = { ...(saved.directLinks || {}) };
  let incomplete = Boolean(saved.incomplete);
  let upc = album.upc || "";
  const fromDeezer = !album.streamingSource || album.streamingSource === "Deezer";
  if (!upc && fromDeezer) {
    try {
      const details = await deezerDetails(album);
      if (details?.upc) upc = details.upc;
    } catch {
      incomplete = true;
    }
  }
  const config = await readConfig();
  const [apple, discogs] = await Promise.allSettled([
    missing.includes("apple") ? appleMusicLink(album, upc) : Promise.resolve(null),
    missing.includes("discogs") ? discogsLink(album, upc, config.keys.discogs) : Promise.resolve(null),
  ]);
  if (apple.status === "fulfilled" && apple.value) direct.apple = apple.value;
  else if (apple.status === "rejected") incomplete = true;
  if (discogs.status === "fulfilled" && discogs.value) direct.discogs = discogs.value;
  else if (discogs.status === "rejected") incomplete = true;
  const previous = Array.isArray(saved.lookedUpServices) ? saved.lookedUpServices : LINK_SERVICES;
  return {
    directLinks: direct,
    incomplete,
    tidalQuality: saved.tidalQuality || null,
    lookedUpServices: [...new Set([...previous, ...missing])],
    upc: upc || saved.upc || album.upc || null,
    ...(missing.includes("discogs") && discogs.status === "fulfilled"
      ? { discogsLookupVersion: DISCOGS_LOOKUP_VERSION }
      : saved.discogsLookupVersion ? { discogsLookupVersion: saved.discogsLookupVersion } : {}),
  };
}

export async function findDirectLinks(album, { force = false } = {}) {
  const enabled = await enabledLinkServices();
  const key = `${album.streamingSource || "Deezer"}:${album.id}:${enabled.join(",")}`;
  if (!force && cache.has(key)) return cache.get(key);
  const previous = await readCachedLinks(album);
  const saved = force ? null : previous;
  const keepPreviousLinks = (result) => {
    if (!force || !previous) return result;
    const earlier = Array.isArray(previous.lookedUpServices) ? previous.lookedUpServices : LINK_SERVICES;
    return {
      ...result,
      directLinks: { ...(previous.directLinks || {}), ...(result.directLinks || {}) },
      tidalQuality: result.tidalQuality || previous.tidalQuality || null,
      upc: result.upc || previous.upc || null,
      lookedUpServices: [...new Set([...earlier, ...(result.lookedUpServices || [])])],
    };
  };
  if (saved) {
    const missing = missingLinkServices(saved, enabled);
    if (!missing.length) {
      const result = cachedResult(saved);
      cache.set(key, Promise.resolve(result));
      return result;
    }
    const pending = addMissingLinks(album, saved, missing);
    cache.set(key, pending);
    try {
      const result = await pending;
      await writeCachedLinks(album, result).catch((error) => {
        logError(`Could not save link cache: ${error.message}`);
      });
      return result;
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  }

  const pending = (async () => {
    const direct = {};
    if (album.link) direct.deezer = album.link;

    let upc = album.upc || "";
    let incomplete = false;
    const fromDeezer = !album.streamingSource || album.streamingSource === "Deezer";
    if (fromDeezer) {
      try {
        const details = await deezerDetails(album);
        if (details?.upc) upc = details.upc;
        if (details?.link) direct.deezer = details.link;
      } catch {
        incomplete = true;
      }
    }
    if (album.tidalUrl) direct.tidal = album.tidalUrl;
    if (album.streamingSource === "Discogs" && album.discogsUrl) direct.discogs = album.discogsUrl;

    const config = await readConfig();
    const musicBrainzTask = musicBrainzLinks(album, upc);
    const wikidataTask = (async () => {
      const byDeezer = fromDeezer ? await wikidataLinks(null, album.id) : {};
      if (Object.keys(byDeezer).length) return byDeezer;
      const found = await musicBrainzTask.catch(() => null);
      if (!found?.groupId) return byDeezer;
      return wikidataLinks(found.groupId, null);
    })();

    const knownTidal = (async () => {
      const found = await musicBrainzTask.catch(() => null);
      if (found?.links?.tidal) return found.links.tidal;
      const extra = await wikidataTask.catch(() => ({}));
      return extra.tidal || null;
    })();

    // Apple Music and Discogs have their own lookups, so hidden ones are skipped.
    const [apple, musicBrainzResult, wikidataResult, discogs, tidal] = await Promise.allSettled([
      enabled.includes("apple") ? appleMusicLink(album, upc) : Promise.resolve(null),
      musicBrainzTask,
      wikidataTask,
      enabled.includes("discogs") ? discogsLink(album, upc, config.keys.discogs) : Promise.resolve(null),
      knownTidal.then(async (knownUrl) => {
        const found = await tidalLink(album, upc, config.keys.tidalClientId, config.keys.tidalClientSecret, knownUrl);
        if (found || !config.keys.tidalClientId || !config.keys.tidalClientSecret || tidalTemporarilyUnavailable()) return found;
        const token = await tidalAccessToken(config.keys.tidalClientId, config.keys.tidalClientSecret);
        const results = await tidalSearchAlbums(`${album.artist} ${album.title}`, token);
        const match = results.find((entry) => tidalSearchMatch(album, entry));
        if (!match) return null;
        return { url: `https://tidal.com/browse/album/${match.item.id}`, quality: tidalQuality(match.item) };
      }),
    ]);

    let quality = null;
    if (tidal.status === "fulfilled" && tidal.value?.quality) quality = tidal.value.quality;

    if (wikidataResult.status === "fulfilled") {
      for (const [platform, url] of Object.entries(wikidataResult.value)) {
        if (!direct[platform]) direct[platform] = url;
      }
    } else incomplete = true;
    if (musicBrainzResult.status === "fulfilled") {
      for (const [platform, url] of Object.entries(musicBrainzResult.value.links)) {
        if (!direct[platform] || platform === "amazon" || platform === "amazonStore") direct[platform] = url;
      }
    } else incomplete = true;
    if (apple.status === "fulfilled" && apple.value) direct.apple = apple.value;
    else if (apple.status === "rejected") incomplete = true;
    if (discogs.status === "fulfilled" && discogs.value) direct.discogs = discogs.value;
    else if (discogs.status === "rejected") incomplete = true;
    if (tidal.status === "fulfilled" && tidal.value?.url && !direct.tidal) direct.tidal = tidal.value.url;
    else if (tidal.status === "rejected") incomplete = true;

    if (fromDeezer && album.link) direct.deezer = album.link;
    if (!quality && album.tidalQuality) quality = album.tidalQuality;
    const lookedUpServices = LINK_SERVICES.filter((service) => !["apple", "discogs"].includes(service) || enabled.includes(service));
    return {
      directLinks: direct,
      incomplete,
      tidalQuality: quality,
      lookedUpServices,
      upc: upc || null,
      ...(enabled.includes("discogs") && discogs.status === "fulfilled" ? { discogsLookupVersion: DISCOGS_LOOKUP_VERSION } : {}),
    };
  })();

  cache.set(key, pending);
  try {
    const result = keepPreviousLinks(await pending);
    await writeCachedLinks(album, result).catch((error) => {
      logError(`Could not save link cache: ${error.message}`);
    });
    cache.set(key, Promise.resolve(result));
    return result;
  } catch (error) {
    cache.delete(key);
    throw error;
  }
}
