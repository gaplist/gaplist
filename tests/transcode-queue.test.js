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
  getTranscodeScan,
  resetTranscodeState,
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
});
