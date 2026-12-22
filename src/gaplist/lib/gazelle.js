import { decodeEntities, normalizeArtist } from "./match.js";

export const TRACKERS = {
  redacted: {
    id: "redacted",
    name: "Redacted",
    baseUrl: "https://redacted.sh",
    authorization: (key) => key,
    maxRequests: 10,
    windowMs: 10_500,
    minGapMs: 0,
    windowMarginMs: 0,
    scope: "API key access, 10 requests every 10.5 seconds",
  },
  orpheus: {
    id: "orpheus",
    name: "Orpheus",
    baseUrl: "https://orpheus.network",
    authorization: (key) => (key.toLowerCase().startsWith("token ") ? key : `token ${key}`),
    maxRequests: Infinity,
    windowMs: 10_000,
    minGapMs: 0,
    windowMarginMs: 0,
    creditBucket: true,
    scope: "endpoint costs and the remaining balance reported by Orpheus",
  },
  dic: {
    id: "dic",
    name: "DIC",
    baseUrl: "https://dicmusic.com",
    cookie: true,
    authorization: null,
    maxRequests: 4,
    windowMs: 10_000,
    minGapMs: 2_500,
    windowMarginMs: 250,
    scope: "session cookie access, kept within 5 requests every 10 seconds",
  },
};

export function dicSessionCookie(value) {
  let cookie = String(value || "").trim();
  cookie = cookie.replace(/^cookie:\s*/i, "");
  const named = cookie.match(/(?:^|;\s*)session=([^;]*)/i);
  if (named) cookie = named[1].trim();
  if ((cookie.startsWith('"') && cookie.endsWith('"')) || (cookie.startsWith("'") && cookie.endsWith("'"))) {
    cookie = cookie.slice(1, -1).trim();
  }
  if (/[\r\n;]/.test(cookie)) throw new Error("The DIC session cookie contains characters that are not allowed.");
  return cookie;
}

// Cookie editors can show the value decoded, with characters such as / + : =.
// Encode it the way a browser sends it, and leave an already encoded value as it is.
export function encodeSessionCookie(cookie) {
  let decoded = cookie;
  try {
    decoded = decodeURIComponent(cookie);
  } catch {
    decoded = cookie;
  }
  return encodeURIComponent(decoded);
}

function abortError() {
  const error = new Error("Discovery stopped.");
  error.name = "AbortError";
  return error;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class RateLimiter {
  constructor(tracker) {
    this.tracker = tracker;
    this.timestamps = [];
    this.queue = Promise.resolve();
    this.blockedUntil = 0;
    this.balance = null;
    this.resetAt = 0;
    this.creditGraceMs = 500;
    this.endpointCosts = null;
    this.endpointCostsAt = 0;
    this.endpointCostsLoading = null;
  }

  blockFor(ms) {
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + ms);
  }

  updateCredit(balance, resetAt, graceMs = 500) {
    if (!this.tracker.creditBucket) return;
    this.balance = balance;
    this.resetAt = resetAt;
    this.creditGraceMs = graceMs;
  }

  endpointCost(action) {
    if (!this.tracker.creditBucket || !action || action === "endpoint" || !this.endpointCosts) return null;
    const cost = this.endpointCosts[action];
    return Number.isFinite(cost) ? cost : null;
  }

  schedule(task, signal, action = null) {
    const run = async () => {
      const margin = this.tracker.windowMarginMs ?? 250;
      const cost = this.endpointCost(action);
      while (true) {
        if (signal?.aborted) throw abortError();
        const now = Date.now();
        this.timestamps = this.timestamps.filter((time) => now - time < this.tracker.windowMs + margin);

        let wait = this.blockedUntil - now;
        const last = this.timestamps[this.timestamps.length - 1];
        if (last !== undefined && this.tracker.minGapMs > 0) wait = Math.max(wait, last + this.tracker.minGapMs - now);
        if (this.timestamps.length >= this.tracker.maxRequests) {
          wait = Math.max(wait, this.timestamps[0] + this.tracker.windowMs + margin - now);
        }
        if (cost !== null && this.balance !== null && now < this.resetAt && this.balance < cost) {
          wait = Math.max(wait, this.resetAt - now + this.creditGraceMs);
        }
        if (wait <= 0) break;
        await sleep(wait, signal);
      }
      if (Number.isFinite(this.tracker.maxRequests)) this.timestamps.push(Date.now());
      if (cost !== null && this.balance !== null && Date.now() < this.resetAt) {
        this.balance = Math.max(this.balance - cost, 0);
      }
      return task();
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

const limiters = new Map();

export function limiterFor(trackerId) {
  if (!limiters.has(trackerId)) limiters.set(trackerId, new RateLimiter(TRACKERS[trackerId]));
  return limiters.get(trackerId);
}

export class GazelleError extends Error {
  constructor(message, { auth = false, status = 0, notFound = false } = {}) {
    super(message);
    this.name = "GazelleError";
    this.auth = auth;
    this.status = status;
    this.notFound = notFound;
  }
}

const caches = new Map();

function cacheFor(trackerId) {
  if (!caches.has(trackerId)) caches.set(trackerId, new Map());
  return caches.get(trackerId);
}

export class GazelleClient {
  constructor(trackerId, apiKey) {
    const tracker = TRACKERS[trackerId];
    if (!tracker) throw new Error(`Unknown tracker: ${trackerId}`);
    this.tracker = tracker;
    this.apiKey = String(apiKey || "").trim();
    this.limiter = limiterFor(trackerId);
    this.cache = cacheFor(trackerId);
  }

  groupUrl(groupId) {
    return `${this.tracker.baseUrl}/torrents.php?id=${encodeURIComponent(groupId)}`;
  }

  observeLimiterInfo(json) {
    if (!this.tracker.creditBucket) return;
    const info = json?.info;
    if (!info || typeof info !== "object" || !("balance" in info) || !("ttl" in info)) return;
    const balance = Number(info.balance);
    const ttl = Number(info.ttl);
    if (!Number.isFinite(balance) || !Number.isFinite(ttl)) return;
    this.limiter.updateCredit(Math.trunc(balance), Date.now() + ttl * 1000);
  }

  async loadEndpointCosts(signal) {
    if (!this.tracker.creditBucket) return;
    const limiter = this.limiter;
    if (limiter.endpointCosts && Date.now() - limiter.endpointCostsAt < 60 * 60 * 1000) return;
    if (limiter.endpointCostsLoading) return this.waitForEndpointCosts(limiter.endpointCostsLoading, signal);

    limiter.endpointCostsLoading = (async () => {
      const costs = {};
      try {
        const list = await this.request({ action: "endpoint" }, undefined, { loadingCosts: true });
        for (const entry of Array.isArray(list) ? list : []) {
          if (!entry || typeof entry !== "object") continue;
          const cost = Number.parseInt(entry.cost, 10);
          if (!Number.isFinite(cost)) continue;
          const endpoint = String(entry.endpoint || "");
          if (endpoint) costs[endpoint] = cost;
          for (const alias of Array.isArray(entry.alias) ? entry.alias : []) {
            const name = String(alias || "");
            if (name) costs[name] = cost;
          }
        }
      } catch (error) {
        if (error.name === "AbortError") throw error;
      }
      limiter.endpointCosts = costs;
      limiter.endpointCostsAt = Date.now();
    })();
    const loading = limiter.endpointCostsLoading;
    loading.finally(() => {
      if (limiter.endpointCostsLoading === loading) limiter.endpointCostsLoading = null;
    }).catch(() => {});
    return this.waitForEndpointCosts(loading, signal);
  }

  waitForEndpointCosts(loading, signal) {
    if (!signal) return loading;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      loading.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async request(params, signal, { allowNotFound = false, loadingCosts = false } = {}) {
    if (!this.apiKey) {
      throw new GazelleError(
        this.tracker.cookie
          ? `Add the ${this.tracker.name} session cookie on the Settings page.`
          : `Add an API key for ${this.tracker.name} on the Settings page.`,
        { auth: true },
      );
    }

    if (!loadingCosts) await this.loadEndpointCosts(signal);

    let attempt = 0;
    while (true) {
      if (signal?.aborted) throw abortError();

      const url = new URL("/ajax.php", this.tracker.baseUrl);
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
      }

      let response;
      let responseBody = "";
      let responseJson = null;
      const headers = {
        Accept: "application/json",
        "User-Agent": "gaplist/1.0",
      };
      if (this.tracker.cookie) headers.Cookie = `session=${encodeSessionCookie(dicSessionCookie(this.apiKey))}`;
      else headers.Authorization = this.tracker.authorization(this.apiKey);
      try {
        // Read the body before the limiter releases the next request, so the
        // balance returned by this response applies to the request after it.
        const received = await this.limiter.schedule(
          async () => {
            const result = await fetch(url, {
              signal,
              headers,
              redirect: "manual",
            });
            const body = await result.text();
            let parsed = null;
            try {
              parsed = JSON.parse(body);
            } catch {
              parsed = null;
            }
            if (parsed) this.observeLimiterInfo(parsed);

            const limited =
              result.status === 429 || /rate limit|too many requests/i.test(String(parsed?.error || ""));
            if (limited && (this.tracker.id === "redacted" || this.tracker.creditBucket)) {
              const retryHeader = result.headers.get("retry-after");
              let retryAfter = Number(retryHeader);
              if (retryHeader && !Number.isFinite(retryAfter)) {
                const retryDate = Date.parse(retryHeader);
                if (Number.isFinite(retryDate)) retryAfter = Math.ceil((retryDate - Date.now()) / 1000);
              }
              let waitSeconds = 10.5 * 2 ** attempt;
              if (Number.isFinite(retryAfter) && retryAfter > 0) waitSeconds = Math.max(retryAfter, 1);
              // The retry already waits for this backoff before the credits are checked again.
              this.limiter.updateCredit(0, Date.now() + waitSeconds * 1000, 0);
              this.limiter.blockFor(waitSeconds * 1000);
            }
            return { response: result, text: body, json: parsed };
          },
          signal,
          params.action,
        );
        response = received.response;
        responseBody = received.text;
        responseJson = received.json;
      } catch (error) {
        if (error.name === "AbortError") throw error;
        if (attempt < 2) {
          attempt += 1;
          await sleep(3000, signal);
          continue;
        }
        throw new GazelleError(`Could not reach ${this.tracker.name}: ${error.message}`);
      }

      const text = responseBody;
      const json = responseJson;

      const errorText = String(json?.error || "");

      if (response.status === 429 || /rate limit|too many requests/i.test(errorText)) {
        const retryHeader = response.headers.get("retry-after");
        let retryAfter = Number(retryHeader);
        if (retryHeader && !Number.isFinite(retryAfter)) {
          const retryDate = Date.parse(retryHeader);
          if (Number.isFinite(retryDate)) retryAfter = Math.ceil((retryDate - Date.now()) / 1000);
        }
        const ttl = Number(json?.info?.ttl);
        if (this.tracker.id !== "redacted" && !this.tracker.creditBucket) {
          let waitSeconds = 10;
          if (Number.isFinite(retryAfter) && retryAfter > 0) waitSeconds = retryAfter;
          else if (Number.isFinite(ttl) && ttl > 0) waitSeconds = Math.min(ttl, 60);
          this.limiter.blockFor(waitSeconds * 1000 + 250);
        }
        const retryLimit = this.tracker.id === "redacted" || this.tracker.creditBucket ? 3 : 4;
        if (attempt < retryLimit) {
          attempt += 1;
          continue;
        }
        throw new GazelleError(`${this.tracker.name} rate limit was exceeded.`, { status: response.status });
      }

      if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
        throw new GazelleError(
          this.tracker.cookie
            ? `${this.tracker.name} rejected the session cookie. Copy a current session cookie from the site.`
            : `${this.tracker.name} rejected the API key.`,
          { auth: true, status: response.status },
        );
      }

      if (/credential|invalid token|api key|unauthori[sz]ed|not logged in|login/i.test(errorText)) {
        throw new GazelleError(`${this.tracker.name} rejected the ${this.tracker.cookie ? "session cookie" : "API key"}${errorText ? `: ${errorText}` : "."}`, {
          auth: true,
          status: response.status,
        });
      }

      if (!json) {
        throw new GazelleError(
          `${this.tracker.name} returned a page instead of API data (HTTP ${response.status}). Check the ${this.tracker.cookie ? "session cookie" : "API key"}.`,
          { auth: /login/i.test(text), status: response.status },
        );
      }

      if (json.status !== "success") {
        if (allowNotFound && /not found|bad parameters|does not exist|no artist|bad artistname/i.test(errorText)) {
          throw new GazelleError(`${this.tracker.name}: ${errorText}`, { notFound: true, status: response.status });
        }
        if (attempt < 2 && response.status >= 500) {
          attempt += 1;
          await sleep(3000, signal);
          continue;
        }
        throw new GazelleError(`${this.tracker.name}: ${errorText || "request failed"}.`, { status: response.status });
      }

      return json.response;
    }
  }

  async test(signal) {
    const response = await this.request({ action: "index" }, signal);
    return {
      ok: true,
      username: typeof response?.username === "string" ? response.username : null,
      tracker: this.tracker.name,
    };
  }

  async cached(key, loader) {
    const entry = this.cache.get(key);
    if (entry && Date.now() - entry.time < 6 * 60 * 60 * 1000) return entry.value;
    const pending = loader();
    this.cache.set(key, { time: Date.now(), value: pending });
    try {
      const value = await pending;
      this.cache.set(key, { time: Date.now(), value });
      return value;
    } catch (error) {
      this.cache.delete(key);
      throw error;
    }
  }

  withUrls(groups) {
    for (const group of groups) {
      if (group.groupId) group.url = this.groupUrl(group.groupId);
    }
    return groups;
  }

  numericGroupId(item) {
    const value = item?.groupId ?? item?.groupid;
    if (value === undefined || value === null || String(value).trim() === "") return null;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }

  torrentList(item) {
    if (Array.isArray(item?.torrent)) return item.torrent;
    if (Array.isArray(item?.torrents)) return item.torrents;
    return null;
  }

  torrentsOf(item) {
    const torrents = this.torrentList(item);
    if (!torrents) return null;
    const groupId = this.numericGroupId(item);
    return torrents.map((torrent) => ({
      media: String(torrent?.media || "").trim(),
      format: String(torrent?.format || "").trim(),
      encoding: String(torrent?.encoding || "").trim(),
      remasterYear: torrent?.remasterYear ?? null,
      remasterRecordLabel: String(torrent?.remasterRecordLabel || "").trim(),
      remasterCatalogueNumber: String(torrent?.remasterCatalogueNumber || "").trim(),
      ...(torrent?.description ? { description: String(torrent.description) } : {}),
      ...(torrent?.fileList ? { fileList: String(torrent.fileList) } : {}),
      groupId,
    }));
  }

  formatsOf(item) {
    const torrents = this.torrentList(item);
    if (!torrents) return null;
    return [...new Set(torrents.map((torrent) => {
      const format = String(torrent?.format || "").trim().toUpperCase();
      const encoding = String(torrent?.encoding || "").trim();
      // Show the MP3 encoding, such as V0 (VBR) or 320, alongside the format.
      if (format === "MP3" && encoding && !/^mp3$/i.test(encoding)) return `MP3 ${encoding}`;
      return format;
    }).filter(Boolean))];
  }

  editionsOf(item) {
    const torrents = Array.isArray(item?.torrent) ? item.torrent : Array.isArray(item?.torrents) ? item.torrents : [];
    return torrents.map((torrent) => {
      const edition = {
        label: String(torrent?.remasterRecordLabel || item?.recordLabel || "").trim(),
        media: String(torrent?.media || "").trim(),
        catalogueNumber: String(torrent?.remasterCatalogueNumber || item?.catalogueNumber || "").trim(),
        upc: String(torrent?.upc || torrent?.remasterUpc || "").trim(),
        year: torrent?.remasterYear || item?.groupYear || null,
      };
      const fileCount = Number(torrent?.fileCount);
      const size = Number(torrent?.size);
      if (Number.isInteger(fileCount) && fileCount > 0) edition.fileCount = fileCount;
      if (Number.isFinite(size) && size > 0) edition.size = size;
      return edition;
    });
  }

  parseBrowse(response) {
    const results = Array.isArray(response?.results) ? response.results : [];
    return results
      .map((item) => {
        const torrentArtists = [];
        for (const torrent of Array.isArray(item.torrents) ? item.torrents : []) {
          for (const artist of Array.isArray(torrent.artists) ? torrent.artists : []) {
            if (artist?.name) torrentArtists.push(String(artist.name));
          }
        }
        return {
          groupId: this.numericGroupId(item),
          title: decodeEntities(String(item.groupName ?? item.groupname ?? "").trim()),
          artist: decodeEntities(String(item.artist ?? "").trim()),
          artists: [...new Set([decodeEntities(String(item.artist ?? "").trim()), ...torrentArtists.map((name) => decodeEntities(name))].filter(Boolean))],
          year: item.groupYear ?? null,
          releaseType: item.releaseType ?? null,
          formats: this.formatsOf(item),
          torrents: this.torrentsOf(item),
          editions: this.editionsOf(item),
        };
      })
      .filter((group) => group.title);
  }

  parseArtist(response) {
    const artistName = decodeEntities(String(response?.name ?? "").trim());
    const groups = Array.isArray(response?.torrentgroup) ? response.torrentgroup : [];
    return groups
      .map((item) => {
        const names = [artistName];
        for (const artist of Array.isArray(item.artists) ? item.artists : []) {
          if (artist?.name) names.push(String(artist.name));
        }
        if (item.extendedArtists && typeof item.extendedArtists === "object") {
          for (const list of Object.values(item.extendedArtists)) {
            for (const artist of Array.isArray(list) ? list : []) {
              if (artist?.name) names.push(String(artist.name));
            }
          }
        }
        return {
          groupId: this.numericGroupId(item),
          title: decodeEntities(String(item.groupName ?? "").trim()),
          artist: artistName,
          artists: [...new Set(names.map((name) => decodeEntities(name)).filter(Boolean))],
          year: item.groupYear ?? null,
          releaseType: item.releaseType ?? null,
          formats: this.formatsOf(item),
          torrents: this.torrentsOf(item),
          editions: this.editionsOf(item),
        };
      })
      .filter((group) => group.title);
  }

  requestsSearch(search, signal) {
    const key = `requests:${String(search || "").trim().toLowerCase()}`;
    return this.cached(key, () => this.request({
      action: "requests",
      search,
      show_filled: "false",
    }, signal));
  }

  artistReleases(artistName, signal) {
    const key = `artist:${normalizeArtist(artistName)}`;
    return this.cached(key, async () => {
      try {
        const response = await this.request({ action: "artist", artistname: artistName }, signal, {
          allowNotFound: true,
        });
        return {
          found: true,
          name: response?.name || artistName,
          groups: this.withUrls(this.parseArtist(response)),
        };
      } catch (error) {
        if (error.notFound) return { found: false, name: artistName, groups: [] };
        throw error;
      }
    });
  }

  browse(params, signal, maxPages = 2) {
    const key = `browse:${JSON.stringify(params)}:${maxPages}`;
    return this.cached(key, async () => {
      const groups = [];
      let page = 1;
      let pages = 1;
      do {
        const response = await this.request({ action: "browse", ...params, page }, signal);
        groups.push(...this.parseBrowse(response));
        pages = Number(response?.pages || 1);
        page += 1;
      } while (page <= pages && page <= maxPages);
      const result = this.withUrls(groups);
      Object.defineProperty(result, "incomplete", { value: pages > maxPages, enumerable: false });
      return result;
    });
  }
}
