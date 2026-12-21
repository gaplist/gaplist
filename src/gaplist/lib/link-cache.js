import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./paths.js";
import { albumKey } from "./match.js";
import { LINK_SERVICES, readConfig } from "./config.js";

export const LINK_CACHE_VERSION = 7;
export const DISCOGS_LOOKUP_VERSION = 3;

// Services whose links are looked up on their own. Other services come from shared lookups.
export const SEPARATE_LINK_SERVICES = ["apple", "discogs"];

export async function enabledLinkServices() {
  const config = await readConfig();
  const hidden = new Set(config.hiddenLinkServices);
  return LINK_SERVICES.filter((service) => !hidden.has(service));
}

export function missingLinkServices(entry, enabled) {
  if (!entry) return enabled.filter((service) => SEPARATE_LINK_SERVICES.includes(service));
  // Entries saved before lookups followed the link settings included every service.
  const lookedUp = Array.isArray(entry.lookedUpServices) ? entry.lookedUpServices : LINK_SERVICES;
  return enabled.filter((service) => {
    if (!SEPARATE_LINK_SERVICES.includes(service)) return false;
    if (!lookedUp.includes(service)) return true;
    return service === "discogs" && !entry.directLinks?.discogs && entry.discogsLookupVersion !== DISCOGS_LOOKUP_VERSION;
  });
}

export function cacheCoversEnabled(entry, enabled) {
  return Boolean(entry) && missingLinkServices(entry, enabled).length === 0;
}
const CACHE_FILE = path.join(DATA_DIR, "link-cache.json");

let entries = null;
let loading = null;
let writeQueue = Promise.resolve();

export function linkCacheKey(album) {
  const source = album.streamingSource || "Deezer";
  if (album.id !== undefined && album.id !== null && album.id !== "") return `${source}:${album.id}`;
  return `${source}:${album.key || albumKey(album.artist || "", album.title || "")}`;
}

async function load() {
  if (entries) return entries;
  if (!loading) {
    loading = fs
      .readFile(CACHE_FILE, "utf8")
      .then((text) => {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object") {
          throw new Error("Invalid link cache.");
        }
        return parsed.entries;
      })
      .catch((error) => {
        if (error.code === "ENOENT") return {};
        throw new Error("link-cache.json could not be read. Fix or move that file in the data folder before saving links.");
      })
      .catch((error) => {
        loading = null;
        throw error;
      })
      .then((loaded) => {
        entries = loaded;
        return entries;
      });
  }
  return loading;
}

function persist() {
  writeQueue = writeQueue
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
      const temporary = `${CACHE_FILE}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ version: LINK_CACHE_VERSION, entries }));
      await fs.rename(temporary, CACHE_FILE);
    });
  return writeQueue;
}

export async function readCachedLinks(album) {
  const stored = await load();
  const entry = stored[linkCacheKey(album)];
  if (!entry || entry.version !== LINK_CACHE_VERSION) return null;
  return entry;
}

export async function writeCachedLinks(album, result) {
  const stored = await load();
  const previous = stored[linkCacheKey(album)];
  const entry = {
    version: LINK_CACHE_VERSION,
    directLinks: result.directLinks || {},
    incomplete: Boolean(result.incomplete),
    tidalQuality: result.tidalQuality || null,
    savedAt: Date.now(),
  };
  const lookedUp = Array.isArray(result.lookedUpServices)
    ? result.lookedUpServices
    : previous?.version === LINK_CACHE_VERSION && Array.isArray(previous.lookedUpServices)
      ? previous.lookedUpServices
      : null;
  if (lookedUp) entry.lookedUpServices = lookedUp;
  if (result.discogsLookupVersion) entry.discogsLookupVersion = result.discogsLookupVersion;
  else if (previous?.discogsLookupVersion) entry.discogsLookupVersion = previous.discogsLookupVersion;
  const upc = result.upc || album.upc || previous?.upc;
  if (upc) entry.upc = String(upc);
  stored[linkCacheKey(album)] = entry;
  await persist();
}

export function applyCachedLinks(album, entry) {
  if (!entry) return album;
  if (entry.tidalQuality && !album.tidalQuality) {
    album.tidalQuality = entry.tidalQuality;
    album.tidalQualityChecked = true;
  }
  album.linkServices = Array.isArray(entry.lookedUpServices) ? [...entry.lookedUpServices] : [...LINK_SERVICES];
  if (entry.upc && !album.upc) album.upc = entry.upc;
  if (entry.incomplete) {
    album.partialLinks = { ...(album.partialLinks || {}), ...(entry.directLinks || {}) };
    album.partialLinksVersion = LINK_CACHE_VERSION;
  } else {
    album.directLinks = { ...(album.partialLinks || {}), ...(album.directLinks || {}), ...(entry.directLinks || {}) };
    album.directLinksVersion = LINK_CACHE_VERSION;
    delete album.partialLinks;
    delete album.partialLinksVersion;
  }
  return album;
}

function lookedUpServicesOf(entry) {
  return Array.isArray(entry?.lookedUpServices) ? entry.lookedUpServices : LINK_SERVICES;
}

// Use saved links when they include a service that the release's own links do not.
export function cacheAddsLinks(album, entry) {
  const albumServices = lookedUpServicesOf({ lookedUpServices: album.linkServices });
  if (lookedUpServicesOf(entry).some((service) => !albumServices.includes(service))) return true;
  const existing = { ...(album.partialLinks || {}), ...(album.directLinks || {}) };
  if (Object.entries(entry.directLinks || {}).some(([key, url]) => url && !existing[key])) return true;
  const albumPartial = Boolean(album.partialLinks && album.partialLinksVersion === LINK_CACHE_VERSION) &&
    !(album.directLinks && album.directLinksVersion === LINK_CACHE_VERSION);
  return albumPartial && !entry.incomplete;
}

export async function applyCachedLinksToListItems(items) {
  await load();
  for (const item of items) {
    if (item.origin === "compare") continue;
    const entry = entries[linkCacheKey(item)];
    if (!entry || entry.version !== LINK_CACHE_VERSION) continue;
    const current =
      (item.directLinks && item.directLinksVersion === LINK_CACHE_VERSION) ||
      (item.partialLinks && item.partialLinksVersion === LINK_CACHE_VERSION);
    if (!current || cacheAddsLinks(item, entry)) applyCachedLinks(item, entry);
  }
  return items;
}

export async function applyCacheToJob(job) {
  if (!job) return job;
  await load();
  for (const list of ["results", "differences", "excluded", "unverified", "missingFlac", "possibleDuplicates"]) {
    if (!Array.isArray(job[list])) continue;
    for (const album of job[list]) {
      const current =
        (album.directLinks && album.directLinksVersion === LINK_CACHE_VERSION) ||
        (album.partialLinks && album.partialLinksVersion === LINK_CACHE_VERSION);
      const entry = entries[linkCacheKey(album)];
      if (current) {
        if (entry && entry.version === LINK_CACHE_VERSION && cacheAddsLinks(album, entry)) {
          applyCachedLinks(album, entry);
          continue;
        }
        if (!Array.isArray(album.linkServices)) {
          album.linkServices = entry && entry.version === LINK_CACHE_VERSION && Array.isArray(entry.lookedUpServices)
            ? [...entry.lookedUpServices]
            : [...LINK_SERVICES];
        }
        continue;
      }
      if (entry && entry.version === LINK_CACHE_VERSION) applyCachedLinks(album, entry);
    }
  }
  return job;
}

export async function seedCacheFromHistory(runs) {
  const stored = await load();
  let added = 0;
  for (const run of runs) {
    for (const list of ["results", "differences", "excluded", "unverified", "possibleDuplicates"]) {
      for (const album of run[list] || []) {
        const key = linkCacheKey(album);
        if (stored[key]?.version === LINK_CACHE_VERSION) continue;
        const complete = Boolean(album.directLinks && Object.keys(album.directLinks).length);
        const partial = Boolean(album.partialLinks && Object.keys(album.partialLinks).length);
        if (!complete && !partial) continue;
        stored[key] = {
          version: LINK_CACHE_VERSION,
          directLinks: complete ? album.directLinks : album.partialLinks,
          incomplete: !complete,
          tidalQuality: album.tidalQuality || null,
          savedAt: Date.now(),
          ...(Array.isArray(album.linkServices) ? { lookedUpServices: album.linkServices } : {}),
        };
        added += 1;
      }
    }
  }
  if (added) await persist();
  return added;
}
