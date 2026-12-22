import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-queue-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const {
  OPEN_LIMIT,
  RECHECK_LIMIT,
  startTranscodeScan,
  waitForTranscodeScan,
  resumeTranscodeScan,
  getTranscodeScan,
  resetTranscodeState,
  cancelTranscodeScan,
  resetTranscodeChecks,
} = await import("../src/gaplist/lib/transcode.js");

const DAY = 24 * 60 * 60 * 1000;

function hooks(client) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
  };
}

function twentyFour(groupId, torrentId, name = `Album ${groupId}`) {
  return {
    group: {
      id: groupId,
      name,
      year: 2020,
      recordLabel: "Sample",
      catalogueNumber: `SP-${groupId}`,
      musicInfo: { artists: [{ name: "Sample Artist" }] },
      comments: "ok",
    },
    torrents: [{
      id: torrentId,
      media: "CD",
      format: "FLAC",
      encoding: "24bit Lossless",
      remasterYear: 2020,
      remasterTitle: "",
      remasterRecordLabel: "Sample",
      remasterCatalogueNumber: `SP-${groupId}`,
      description: "96 kHz",
      filePath: "Album",
      fileList: "01 Track.flac{{{1000}}}",
    }],
  };
}

function sixteen(groupId, torrentId) {
  const entry = twentyFour(groupId, torrentId);
  entry.torrents.push({
    ...entry.torrents[0],
    id: torrentId + 1,
    encoding: "Lossless",
    description: "16-bit",
  });
  return entry;
}

class RedactedFixture {
  constructor({ seeding = [], groups = {} } = {}) {
    this.seeding = seeding;
    this.groups = groups;
    this.calls = [];
    this.holdGroup = null;
    this.releaseHold = null;
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params, signal) {
    this.calls.push({ ...params });
    if (!["index", "user_torrents", "torrentgroup", "browse", "requests", "comments"].includes(params.action)) {
      throw new Error(`Unexpected action ${params.action}`);
    }
    if (params.action === "comments") return { comments: [] };
    if (params.action === "index") return { id: 7 };
    if (params.action === "user_torrents") return { seeding: this.seeding, total: this.seeding.length };
    if (params.action === "browse") return { results: [] };
    if (params.action === "requests") return { results: [] };
    if (this.holdGroup && String(params.id) === String(this.holdGroup)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("Transcode search stopped."), { name: "AbortError" }));
        }, { once: true });
      });
    }
    const found = this.groups[String(params.id)];
    if (!found) throw new Error(`No group ${params.id}`);
    return found;
  }
}

async function clearData() {
  resetTranscodeState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
}

async function writeCache(groups) {
  await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
  await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
    groups,
    uploads: {},
    seedingOffset: 0,
  }));
}

function cacheOpen(groupId, torrentId, checkedAt) {
  const entry = twentyFour(groupId, torrentId);
  return {
    complete: true,
    seenTorrentIds: [String(torrentId)],
    sixteenBitIds: [],
    checkedAt,
    opportunities: [{
      groupId,
      torrentId,
      artist: "Sample Artist",
      title: entry.group.name,
      year: 2020,
      media: "CD",
      sampleRateText: "96 kHz, converts to 48 kHz",
      targetText: "16-bit at 48 kHz",
      url: `https://redacted.sh/torrents.php?id=${groupId}&torrentid=${torrentId}`,
      warnings: [],
      openRequests: [],
    }],
  };
}

function cacheRecheck(groupId, torrentId, checkedAt) {
  return {
    complete: true,
    seenTorrentIds: [String(torrentId)],
    sixteenBitIds: [String(torrentId)],
    checkedAt,
    opportunities: [],
  };
}

function groupCalls(client) {
  return client.calls.filter((call) => call.action === "torrentgroup").map((call) => String(call.id));
}

async function waitFor(predicate, message) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

describe("transcode queue limits", { concurrency: false }, () => {
  test("the form and leftover rows use the new wording", async () => {
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(html, /New groups to look at/);
    assert.equal(html.includes("New groups this run"), false);
    assert.match(js, /from an earlier run/);
    assert.equal(RECHECK_LIMIT, 10);
    assert.equal(OPEN_LIMIT, 20);
    assert.match(html, /max="1000"/);
    assert.match(html, /Run in background/);
    assert.match(html, /Redacted calls this run/);
    assert.match(html, /id="transcode-calls"[^>]*min="50"[^>]*value="2000"/);
  });

  test("New groups to look at can be 1000", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: twentyFour(1, 101, "Only Twenty Four") },
    });
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 1000, background: true }, hooks(client));
    assert.equal(started.maxGroups, 1000);
    assert.equal(started.background, true);
    const over = await waitForTranscodeScan(started.id);
    assert.equal(over.status, "done");
    const clamped = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5000 }, hooks(client));
    assert.equal(clamped.maxGroups, 1000);
    await waitForTranscodeScan(clamped.id);
  });

  test("browse keeps paging until the new-group limit is reached", async () => {
    await clearData();
    const pageOne = Array.from({ length: 50 }, (_, index) => ({ groupId: index + 1, groupName: `Album ${index + 1}` }));
    const pageTwo = Array.from({ length: 10 }, (_, index) => ({ groupId: index + 51, groupName: `Album ${index + 51}` }));
    const groups = {};
    for (let id = 1; id <= 60; id += 1) groups[String(id)] = twentyFour(id, 1000 + id, `Album ${id}`);
    const client = new RedactedFixture({ groups });
    client.request = async (params) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        const page = Number(params.page) || 1;
        if (params.order_by === "time" && page === 1) return { results: pageOne, pages: 2, currentPage: 1 };
        if (params.order_by === "time" && page === 2) return { results: pageTwo, pages: 2, currentPage: 2 };
        return { results: [], pages: 1, currentPage: page };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "torrentgroup") return groups[String(params.id)];
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 55 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.counts.new, 55);
    assert.equal(client.calls.some((call) => call.action === "browse" && call.order_by === "time" && Number(call.page) === 2), true);
  });

  test("a job capped at 50 calls resumes and makes more calls", async () => {
    await clearData();
    const groups = {};
    const seeding = [];
    for (let id = 1; id <= 80; id += 1) {
      seeding.push({ groupId: id, torrentId: 1000 + id, format: "FLAC", encoding: "24bit Lossless" });
      groups[String(id)] = twentyFour(id, 1000 + id, `Album ${id}`);
    }
    const client = new RedactedFixture({ seeding, groups });
    const paused = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 80, maxApiCalls: 50 }, hooks(client))).id);
    assert.equal(paused.status, "interrupted");
    assert.equal(paused.apiCalls, 50);
    assert.equal(paused.apiCallsTotal, 50);
    const callsBefore = client.calls.length;
    const checkedBefore = paused.checked;
    const resumed = await waitForTranscodeScan((await resumeTranscodeScan(paused.id, hooks(client))).id);
    assert.equal(client.calls.length > callsBefore, true);
    assert.equal(resumed.apiCallsTotal > 50, true);
    assert.equal(resumed.checked > checkedBefore || resumed.status === "done", true);
    assert.equal(resumed.status === "interrupted" && resumed.apiCalls === 50 && resumed.checked === checkedBefore, false);
  });

  test("newest browse starts at page 1 and stops after 5 cached pages", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    const groups = {};
    for (let id = 1; id <= 300; id += 1) {
      groups[String(id)] = { complete: true, opportunities: [], seenTorrentIds: [String(1000 + id)], sixteenBitIds: [String(1000 + id)], checkedAt: Date.now() };
    }
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups,
      uploads: {},
      skips: {},
      browsePage: 9,
      seedingOffset: 0,
    }));
    const client = new RedactedFixture({ groups: {} });
    client.request = async (params) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        const page = Number(params.page) || 1;
        if (params.order_by === "time") {
          const start = (page - 1) * 50 + 1;
          return {
            results: Array.from({ length: 50 }, (_, index) => ({ groupId: start + index, groupName: `Album ${start + index}` })),
            pages: 20,
            currentPage: page,
          };
        }
        return { results: [], pages: 1, currentPage: page };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 40 }, hooks(client))).id);
    assert.equal(done.status, "done");
    const newestPages = client.calls.filter((call) => call.action === "browse" && call.order_by === "time").map((call) => Number(call.page) || 1);
    assert.deepEqual(newestPages, [1, 2, 3, 4, 5]);
    assert.equal(client.calls.some((call) => call.action === "browse" && call.order_by === "random"), true);
  });

  test("resume continues newest browse at the saved page", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    const cached = {};
    for (let id = 1; id <= 4000; id += 1) {
      cached[String(id)] = { complete: true, opportunities: [], seenTorrentIds: [String(id)], sixteenBitIds: [String(id)], checkedAt: Date.now() };
    }
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: cached,
      uploads: {},
      skips: {},
      seedingOffset: 0,
    }));
    const live = {};
    for (let page = 1; page <= 80; page += 1) live[String(10000 + page)] = twentyFour(10000 + page, 20000 + page, `Album ${page}`);
    const client = new RedactedFixture({ groups: live });
    client.request = async (params) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        const page = Number(params.page) || 1;
        if (params.order_by === "time") {
          const start = (page - 1) * 50 + 1;
          return {
            results: Array.from({ length: 50 }, (_, index) => ({
              groupId: index === 0 ? 10000 + page : start + index,
              groupName: `Album ${page}-${index}`,
            })),
            pages: 80,
            currentPage: page,
          };
        }
        return { results: [], pages: 1, currentPage: page };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "torrentgroup") return live[String(params.id)];
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const paused = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 1000, maxApiCalls: 50 }, hooks(client))).id);
    assert.equal(paused.status, "interrupted");
    assert.equal(paused.listing.newest, false);
    const resumeFrom = paused.listing.browsePage;
    assert.equal(resumeFrom > 1, true);
    client.calls.length = 0;
    const resumed = await waitForTranscodeScan((await resumeTranscodeScan(paused.id, hooks(client))).id);
    const resumedNewest = client.calls.filter((call) => call.action === "browse" && call.order_by === "time").map((call) => Number(call.page) || 1);
    assert.equal(resumedNewest[0], resumeFrom);
    assert.equal(resumed.apiCallsTotal > 50, true);
  });

  test("maxGroups limits new groups, and rechecks stay at 10 oldest stale groups", async () => {
    await clearData();
    const now = Date.now();
    const groups = {};
    const seeding = [];
    const cache = {};
    for (let index = 0; index < 50; index += 1) {
      const groupId = 1000 + index;
      const torrentId = 10000 + index;
      groups[String(groupId)] = twentyFour(groupId, torrentId);
      seeding.push({ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" });
    }
    for (let index = 0; index < 30; index += 1) {
      const groupId = 2000 + index;
      const torrentId = 20000 + index;
      groups[String(groupId)] = sixteen(groupId, torrentId);
      seeding.push({ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" });
      cache[String(groupId)] = cacheRecheck(groupId, torrentId, now - (20 + index) * DAY);
    }
    for (let index = 0; index < 30; index += 1) {
      const groupId = 3000 + index;
      const torrentId = 30000 + index;
      groups[String(groupId)] = sixteen(groupId, torrentId);
      seeding.push({ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" });
      cache[String(groupId)] = cacheRecheck(groupId, torrentId, now - 2 * DAY);
    }
    await writeCache(cache);
    const client = new RedactedFixture({ seeding, groups });
    const done = await waitForTranscodeScan((await startTranscodeScan({
      sources: ["seeding"],
      maxGroups: 50,
      maxApiCalls: 2000,
    }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.total, 60);
    assert.deepEqual(done.counts, { new: 50, open: 0, recheck: 10 });
    const checked = groupCalls(client);
    assert.equal(checked.length, 60);
    assert.equal(checked.filter((id) => Number(id) >= 2000 && Number(id) < 3000).length, 10);
    assert.equal(checked.filter((id) => Number(id) >= 3000).length, 0);
    assert.deepEqual(checked.filter((id) => Number(id) >= 2000 && Number(id) < 3000).sort(), [
      "2020", "2021", "2022", "2023", "2024", "2025", "2026", "2027", "2028", "2029",
    ]);
  });

  test("a group checked 3 days ago is not rechecked", async () => {
    await clearData();
    const groupId = 8;
    const torrentId = 801;
    await writeCache({
      8: cacheRecheck(groupId, torrentId, Date.now() - 3 * DAY),
    });
    const client = new RedactedFixture({
      seeding: [{ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 8: sixteen(groupId, torrentId) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.counts, { new: 0, open: 0, recheck: 0 });
    assert.equal(groupCalls(client).length, 0);
    assert.equal(done.skippedCached, 1);
  });

  test("open items re-verify the 20 oldest, and the rest stay from cache", async () => {
    await clearData();
    const now = Date.now();
    const groups = {};
    const cache = {};
    for (let index = 0; index < 25; index += 1) {
      const groupId = 4000 + index;
      const torrentId = 40000 + index;
      groups[String(groupId)] = twentyFour(groupId, torrentId);
      cache[String(groupId)] = cacheOpen(groupId, torrentId, now - (25 - index) * DAY);
    }
    await writeCache(cache);
    const client = new RedactedFixture({ seeding: [], groups });
    const done = await waitForTranscodeScan((await startTranscodeScan({
      sources: ["seeding"],
      maxGroups: 5,
      maxApiCalls: 2000,
    }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.counts, { new: 0, open: 20, recheck: 0 });
    assert.equal(done.total, 20);
    const checked = groupCalls(client);
    assert.equal(checked.length, 20);
    assert.deepEqual(checked.sort(), Array.from({ length: 20 }, (_, index) => String(4000 + index)));
    const leftover = done.opportunities.filter((item) => item.fromEarlierRun);
    assert.equal(leftover.length, 5);
    assert.deepEqual(leftover.map((item) => String(item.groupId)).sort(), ["4020", "4021", "4022", "4023", "4024"]);
    assert.equal(done.opportunities.filter((item) => !item.fromEarlierRun).length, 20);
  });

  test("the breakdown and progress line count new, open, and recheck separately", async () => {
    await clearData();
    const now = Date.now();
    const groups = {
      1: twentyFour(1, 101, "New One"),
      2: twentyFour(2, 201, "Open One"),
      3: sixteen(3, 301),
    };
    await writeCache({
      2: cacheOpen(2, 201, now - 2 * DAY),
      3: cacheRecheck(3, 301, now - 20 * DAY),
    });
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups,
    });
    client.holdGroup = 2;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    await waitFor(async () => {
      const scan = await getTranscodeScan(started.id);
      return scan?.message === "Checking 3 groups: 1 new, 1 open from earlier runs, 1 rechecks." && client.releaseHold;
    }, "The search did not show the queue breakdown.");
    const before = await getTranscodeScan(started.id);
    assert.equal(before.total, 3);
    assert.deepEqual(before.counts, { new: 1, open: 1, recheck: 1 });
    client.holdGroup = 1;
    const releaseOpen = client.releaseHold;
    client.releaseHold = null;
    releaseOpen();
    await waitFor(async () => {
      const scan = await getTranscodeScan(started.id);
      return /Checked \d of 3 \(new \d\/1, open \d\/1, rechecks \d\/1\)/.test(scan?.message || "") && client.releaseHold;
    }, "The search did not show the per-kind progress line.");
    const mid = await getTranscodeScan(started.id);
    assert.match(mid.message, /^Checked \d of 3 \(new \d\/1, open \d\/1, rechecks \d\/1\)$/);
    client.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.total, 3);
    assert.deepEqual(done.counts, { new: 1, open: 1, recheck: 1 });
  });

  test("browse shows the first opportunity before page 31 is listed", async () => {
    await clearData();
    const groups = {};
    const client = new RedactedFixture({ groups });
    client.holdPage = 31;
    client.request = async (params, signal) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        const page = Number(params.page) || 1;
        if (params.order_by === "time" && client.holdPage === page) {
          await new Promise((resolve, reject) => {
            client.releaseHold = resolve;
            signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("Transcode search stopped."), { name: "AbortError" }));
            }, { once: true });
          });
        }
        if (params.order_by !== "time" || page > 100) return { results: [], pages: 100, currentPage: page };
        const start = (page - 1) * 50 + 1;
        return {
          results: Array.from({ length: 50 }, (_, index) => browseRow(start + index, (start + index) % 30 !== 0)),
          pages: 100,
          currentPage: page,
        };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "torrentgroup") return groups[String(params.id)] || twentyFour(Number(params.id), Number(params.id) * 10, `Album ${params.id}`);
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const started = await startTranscodeScan({ sources: ["browse"], maxGroups: 200, maxApiCalls: 2000 }, hooks(client));
    await waitFor(async () => {
      const scan = await getTranscodeScan(started.id);
      return Boolean(client.releaseHold) && (scan?.opportunities || []).length > 0;
    }, "The first browse opportunity did not appear before page 31.");
    const mid = await getTranscodeScan(started.id);
    assert.equal(mid.opportunities.length > 0, true);
    assert.equal(client.calls.some((call) => call.action === "browse" && Number(call.page) === 31), true);
    assert.equal(client.calls.findIndex((call) => call.action === "torrentgroup") < client.calls.findIndex((call) => call.action === "browse" && Number(call.page) === 31), true);
    client.holdPage = null;
    client.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.opportunities.length > 0, true);
  });

  test("40 browse pages with nothing new end that order", async () => {
    await clearData();
    const client = new RedactedFixture({ groups: {} });
    client.request = async (params) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        const page = Number(params.page) || 1;
        if (params.order_by !== "time") return { results: [], pages: 1, currentPage: page };
        const start = (page - 1) * 50 + 1;
        return {
          results: Array.from({ length: 50 }, (_, index) => browseRow(start + index, true)),
          pages: 80,
          currentPage: page,
        };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 40 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.notes.includes("Browse (newest) stopped: 40 pages in a row had nothing new"), true);
    assert.equal(done.notes.includes("Most 24-bit WEB already has a 16-bit. Try Media = Vinyl or SACD for more opportunities."), true);
    const newestPages = client.calls.filter((call) => call.action === "browse" && call.order_by === "time").map((call) => Number(call.page) || 1);
    assert.equal(newestPages.at(-1), 40);
    assert.equal(client.calls.some((call) => call.action === "browse" && call.order_by === "random"), true);
  });

  test("browse counters add up and the page shows the new labels", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: {
        1: { complete: true, opportunities: [], seenTorrentIds: ["10"], sixteenBitIds: ["10"], checkedAt: Date.now() },
        2: { complete: true, opportunities: [], seenTorrentIds: ["20"], sixteenBitIds: ["20"], checkedAt: Date.now() },
      },
      uploads: {},
      skips: {},
      seedingOffset: 0,
    }));
    const groups = {
      3: twentyFour(3, 30, "Album 3"),
      4: twentyFour(4, 40, "Album 4"),
    };
    const client = new RedactedFixture({ groups });
    client.request = async (params) => {
      client.calls.push({ ...params });
      if (params.action === "browse") {
        if (params.order_by !== "time") return { results: [], pages: 1, currentPage: 1 };
        return {
          results: [
            browseRow(1, true),
            browseRow(2, true),
            browseRow(5, true),
            browseRow(6, true),
            browseRow(3, false),
            browseRow(4, false),
          ],
          pages: 1,
          currentPage: 1,
        };
      }
      if (params.action === "index") return { id: 7 };
      if (params.action === "torrentgroup") return groups[String(params.id)];
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 10 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.browseGroupsSeen, 6);
    assert.equal(done.skippedCached, 2);
    assert.equal(done.decidedFromBrowse, 2);
    assert.equal(done.browseNewFound, 2);
    assert.equal(done.skippedCached + done.decidedFromBrowse + done.browseNewFound, done.browseGroupsSeen);
    assert.equal(done.opportunities.length, 2);
    assert.match(done.browseProgress, /^browse page 1 · groups seen 6 · new 2 \(hit rate 33\.3%\) · calls \d+$/);
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(js, /decided from browse \(already have a 16-bit\)/);
    assert.match(js, /checked in earlier runs/);
    assert.match(js, /browseProgress/);
  });

  test("stopped unchecked groups are carried into the next run first", async () => {
    await clearData();
    const groups = {
      1: twentyFour(1, 101, "Album 1"),
      2: twentyFour(2, 201, "Album 2"),
      3: twentyFour(3, 301, "Album 3"),
    };
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups,
    });
    client.holdGroup = 2;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    await waitFor(async () => Boolean(client.releaseHold), "The search did not reach the second group.");
    cancelTranscodeScan(started.id);
    client.releaseHold();
    const stopped = await waitForTranscodeScan(started.id);
    assert.equal(stopped.status, "cancelled");
    const pendingCache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(Object.keys(pendingCache.pending).sort(), ["2", "3"]);
    assert.equal(pendingCache.pending["2"].kind, "new");
    assert.equal(pendingCache.groups["1"].complete, true);

    client.holdGroup = 2;
    client.releaseHold = null;
    client.calls.length = 0;
    const next = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    await waitFor(async () => {
      const scan = await getTranscodeScan(next.id);
      return Boolean(client.releaseHold) && scan?.carriedOver === 2;
    }, "The next run did not carry over the unchecked groups.");
    const mid = await getTranscodeScan(next.id);
    assert.equal(mid.carriedOver, 2);
    assert.match(`${mid.message} ${mid.carriedOver} groups carried over from an earlier run`, /2 groups carried over from an earlier run/);
    const firstChecks = client.calls.filter((call) => call.action === "torrentgroup").map((call) => String(call.id));
    assert.deepEqual(firstChecks.slice(0, 1), ["2"]);
    client.holdGroup = null;
    client.releaseHold();
    const done = await waitForTranscodeScan(next.id);
    assert.equal(done.status, "done");
    assert.equal(done.carriedOver, 2);
    const after = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(after.pending, {});
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(js, /groups carried over from an earlier run/);
  });

  test("reset checked groups leaves carried-over pending groups", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: { 1: { complete: true, opportunities: [], seenTorrentIds: ["101"], sixteenBitIds: [] } },
      uploads: {},
      skips: {},
      pending: {
        9: { scope: "any", seedingTorrentIds: [], kind: "new", queuedAt: 1 },
      },
      seedingOffset: 0,
    }));
    await resetTranscodeChecks();
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(cache.groups, {});
    assert.equal(cache.pending["9"].kind, "new");
  });

  test("an old saved scan with 219 unchecked groups can Resume or Start", async () => {
    const oldJob = {
      id: "old-scan-219",
      status: "interrupted",
      message: "Paused at the API limit, Resume to continue",
      sources: ["browse"],
      media: "",
      year: "",
      maxGroups: 1000,
      maxApiCalls: 2000,
      apiCalls: 40,
      checked: 0,
      total: 219,
      cursor: 0,
      queue: Array.from({ length: 219 }, (_, index) => ({
        groupId: String(index + 1),
        scope: "any",
        seedingTorrentIds: [],
      })),
      opportunities: [],
      excluded: [],
      skipped: [],
      notes: [],
      listing: {
        seedingOffset: 0,
        scannedFirst: false,
        seedingDone: true,
        browseDone: true,
        newest: true,
        random: true,
        browsePage: 8,
        randomPage: 3,
      },
      startedAt: Date.now(),
    };
    const groups = {};
    for (let id = 1; id <= 219; id += 1) groups[String(id)] = twentyFour(id, 1000 + id, `Album ${id}`);

    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-scan.json"), JSON.stringify(oldJob));
    resetTranscodeState();
    const resumeClient = new RedactedFixture({ groups });
    const resumed = await waitForTranscodeScan((await resumeTranscodeScan(oldJob.id, hooks(resumeClient))).id);
    assert.equal(resumed.status, "done");
    assert.equal(resumed.checked, 219);
    assert.equal(resumeClient.calls.filter((call) => call.action === "torrentgroup").length, 219);

    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-scan.json"), JSON.stringify(oldJob));
    resetTranscodeState();
    const startClient = new RedactedFixture({ groups });
    startClient.holdGroup = 1;
    startClient.request = async (params, signal) => {
      startClient.calls.push({ ...params });
      if (params.action === "browse") return { results: [] };
      if (params.action === "index") return { id: 7 };
      if (params.action === "torrentgroup") {
        if (startClient.holdGroup && String(params.id) === String(startClient.holdGroup)) {
          await new Promise((resolve, reject) => {
            startClient.releaseHold = resolve;
            signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("Transcode search stopped."), { name: "AbortError" }));
            }, { once: true });
          });
        }
        return groups[String(params.id)];
      }
      if (params.action === "requests" || params.action === "comments") return { results: [], comments: [] };
      throw new Error(`Unexpected action ${params.action}`);
    };
    const started = await startTranscodeScan({ sources: ["browse"], maxGroups: 1000, maxApiCalls: 2000 }, hooks(startClient));
    await waitFor(async () => Boolean(startClient.releaseHold), "The new run did not start checking carried-over groups.");
    const pending = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8")).pending;
    assert.equal(Object.keys(pending).length, 219);
    const mid = await getTranscodeScan(started.id);
    assert.equal(mid.carriedOver, 200);
    assert.equal(String(startClient.calls.find((call) => call.action === "torrentgroup")?.id), "1");
    startClient.holdGroup = null;
    startClient.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.checked, 200);
    const checked = startClient.calls.filter((call) => call.action === "torrentgroup").map((call) => String(call.id));
    assert.deepEqual(checked.slice(0, 200), Array.from({ length: 200 }, (_, index) => String(index + 1)));
    const after = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(Object.keys(after.pending).length, 19);
  });
});

function browseRow(groupId, decided) {
  const twentyFourTorrent = {
    torrentId: groupId * 10,
    format: "FLAC",
    encoding: "24bit Lossless",
    media: "CD",
    remasterYear: 2020,
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: `SP-${groupId}`,
    remasterTitle: "",
  };
  const torrents = [twentyFourTorrent];
  if (decided) {
    torrents.push({
      ...twentyFourTorrent,
      torrentId: groupId * 10 + 1,
      encoding: "Lossless",
    });
  }
  return {
    groupId,
    groupName: `Album ${groupId}`,
    groupYear: 2020,
    recordLabel: "Sample",
    catalogueNumber: `SP-${groupId}`,
    torrents,
  };
}
