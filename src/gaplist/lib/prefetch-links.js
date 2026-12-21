import { findDirectLinks } from "./links.js";
import { applyCachedLinks, readCachedLinks, LINK_CACHE_VERSION, enabledLinkServices, cacheCoversEnabled } from "./link-cache.js";
import { updateRunAlbumLinks } from "./history.js";
import { resultViews } from "./results.js";

const CONCURRENCY = 3;

function hasCurrentLinks(album) {
  return (
    (album.directLinks && album.directLinksVersion === LINK_CACHE_VERSION) ||
    (album.partialLinks && album.partialLinksVersion === LINK_CACHE_VERSION)
  );
}

function jobAlbums(job) {
  return [job.candidates || [], job.results || [], job.differences || [], job.excluded || [], job.unverified || []].flat();
}

function storeOnJob(job, album, result) {
  for (const item of jobAlbums(job)) {
    if (String(item.id) !== String(album.id)) continue;
    if ((item.streamingSource || "Deezer") !== (album.streamingSource || "Deezer")) continue;
    applyCachedLinks(item, {
      directLinks: result.directLinks,
      incomplete: result.incomplete,
      tidalQuality: result.tidalQuality,
      lookedUpServices: result.lookedUpServices,
      upc: result.upc,
    });
  }
}

function albumKey(album) {
  return `${album.streamingSource || "Deezer"}:${album.id}`;
}

// Store links load for New releases first, then Tracker differences, Unverified, and Excluded.
// Releases that have not been checked yet come before Excluded, since they may still be new.
function nextPendingAlbum(job, pending, started) {
  const views = resultViews(job);
  const rank = new Map();
  const assign = (albums, value) => {
    for (const album of albums) rank.set(albumKey(album), value);
  };
  assign(views.excluded, 4);
  assign(views.unverified, 2);
  assign(views.differences, 1);
  assign(views.results, 0);

  let chosen = -1;
  let chosenRank = Infinity;
  for (let index = 0; index < pending.length; index++) {
    if (started.has(index)) continue;
    const value = rank.get(albumKey(pending[index])) ?? 3;
    if (value < chosenRank) {
      chosen = index;
      chosenRank = value;
      if (value === 0) break;
    }
  }
  if (chosen < 0) return null;
  started.add(chosen);
  return pending[chosen];
}

export async function prefetchJobLinks(job, otherDiscoveryPending = () => false) {
  const albums = [...(job.candidates || [])];
  const seen = new Set();
  const pending = [];
  for (const album of albums) {
    const key = albumKey(album);
    if (seen.has(key)) continue;
    seen.add(key);
    pending.push(album);
  }

  const started = new Set();
  const enabled = await enabledLinkServices();
  async function worker() {
    while (started.size < pending.length) {
      if (job.controller?.signal.aborted) return;
      // A finished run leaves its remaining link lookups until a later discovery search is done.
      while (job.status !== "running" && job.status !== "queued" && otherDiscoveryPending()) {
        if (job.controller?.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      const album = nextPendingAlbum(job, pending, started);
      if (!album) return;
      try {
        const cached = await readCachedLinks(album);
        if (cached && cacheCoversEnabled(cached, enabled)) {
          storeOnJob(job, album, cached);
          continue;
        }
        if (!cached && hasCurrentLinks(album)) continue;
        const result = await findDirectLinks(album);
        storeOnJob(job, album, result);
        await updateRunAlbumLinks(job.id, album.id, result.directLinks, result.incomplete, result.tidalQuality, result.lookedUpServices, result.upc);
      } catch {
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => worker()));
}
