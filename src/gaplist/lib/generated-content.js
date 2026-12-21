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
  if (!base || base.length < 2) return [];
  const names = [...new Set([base, `${base}music`, base.replace(/^the/, "")])].filter(Boolean);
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
    if (!siteName || !(siteName === wantedArtist || siteName.startsWith(`${wantedArtist} `) || siteName === `${wantedArtist} music`)) continue;
    const decoded = decodeEntities(page.html);
    for (const item of decoded.matchAll(/"page_url":"(\/(?:album|track)\/[^"]+)","title":"((?:[^"\\]|\\.)*)"/g)) {
      let title = item[2];
      try {
        title = JSON.parse(`"${item[2]}"`);
      } catch {
      }
      if (plain(title) === wantedTitle) urls.push(new URL(item[1], page.url).href);
    }
    for (const item of page.html.matchAll(/<a href="(\/(?:album|track)\/[^"?#]+)[^"]*"[^>]*>[\s\S]*?<p class="title">\s*([\s\S]*?)\s*<\/p>/gi)) {
      if (plain(withoutTags(item[2])) === wantedTitle) urls.push(new URL(item[1], page.url).href);
    }
    if (urls.length) break;
  }
  return urls;
}

async function bandcampFromMusicBrainz(album) {
  const found = await retry(() => musicBrainzLinks(album, album.upc || "", { timeoutMs: 8000 }));
  return { urls: found.bandcamp || [], labels: found.labels || [] };
}

function pageMatches(html, album) {
  const title = plain(withoutTags((String(html).match(/<h2 class="trackTitle[^"]*"[^>]*>([\s\S]*?)<\/h2>/i) || [])[1]));
  if (!title) return false;
  const wanted = plain(album.title);
  const artist = plain((String(html).match(/"byArtist":\{[^}]*?"name":"((?:[^"\\]|\\.)*)"/i) || [])[1]);
  const publisher = plain((String(html).match(/"publisher":\{[^}]*?"name":"((?:[^"\\]|\\.)*)"/i) || [])[1]);
  const siteName = plain((String(html).match(/<meta property="og:site_name" content="([^"]*)"/i) || [])[1]);
  const credits = [artist, publisher, siteName].filter(Boolean);
  const wantedArtist = plain(album.artist);
  if (credits.length && wantedArtist && !credits.some((credit) => credit === wantedArtist || credit.includes(wantedArtist) || wantedArtist.includes(credit))) return false;
  return title === wanted;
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
  return bandcampDescription(html);
}

export async function checkGeneratedContent(album, signal) {
  const key = `${String(album.artist || "").toLowerCase()}\u0000${String(album.title || "").toLowerCase()}`;
  if (cache.has(key)) return cache.get(key);
  const pending = (async () => {
    const result = { checked: false, matched: false, quote: null, url: null, labels: [] };
    try {
      let urls = [];
      try {
        urls = await bandcampFromArtistPages(album, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      if (!urls.length && !musicBrainzUnavailable) {
        try {
          const source = await bandcampFromMusicBrainz(album);
          result.labels = source.labels;
          urls = source.urls;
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
        const description = await readBandcamp(url, album, signal);
        if (description === null) continue;
        result.checked = true;
        result.url = url;
        const quote = generatedWording(description);
        if (quote) {
          result.matched = true;
          result.quote = quote;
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
  const result = await pending;
  if (!result.checked && result.error) cache.delete(key);
  return result;
}
