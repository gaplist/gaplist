const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createThrottle({ minGapMs = 0, maxRequests = Infinity, windowMs = 60_000 } = {}) {
  let queue = Promise.resolve();
  let last = 0;
  let timestamps = [];
  let pausedUntil = 0;

  function schedule(task) {
    const run = async () => {
      while (true) {
        const now = Date.now();
        timestamps = timestamps.filter((time) => now - time < windowMs);
        let wait = Math.max(pausedUntil - now, last + minGapMs - now);
        if (timestamps.length >= maxRequests) {
          wait = Math.max(wait, timestamps[0] + windowMs - now);
        }
        if (wait <= 0) break;
        await sleep(wait);
      }
      last = Date.now();
      timestamps.push(last);
      return task();
    };
    const result = queue.then(run, run);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function pauseFor(ms) {
    pausedUntil = Math.max(pausedUntil, Date.now() + Math.max(0, ms));
  }

  return { schedule, pauseFor };
}

export function retryAfterMs(response, fallbackMs) {
  const header = response.headers.get("retry-after");
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : fallbackMs;
}

export const deezerThrottle = createThrottle({ minGapMs: 130, maxRequests: 40, windowMs: 5_000 });

export const itunesThrottle = createThrottle({ minGapMs: 3_200, maxRequests: 18, windowMs: 60_000 });

export const discogsThrottle = createThrottle({ minGapMs: 1_250, maxRequests: 50, windowMs: 60_000 });

export const DISCOGS_USER_AGENT = "Gaplist/1.0 +http://127.0.0.1:3847";
export const CLIENT_USER_AGENT = "Gaplist/1.0 (http://127.0.0.1:3847)";
