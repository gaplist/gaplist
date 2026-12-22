export function qbitConfigured(keys) {
  return Boolean(String(keys?.qbitUrl || "").trim() && String(keys?.qbitUser || "").trim() && String(keys?.qbitPassword || "").trim());
}

export function normalizeQbitUrl(value) {
  const text = String(value || "").trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Enter the qBittorrent WebUI address, starting with http:// or https://.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Enter the qBittorrent WebUI address, starting with http:// or https://.");
  }
  if (url.username || url.password) {
    throw new Error("Put the qBittorrent username and password in their own fields.");
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  url.search = "";
  return url.origin;
}

export function classifyQbitTorrent(torrent) {
  if (!torrent) return { status: "missing", label: "Not in client", zeroDownload: false };
  const progress = Number(torrent.progress);
  const state = String(torrent.state || "");
  if (progress >= 1 && state !== "error" && state !== "missingFiles") {
    return { status: "present", label: "Seeding, files present", zeroDownload: true };
  }
  return { status: "incomplete", label: "In client, incomplete", zeroDownload: false };
}

function retryableQbitError(error, status) {
  if (error?.name === "AbortError") return error;
  const code = Number(status ?? error?.status ?? error?.statusCode);
  if (code === 429) {
    const retryable = new Error("qBittorrent asked Gaplist to wait.");
    retryable.status = 429;
    return retryable;
  }
  const timedOut = error?.name === "TimeoutError"
    || error?.cause?.name === "TimeoutError"
    || /TIMEOUT/i.test(String(error?.cause?.code || ""))
    || /timed out|\btimeout\b/i.test(String(error?.message || ""));
  if (timedOut) {
    const retryable = new Error("qBittorrent timed out.");
    retryable.name = "TimeoutError";
    return retryable;
  }
  return null;
}

function cookieValue(response) {
  const raw = typeof response.headers?.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers?.get?.("set-cookie") || ""];
  for (const entry of raw) {
    const match = String(entry || "").match(/(?:^|,\s*)SID=([^;]+)/i);
    if (match) return match[1];
  }
  return "";
}

async function qbitLogin(settings, fetchImpl, signal) {
  const origin = normalizeQbitUrl(settings.qbitUrl);
  let login;
  try {
    login = await fetchImpl(new URL("/api/v2/auth/login", origin), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: settings.qbitUser, password: settings.qbitPassword }),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    const retryable = retryableQbitError(error);
    if (retryable) throw retryable;
    throw new Error("Could not reach qBittorrent.");
  }
  if (login.status === 429) throw retryableQbitError(null, 429);
  const loginText = await login.text();
  const sid = cookieValue(login);
  if (!login.ok || !/^ok\.?$/i.test(loginText.trim()) || !sid) {
    throw new Error("qBittorrent rejected the login.");
  }
  return { origin, sid };
}

async function qbitLogout(origin, sid, fetchImpl, signal) {
  await fetchImpl(new URL("/api/v2/auth/logout", origin), {
    method: "POST",
    headers: { Cookie: `SID=${sid}` },
    redirect: "manual",
    signal,
  }).catch(() => undefined);
}

export async function testQbit(settings, fetchImpl = fetch, signal) {
  const session = await qbitLogin(settings, fetchImpl, signal);
  await qbitLogout(session.origin, session.sid, fetchImpl, signal);
  return { ok: true };
}

export function redTorrentIdFromComment(comment) {
  const match = String(comment || "").match(/torrents\.php\?[^#\s"'<>]*torrentid=(\d+)/i);
  return match ? match[1] : "";
}

function redTaggedTorrent(torrent) {
  const category = String(torrent?.category || "");
  const tags = String(torrent?.tags || "");
  return /\bredacted\b|\bred\b/i.test(category) || /\bredacted\b|\bred\b/i.test(tags);
}

function qbitTorrentState(torrent) {
  return { progress: Number(torrent.progress), state: String(torrent.state || "") };
}

async function qbitProperties(session, hash, fetchImpl, signal) {
  const url = new URL("/api/v2/torrents/properties", session.origin);
  url.searchParams.set("hash", hash);
  const response = await fetchImpl(url, {
    headers: { Cookie: `SID=${session.sid}` },
    redirect: "manual",
    signal,
  });
  if (response.status === 429) throw retryableQbitError(null, 429);
  if (!response.ok) return null;
  return response.json();
}

export async function qbitTorrents(settings, fetchImpl = fetch, signal) {
  const session = await qbitLogin(settings, fetchImpl, signal);
  try {
    const response = await fetchImpl(new URL("/api/v2/torrents/info", session.origin), {
      headers: { Cookie: `SID=${session.sid}` },
      redirect: "manual",
      signal,
    });
    if (response.status === 429) throw retryableQbitError(null, 429);
    if (!response.ok) throw new Error("qBittorrent did not return its torrent list.");
    const list = await response.json();
    const byHash = new Map();
    const byRedId = new Map();
    for (const torrent of Array.isArray(list) ? list : []) {
      const hash = String(torrent?.hash || torrent?.infohash_v1 || "").trim().toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(hash)) continue;
      const state = qbitTorrentState(torrent);
      byHash.set(hash, state);
      let comment = torrent?.comment;
      if (!redTorrentIdFromComment(comment) && redTaggedTorrent(torrent)) {
        const properties = await qbitProperties(session, hash, fetchImpl, signal);
        if (properties?.comment) comment = properties.comment;
      }
      const redId = redTorrentIdFromComment(comment);
      if (redId) byRedId.set(redId, { ...state, hash });
    }
    byHash.byRedId = byRedId;
    return byHash;
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError" || error?.status === 429) throw error;
    if (error?.message === "qBittorrent did not return its torrent list.") throw error;
    const retryable = retryableQbitError(error);
    if (retryable) throw retryable;
    throw new Error("Could not reach qBittorrent.");
  } finally {
    await qbitLogout(session.origin, session.sid, fetchImpl, signal);
  }
}
