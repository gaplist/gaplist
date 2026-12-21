import { findDirectLinks } from "./links.js";
import { readCachedLinks, LINK_CACHE_VERSION, DISCOGS_LOOKUP_VERSION, enabledLinkServices, cacheCoversEnabled, missingLinkServices } from "./link-cache.js";
import { listRuns, readRun, updateRunAlbumLinks } from "./history.js";
import { logError } from "./log.js";

function missingLinks(album) {
  return !(
    (album.directLinks && album.directLinksVersion === LINK_CACHE_VERSION) ||
    (album.partialLinks && album.partialLinksVersion === LINK_CACHE_VERSION)
  );
}

function albumKey(album) {
  return `${album.streamingSource || "Deezer"}:${album.id}`;
}

function albumCoversEnabled(album, enabled) {
  if (missingLinks(album)) return false;
  const lookedUp = Array.isArray(album.linkServices) ? { lookedUpServices: album.linkServices } : {};
  return missingLinkServices(lookedUp, enabled).length === 0;
}

// Copy links that are already saved. Startup does not look up links over the network.
export async function backfillHistoryLinks() {
  const summaries = await listRuns();
  for (const summary of summaries) {
    if (summary.status === "running" || summary.status === "queued") continue;
    const run = await readRun(summary.id);
    if (!run) continue;
    const seenInRun = new Set();
    for (const list of ["results", "differences", "unverified", "excluded"]) {
      for (const album of run[list] || []) {
        const key = albumKey(album);
        if (seenInRun.has(key)) continue;
        seenInRun.add(key);
        const cached = await readCachedLinks(album);
        if (cached && missingLinks(album)) {
          await updateRunAlbumLinks(run.id, album.id, cached.directLinks, cached.incomplete, cached.tidalQuality, cached.lookedUpServices);
        }
      }
    }
  }
}

async function fillAlbumLinks(album, enabled, runId, options) {
  const cached = await readCachedLinks(album);
  if (cached && cacheCoversEnabled(cached, enabled)) {
    if (runId && (missingLinks(album) || !albumCoversEnabled(album, enabled))) {
      await updateRunAlbumLinks(runId, album.id, cached.directLinks, cached.incomplete, cached.tidalQuality, cached.lookedUpServices);
    }
    return;
  }
  const albumLinks = { ...(album.partialLinks || {}), ...(album.directLinks || {}) };
  const albumDiscogsStale = enabled.includes("discogs") && !albumLinks.discogs && album.discogsLookupVersion !== DISCOGS_LOOKUP_VERSION;
  if (!cached && albumCoversEnabled(album, enabled) && !albumDiscogsStale) return;
  if (!(await waitUntilAllowed(options))) return;
  try {
    const result = await findDirectLinks(album);
    if (runId) {
      await updateRunAlbumLinks(runId, album.id, result.directLinks, result.incomplete, result.tidalQuality, result.lookedUpServices, result.upc);
    }
  } catch {
  }
}

async function waitUntilAllowed({ canRun = () => true, cancelled = () => false }) {
  while (!cancelled() && !canRun()) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return !cancelled();
}

// Check again looks up links for the selected releases, including services turned on later.
export async function fillLinksForAlbums(albums, runId = null, options = {}) {
  const enabled = await enabledLinkServices();
  const seen = new Set();
  for (const album of albums) {
    if (options.cancelled?.()) return;
    const key = albumKey(album);
    if (seen.has(key)) continue;
    seen.add(key);
    await fillAlbumLinks(album, enabled, runId, options);
  }
}

let linkQueue = Promise.resolve();

export function scheduleAlbumLinks(albums, runId = null, options = {}) {
  const copies = albums.map((album) => ({ ...album }));
  linkQueue = linkQueue
    .catch(() => undefined)
    .then(() => fillLinksForAlbums(copies, runId, options))
    .catch((error) => logError(`Could not look up store links: ${error.message}`));
  return linkQueue;
}
