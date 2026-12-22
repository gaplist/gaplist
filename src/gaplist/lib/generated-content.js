import { musicBrainzLinks } from "./links.js";
import { CLIENT_USER_AGENT } from "./throttle.js";

const cache = new Map();
let musicBrainzUnavailable = false;

function decodeEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function bandcampDescription(html) {
  const match = String(html || "").match(/<div class="tralbumData tralbum-about">([\s\S]*?)<\/div>/i);
  if (!match) return "";
  return decodeEntities(withoutTags(match[1].replace(/<br\s*\/?>/gi, "\n"))).replace(/[ \t]+/g, " ").trim();
}

const GENERATED = /\b(ai[- ]generated|generated (?:by|with|using) (?:an? )?(?:ai|artificial intelligence)|artificial intelligence|procedurally[- ]generated|algorithmically (?:generated|composed)|generative (?:music|piece|pieces|track|tracks|song|songs|album|composition|compositions|system)|(?:music|piece|pieces|tracks?|songs?|album|audio|compositions?)[^.]{0,60}\b(?:all |entirely |fully |completely )?generated (?:using|by|with|from|through) (?:[^.]{0,40}\b)?(?:ai\b|artificial|algorithm|algorithms|computer|software|program|code|oscillator|sequencer|machine|model|suno|udio|generative))/i;

export function generatedWording(description) {
  const text = String(description || "");
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    if (/\b(artwork|cover|image|images|sleeve)\b/i.test(sentence) && !/\b(music|audio|tracks?|songs?|piece)\b/i.test(sentence)) continue;
    const match = sentence.match(GENERATED);
    if (!match) continue;
    const clean = sentence.replace(/\s+/g, " ").trim();
    if (clean.length <= 180) return clean;
    let index = Math.max(0, match.index - 70);
    if (index > 0) {
      const space = clean.indexOf(" ", index);
      if (space >= 0 && space < match.index) index = space + 1;
    }
    let end = Math.min(clean.length, index + 170);
    if (end < clean.length) {
      const space = clean.lastIndexOf(" ", end);
      if (space > match.index + match[0].length) end = space;
    }
    return `${index > 0 ? "…" : ""}${clean.slice(index, end).trim()}${end < clean.length ? "…" : ""}`;
  }
  return null;
}

async function retry(task) {
  let lastError;
  try {
    return await task();
  } catch (error) {
    lastError = error;
  }
  throw lastError;
}

// Removes markup for title comparison. Repeating handles tags left behind by nested or broken markup.
function withoutTags(value) {
  let text = String(value || "");
  let previous;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, " ");
  } while (text !== previous);
  return text.replace(/[<>]/g, " ");
}

function plain(value) {
  return decodeEntities(String(value || ""))
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function slugPart(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

async function fetchText(url, signal) {
  const response = await fetch(url, {
    headers: { Accept: "text/html", "User-Agent": CLIENT_USER_AGENT },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    redirect: "follow",
  });
  if (!response.ok) return null;
  return { html: await response.text(), url: response.url || url };
}

// Bandcamp artist addresses often use the artist name, sometimes followed by "music".
async function bandcampFromArtistPages(album, signal) {
  const base = slugPart(album.artist);
  const swapped = slugPart(album.title);
  const names = [...new Set([
    base, `${base}music`, base.replace(/^the/, ""),
    ...(swapped && swapped !== base ? [swapped, `${swapped}music`] : []),
  ])].filter((name) => name && name.length >= 2);
  const wantedTitle = plain(album.title);
  const wantedArtist = plain(album.artist);
  const urls = [];
  for (const name of names) {
    if (signal?.aborted) break;
    const site = `https://${name}.bandcamp.com`;
    let page;
    try {
      page = await fetchText(`${site}/music`, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      continue;
    }
    if (!page) continue;
    const siteName = plain((page.html.match(/<meta property="og:site_name" content="([^"]*)"/i) || [])[1]);
    const siteMatchesArtist = siteName && (siteName === wantedArtist || siteName.startsWith(`${wantedArtist} `) || siteName === `${wantedArtist} music`);
    const siteMatchesSwapped = siteName && wantedTitle && (siteName === wantedTitle || siteName.startsWith(`${wantedTitle} `) || siteName === `${wantedTitle} music`);
    if (!siteMatchesArtist && !siteMatchesSwapped) continue;
    const titleWanted = siteMatchesArtist ? wantedTitle : wantedArtist;
    const decoded = decodeEntities(page.html);
    for (const item of decoded.matchAll(/"page_url":"(\/(?:album|track)\/[^"]+)","title":"((?:[^"\\]|\\.)*)"/g)) {
      let title = item[2];
      try {
        title = JSON.parse(`"${item[2]}"`);
      } catch {
      }
      if (plain(title) === titleWanted) urls.push(new URL(item[1], page.url).href);
    }
    for (const item of page.html.matchAll(/<a href="(\/(?:album|track)\/[^"?#]+)[^"]*"[^>]*>[\s\S]*?<p class="title">\s*([\s\S]*?)\s*<\/p>/gi)) {
      if (plain(withoutTags(item[2])) === titleWanted) urls.push(new URL(item[1], page.url).href);
    }
    if (urls.length) break;
  }
  return urls;
}

async function bandcampFromMusicBrainz(album) {
  const found = await retry(() => musicBrainzLinks(album, album.upc || "", { timeoutMs: 8000 }));
  return { urls: found.bandcamp || [], labels: found.labels || [] };
}

function jsonString(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return String(value || "");
  }
}

export function bandcampPageInfo(html) {
  const source = String(html || "");
  const title = decodeEntities(withoutTags((source.match(/<h2 class="trackTitle[^"]*"[^>]*>([\s\S]*?)<\/h2>/i) || [])[1] || "")).trim();
  const artist = jsonString((source.match(/"byArtist":\{[^}]*?"name":"((?:[^"\\]|\\.)*)"/i) || [])[1] || "");
  const publisher = jsonString((source.match(/"publisher":\{[^}]*?"name":"((?:[^"\\]|\\.)*)"/i) || [])[1] || "");
  const siteName = decodeEntities((source.match(/<meta property="og:site_name" content="([^"]*)"/i) || [])[1] || "");
  const published = (source.match(/"datePublished":"([^"]+)"/i) || [])[1]
    || (source.match(/released\s+([A-Z][a-z]+ \d{1,2}, \d{4})/i) || [])[1]
    || "";
  const yearMatch = published.match(/\b(19|20)\d{2}\b/);
  const creditsHtml = (source.match(/<div class="tralbumData tralbum-credits">([\s\S]*?)<\/div>/i) || [])[1] || "";
  const credits = decodeEntities(withoutTags(creditsHtml.replace(/<br\s*\/?>/gi, "\n")))
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !/^released\b/i.test(line) && !/^all rights reserved$/i.test(line));
  const supporterBlock = /class="[^"]*\bsupported-by\b/i.test(source) || /\bsupported by\b/i.test(withoutTags(source));
  const supporters = (source.match(/class="[^"]*\bfan\b[^"]*"/gi) || []).length;
  const labels = [...new Set([publisher].filter(Boolean))];
  return {
    source: "Bandcamp",
    title,
    artist: decodeEntities(artist).trim(),
    publisher: decodeEntities(publisher).trim(),
    siteName: siteName.trim(),
    year: yearMatch ? Number(yearMatch[0]) : null,
    date: published,
    credits,
    hasSupporters: supporterBlock && supporters > 0,
    labels,
    description: bandcampDescription(source),
  };
}

export function pageMatches(html, album) {
  const info = bandcampPageInfo(html);
  const title = plain(info.title);
  if (!title) return false;
  const wanted = plain(album.title);
  const wantedArtist = plain(album.artist);
  // Some tracker entries swap the artist and the title.
  if (wantedArtist && wanted && title === wantedArtist && plain(info.artist) === wanted) return true;
  if (title !== wanted) return false;
  return true;
}

function artistAgrees(info, album) {
  const wantedArtist = plain(album.artist);
  const credits = [plain(info.artist), plain(info.publisher), plain(info.siteName)].filter(Boolean);
  if (!credits.length || !wantedArtist) return true;
  return credits.some((credit) => credit === wantedArtist || credit.includes(wantedArtist) || wantedArtist.includes(credit));
}

async function readBandcamp(url, album, signal) {
  const response = await fetch(url, {
    headers: { Accept: "text/html", "User-Agent": CLIENT_USER_AGENT },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    redirect: "follow",
  });
  if (!response.ok) return null;
  const html = await response.text();
  if (/<title>\s*Client Challenge\s*<\/title>/i.test(html)) throw new Error("Bandcamp asked for a browser check.");
  if (!pageMatches(html, album)) return null;
  return { ...bandcampPageInfo(html), url: response.url || url, artistAgrees: artistAgrees(bandcampPageInfo(html), album) };
}

export function sourceStoreLinks(text) {
  const links = [];
  const pattern = /https?:\/\/[^\s"'<>\]]+/gi;
  for (const match of String(text || "").matchAll(pattern)) {
    const url = match[0].replace(/[).,;]+$/, "");
    if (/^https?:\/\/(?:[^/]+\.)?bandcamp\.com\/(?:album|track)\//i.test(url)
      || /^https?:\/\/(?:www\.)?qobuz\.com\/.*\/album\//i.test(url)
      || /^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?album\/\d+/i.test(url)
      || /^https?:\/\/(?:www\.)?discogs\.com\/(?:[a-z]{2}\/)?(?:release|master)\/\d+/i.test(url)
      || /^https?:\/\/(?:www\.)?musicbrainz\.org\/release\//i.test(url)) {
      if (!links.includes(url)) links.push(url.replace(/^http:/, "https:"));
    }
  }
  return links;
}

async function readBandcampDiscography(pageUrl, signal) {
  let origin;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return null;
  }
  if (!/\.bandcamp\.com$/i.test(new URL(origin).hostname)) return null;
  const page = await fetchText(`${origin}/music`, signal);
  if (!page) return null;
  const decoded = decodeEntities(page.html);
  const releases = new Map();
  for (const item of decoded.matchAll(/"page_url":"(\/album\/[^"]+)","title":"((?:[^"\\]|\\.)*)"/g)) {
    releases.set(item[1], jsonString(item[2]));
  }
  for (const item of page.html.matchAll(/<a href="(\/album\/[^"?#]+)[^"]*"[^>]*>[\s\S]*?<p class="title">\s*([\s\S]*?)\s*<\/p>/gi)) {
    if (!releases.has(item[1])) releases.set(item[1], withoutTags(item[2]).trim());
  }
  const years = [...page.html.matchAll(/"datePublished"\s*:\s*"(\d{4})/g)].map((item) => Number(item[1]));
  const genres = [...new Set([...page.html.matchAll(/"genre"\s*:\s*"([^"]+)"/g)].map((item) => plain(item[1])).filter(Boolean))];
  return { count: releases.size, titles: [...releases.values()], firstYear: years.length ? Math.min(...years) : null, genres };
}

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function storeName(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "The store";
  }
  if (hostMatches(host, "bandcamp.com")) return "Bandcamp";
  if (hostMatches(host, "qobuz.com")) return "Qobuz";
  if (hostMatches(host, "deezer.com")) return "Deezer";
  if (hostMatches(host, "discogs.com")) return "Discogs";
  if (hostMatches(host, "musicbrainz.org")) return "MusicBrainz";
  return "The store";
}

function sameStoreTitle(title, album) {
  const value = plain(title);
  if (!value) return false;
  return value === plain(album.title);
}

async function readOtherStore(url, album, signal) {
  const name = storeName(url);
  const options = {
    headers: { Accept: "application/json, text/html", "User-Agent": CLIENT_USER_AGENT },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
  };
  if (name === "Deezer") {
    const id = (url.match(/\/album\/(\d+)/) || [])[1];
    if (!id) return null;
    const response = await fetch(`https://api.deezer.com/album/${id}`, options);
    if (!response.ok) return null;
    const data = await response.json();
    if (!sameStoreTitle(data?.title, album)) return null;
    const year = Number(String(data.release_date || "").slice(0, 4)) || null;
    return { source: name, url, title: data.title, artist: data.artist?.name || "", year, label: data.label || "", labels: data.label ? [data.label] : [], credits: [] };
  }
  if (name === "MusicBrainz") {
    const id = (url.match(/\/release\/([0-9a-f-]{36})/i) || [])[1];
    if (!id) return null;
    const response = await fetch(`https://musicbrainz.org/ws/2/release/${id}?inc=artist-credits+labels&fmt=json`, options);
    if (!response.ok) return null;
    const data = await response.json();
    if (!sameStoreTitle(data?.title, album)) return null;
    const artist = (data["artist-credit"] || []).map((credit) => credit.name || credit.artist?.name || "").join("");
    const labels = (data["label-info"] || []).map((entry) => entry.label?.name).filter(Boolean);
    return { source: name, url, title: data.title, artist, year: Number(String(data.date || "").slice(0, 4)) || null, label: labels[0] || "", labels, credits: [] };
  }
  const response = await fetch(url, options);
  if (!response.ok) return null;
  const html = await response.text();
  if (name === "Discogs") {
    const title = decodeEntities((html.match(/<meta property="og:title" content="([^"]*)"/i) || [])[1] || "");
    const parts = title.split(/\s+[-–]\s+/);
    const releaseTitle = parts.length > 1 ? parts.slice(1).join(" - ") : title;
    if (!sameStoreTitle(releaseTitle, album)) return null;
    const year = Number((html.match(/"datePublished"\s*:\s*"(\d{4})/) || html.match(/\bReleased:?\s*<\/[^>]+>\s*<[^>]+>\s*(?:\d{1,2}\s+\w+\s+)?(\d{4})/) || [])[1]) || null;
    return { source: name, url, title: releaseTitle, artist: parts.length > 1 ? decodeEntities(parts[0]) : "", year, labels: [], credits: [] };
  }
  const scripts = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const script of scripts) {
    let data;
    try {
      data = JSON.parse(script[1]);
    } catch {
      continue;
    }
    const entries = Array.isArray(data) ? data : [data, ...(Array.isArray(data?.["@graph"]) ? data["@graph"] : [])];
    for (const entry of entries) {
      if (!entry || !sameStoreTitle(entry.name, album)) continue;
      const artist = Array.isArray(entry.byArtist) ? entry.byArtist.map((item) => item?.name).filter(Boolean).join(", ") : entry.byArtist?.name || "";
      const label = entry.recordLabel?.name || entry.publisher?.name || "";
      return {
        source: name,
        url,
        title: entry.name,
        artist,
        year: Number(String(entry.datePublished || "").slice(0, 4)) || null,
        label,
        labels: label ? [label] : [],
        credits: [],
      };
    }
  }
  return null;
}

export async function checkGeneratedContent(album, signal) {
  const links = [...new Set([
    ...(Array.isArray(album.storeLinks) ? album.storeLinks : []),
    ...sourceStoreLinks(album.description),
  ])];
  const key = `${String(album.artist || "").toLowerCase()}\u0000${String(album.title || "").toLowerCase()}\u0000${links.join("|")}`;
  if (cache.has(key)) {
    try {
      return await cache.get(key);
    } catch (error) {
      cache.delete(key);
      if (signal?.aborted) throw error;
    }
  }
  const pending = (async () => {
    const result = { checked: false, matched: false, quote: null, url: null, labels: [], store: null, discography: null };
    try {
      for (const url of links.filter((link) => !/bandcamp\.com/i.test(link)).slice(0, 2)) {
        if (result.store) break;
        try {
          result.store = await readOtherStore(url, album, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }
      let urls = links.filter((link) => /bandcamp\.com\/(?:album|track)\//i.test(link));
      try {
        if (!urls.length) urls = await bandcampFromArtistPages(album, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      if (!urls.length && !musicBrainzUnavailable) {
        try {
          const source = await bandcampFromMusicBrainz(album);
          result.labels = source.labels;
          urls = source.urls;
          if (!urls.length && album.artist && album.title && plain(album.artist) !== plain(album.title)) {
            const swapped = await bandcampFromMusicBrainz({ ...album, artist: album.title, title: album.artist });
            result.labels = [...new Set([...result.labels, ...swapped.labels])];
            urls = swapped.urls;
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          result.error = error.message;
          musicBrainzUnavailable = true;
          setTimeout(() => {
            musicBrainzUnavailable = false;
          }, 5 * 60_000).unref?.();
        }
      }
      for (const url of urls.slice(0, 2)) {
        if (signal?.aborted) break;
        const page = await readBandcamp(url, album, signal);
        if (page === null) continue;
        result.checked = true;
        result.url = page.url;
        result.store = {
          source: "Bandcamp",
          url: page.url,
          title: page.title,
          artist: page.artist,
          siteName: page.siteName,
          year: page.year,
          date: page.date,
          credits: page.credits,
          hasSupporters: page.hasSupporters,
          label: page.publisher,
          labels: page.labels,
        };
        if (page.labels.length) result.labels = [...new Set([...result.labels, ...page.labels])];
        const quote = generatedWording(page.description);
        if (quote) {
          result.matched = true;
          result.quote = quote;
        }
        try {
          result.discography = await readBandcampDiscography(page.url, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
        }
        break;
      }
    } catch (error) {
      if (error.name === "AbortError" && signal?.aborted) throw error;
      result.error = error.message;
    }
    return result;
  })();
  cache.set(key, pending);
  try {
    const result = await pending;
    if (!result.checked && result.error) cache.delete(key);
    return result;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}
