import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import requireFs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-review-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/transcode/editions.json", import.meta.url), "utf8"));
const {
  startTranscodeScan,
  waitForTranscodeScan,
  getTranscodeScan,
  cancelTranscodeScan,
  resetTranscodeState,
  resetTranscodeChecks,
  skipTranscodeOpportunity,
  detectTranscodeUpload,
} = await import("../src/gaplist/lib/transcode.js");

function hooks(client, extra = {}) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
    ...extra,
  };
}

function groupOf(entry) {
  return { group: entry.group, torrents: entry.torrents };
}

function torrent(id, extra = {}) {
  return {
    id,
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2020,
    remasterTitle: "",
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: "SP-01",
    description: "96 kHz",
    filePath: "Album",
    fileList: "01 Track.flac{{{1000}}}",
    username: "someone",
    ...extra,
  };
}

class RedactedFixture {
  constructor({ seeding = [], groups = {}, browse = [], failGroup = null } = {}) {
    this.seeding = seeding;
    this.groups = groups;
    this.browse = browse;
    this.failGroup = failGroup;
    this.calls = [];
    this.holdGroup = null;
    this.releaseHold = null;
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params, signal) {
    this.calls.push({ ...params });
    if (params.action === "index") return { id: 7, username: "gaplist" };
    if (params.action === "user_torrents") return { seeding: this.seeding, total: this.seeding.length };
    if (params.action === "comments") return { comments: [] };
    if (params.action === "requests") return { results: [] };
    if (params.action === "browse") return { results: this.browse };
    if (this.holdGroup && String(params.id) === String(this.holdGroup)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("Transcode search stopped."), { name: "AbortError" }));
        }, { once: true });
      });
    }
    if (this.failGroup && String(params.id) === String(this.failGroup)) {
      throw new Error("Redacted returned an unexpected error.");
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

async function waitFor(predicate, message) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

function fixtureEntries() {
  return [fixture.only24, fixture.has16, fixture.otherEdition, fixture.lossyMaster];
}

function loadUi({ throwStorage = false } = {}) {
  const elements = new Map();
  const sources = [
    { value: "seeding", checked: true },
    { value: "browse", checked: true },
  ];
  function stub(id = "") {
    if (id && elements.has(id)) return elements.get(id);
    const node = {
      id,
      hidden: true,
      _text: "",
      innerHTML: "",
      get textContent() { return this._text; },
      set textContent(value) { this._text = String(value ?? ""); },
      value: id === "transcode-max" ? "40" : (id === "transcode-sort" ? "recommended" : ""),
      checked: false,
      disabled: false,
      style: {},
      addEventListener() {},
      querySelector(selector) {
        if (String(selector).startsWith("#")) return stub(selector.slice(1));
        return null;
      },
      querySelectorAll(selector) {
        if (selector === 'input[name="source"]' || selector === 'input[name="source"]:checked') {
          return selector.endsWith(":checked") ? sources.filter((item) => item.checked) : sources;
        }
        if (selector === "input, select") return sources;
        return [];
      },
      closest() { return this; },
    };
    if (id) elements.set(id, node);
    return node;
  }
  const context = {
    document: {
      querySelector(selector) {
        if (String(selector).startsWith("#")) return stub(selector.slice(1));
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    localStorage: {
      getItem() {
        if (throwStorage) throw new Error("storage blocked");
        return null;
      },
      setItem() {
        if (throwStorage) throw new Error("storage blocked");
      },
    },
    fetch: async () => ({ ok: true, json: async () => ({ scan: null }) }),
    navigator: { clipboard: { async writeText() {} } },
    window: {},
    setTimeout,
    clearTimeout,
    Date,
    URL,
  };
  context.window = context;
  const source = requireFs.readFileSync(new URL("../webui/transcode.js", import.meta.url), "utf8");
  vm.runInNewContext(`${source}
globalThis.__ui = {
  render,
  selectedSources,
  visibleOpportunities,
  setScan(value) { scan = value; resultsCleared = false; render(); },
};`, context);
  return { ui: context.__ui, elements, sources };
}

describe("transcode review", { concurrency: false }, () => {
  test("maxGroups limits new groups, and the progress breakdown adds up", async () => {
    await clearData();
    const now = Date.now();
    const groups = {};
    const seeding = [];
    const cache = { groups: {}, uploads: {}, skips: {}, seedingOffset: 0, browsePage: 1 };
    for (let index = 0; index < 6; index += 1) {
      const groupId = 100 + index;
      const torrentId = 1000 + index;
      groups[String(groupId)] = { group: { id: groupId, name: `New ${groupId}`, year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(torrentId)] };
      seeding.push({ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" });
    }
    cache.groups["200"] = {
      complete: true,
      seenTorrentIds: ["2000"],
      sixteenBitIds: [],
      checkedAt: now - 2 * 24 * 60 * 60 * 1000,
      opportunities: [{ groupId: 200, torrentId: 2000, artist: "Sample Artist", title: "Open", warnings: [], openRequests: [] }],
    };
    cache.groups["300"] = {
      complete: true,
      seenTorrentIds: ["3000"],
      sixteenBitIds: ["3000"],
      checkedAt: now - 20 * 24 * 60 * 60 * 1000,
      opportunities: [],
    };
    groups["200"] = { group: { id: 200, name: "Open", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(2000)] };
    groups["300"] = {
      group: { id: 300, name: "Recheck", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
      torrents: [torrent(3000), torrent(3001, { encoding: "Lossless" })],
    };
    seeding.push({ groupId: 200, torrentId: 2000, format: "FLAC", encoding: "24bit Lossless" });
    seeding.push({ groupId: 300, torrentId: 3000, format: "FLAC", encoding: "24bit Lossless" });
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify(cache));
    const client = new RedactedFixture({ seeding, groups });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 3 }, hooks(client))).id);
    assert.deepEqual(done.counts, { new: 3, open: 1, recheck: 1 });
    assert.equal(done.counts.new + done.counts.open + done.counts.recheck, done.total);
    assert.equal(done.checked, done.total);
  });

  test("rechecks stay capped at 10 and skip groups checked within 14 days", async () => {
    await clearData();
    const now = Date.now();
    const groups = {};
    const seeding = [];
    const cacheGroups = {};
    for (let index = 0; index < 12; index += 1) {
      const groupId = 400 + index;
      const torrentId = 4000 + index;
      groups[String(groupId)] = {
        group: { id: groupId, name: `Stale ${groupId}`, year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [torrent(torrentId), torrent(torrentId + 100, { encoding: "Lossless" })],
      };
      seeding.push({ groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" });
      cacheGroups[String(groupId)] = {
        complete: true,
        seenTorrentIds: [String(torrentId)],
        sixteenBitIds: [String(torrentId)],
        checkedAt: now - (20 + index) * 24 * 60 * 60 * 1000,
        opportunities: [],
      };
    }
    cacheGroups["500"] = {
      complete: true,
      seenTorrentIds: ["5000"],
      sixteenBitIds: ["5000"],
      checkedAt: now - 3 * 24 * 60 * 60 * 1000,
      opportunities: [],
    };
    groups["500"] = {
      group: { id: 500, name: "Fresh", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
      torrents: [torrent(5000), torrent(5100, { encoding: "Lossless" })],
    };
    seeding.push({ groupId: 500, torrentId: 5000, format: "FLAC", encoding: "24bit Lossless" });
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: cacheGroups,
      uploads: {},
      skips: {},
      seedingOffset: 0,
      browsePage: 1,
    }));
    const client = new RedactedFixture({ seeding, groups });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.counts.recheck, 10);
    assert.equal(done.counts.new, 0);
    const checked = client.calls.filter((call) => call.action === "torrentgroup").map((call) => String(call.id));
    assert.equal(checked.length, 10);
    assert.equal(checked.includes("500"), false);
    assert.deepEqual(checked.sort(), ["402", "403", "404", "405", "406", "407", "408", "409", "410", "411"]);
  });

  test("browse pre-filter keeps the same opportunities as a full torrentgroup check", async () => {
    const entries = fixtureEntries();
    const groups = Object.fromEntries(entries.map((entry) => [String(entry.group.id), groupOf(entry)]));
    await clearData();
    const without = new RedactedFixture({
      browse: entries.map((entry) => ({ groupId: entry.group.id, groupName: entry.group.name })),
      groups,
    });
    const bare = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 10 }, hooks(without))).id);
    await clearData();
    const withFilter = new RedactedFixture({
      browse: entries.map((entry) => ({
        groupId: entry.group.id,
        groupName: entry.group.name,
        groupYear: entry.group.year,
        torrents: entry.torrents,
      })),
      groups,
    });
    const filtered = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 10 }, hooks(withFilter))).id);
    assert.deepEqual(bare.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
    assert.deepEqual(filtered.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
    assert.equal(filtered.opportunities.some((item) => item.torrentId === 201), false);
    assert.equal(withFilter.calls.filter((call) => call.action === "torrentgroup").length, 3);
    assert.equal(without.calls.filter((call) => call.action === "torrentgroup").length, 4);
  });

  test("browse pre-filter still checks a group when edition ids match but edition fields differ", async () => {
    await clearData();
    const twentyFour = torrent(901, { remasterTitle: "Deluxe", editionId: 7 });
    const sixteen = torrent(902, { encoding: "Lossless", remasterTitle: "Original", editionId: 7 });
    const client = new RedactedFixture({
      browse: [{ groupId: 9, groupName: "Edition Id Mismatch", groupYear: 2020, torrents: [twentyFour, sixteen] }],
      groups: { 9: { group: { id: 9, name: "Edition Id Mismatch", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [twentyFour, sixteen] } },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(client.calls.filter((call) => call.action === "torrentgroup").length, 1);
    assert.equal(done.opportunities[0].torrentId, 901);
  });

  test("comments and torrent downloads run only when needed", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: {
        1: groupOf(fixture.only24),
        2: groupOf(fixture.has16),
      },
    });
    let downloads = 0;
    const byHash = new Map();
    byHash.byRedId = new Map([["101", { progress: 1, state: "stalledUP" }]]);
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client, {
      qbitTorrents: async () => byHash,
      readTorrent: async () => {
        downloads += 1;
        throw new Error("download should not run");
      },
    }))).id);
    assert.equal(done.opportunities.length, 1);
    assert.equal(client.calls.filter((call) => call.action === "comments").map((call) => String(call.id)).join(","), "1");
    assert.equal(downloads, 0);
    assert.equal(done.apiCallsByAction.download, 0);
  });

  test("a checked group is saved before the run finishes", async () => {
    await clearData();
    const groups = {
      1: { group: { id: 1, name: "First", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] },
      2: { group: { id: 2, name: "Second", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(201)] },
    };
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups,
    });
    client.holdGroup = 2;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client));
    await waitFor(() => client.releaseHold, "The search did not reach the held group.");
    await waitFor(async () => {
      try {
        const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
        return cache.groups?.["1"]?.complete === true;
      } catch {
        return false;
      }
    }, "The checked group was not saved while the search was still running.");
    const mid = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(mid.groups["1"].complete, true);
    client.holdGroup = null;
    client.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
  });

  test("debounced saves flush on stop, error, and finish", async () => {
    await clearData();
    const groups = {
      1: { group: { id: 1, name: "First", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] },
      2: { group: { id: 2, name: "Second", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(201)] },
    };
    const seeding = [
      { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
      { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
    ];
    const stopClient = new RedactedFixture({ seeding, groups });
    stopClient.holdGroup = 2;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(stopClient));
    await waitFor(() => stopClient.releaseHold, "The search did not reach the held group.");
    cancelTranscodeScan(started.id);
    stopClient.releaseHold();
    const stopped = await waitForTranscodeScan(started.id);
    assert.equal(stopped.status, "cancelled");
    const stoppedCache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(stoppedCache.groups["1"].complete, true);

    await clearData();
    const errorClient = new RedactedFixture({ seeding, groups, failGroup: 2 });
    const failed = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(errorClient))).id);
    assert.equal(failed.status, "error");
    const errorCache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(errorCache.groups["1"].complete, true);

    await clearData();
    const finishClient = new RedactedFixture({ seeding, groups });
    const finished = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(finishClient))).id);
    assert.equal(finished.status, "done");
    const finishCache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(finishCache.groups["1"].complete, true);
    assert.equal(finishCache.groups["2"].complete, true);
  });

  test("reset keeps uploads and skips", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: { 1: { complete: true, opportunities: [], seenTorrentIds: ["101"], sixteenBitIds: [] } },
      uploads: { 101: { sourceTorrentId: "101", uploadedTorrentId: "9001" } },
      skips: { 202: { torrentId: "202", reason: "other", skippedAt: 1 } },
      browsePage: 4,
      seedingOffset: 500,
    }));
    await resetTranscodeChecks();
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(cache.groups, {});
    assert.equal(cache.uploads["101"].uploadedTorrentId, "9001");
    assert.equal(cache.skips["202"].reason, "other");
  });

  test("detect-upload never marks a 16-bit from a different edition", async () => {
    await clearData();
    const source = torrent(101);
    const otherEdition = torrent(902, {
      encoding: "Lossless",
      media: "WEB",
      remasterYear: 2011,
      remasterTitle: "Remaster",
      username: "gaplist",
    });
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [source] } },
    });
    await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    client.groups["1"].torrents = [source, otherEdition];
    const detected = await detectTranscodeUpload(101, hooks(client));
    assert.equal(detected.marked, false);
    assert.deepEqual(detected.found, []);
  });

  test("copy actions exclude skipped items", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: { 1: groupOf(fixture.only24), 3: groupOf(fixture.otherEdition) },
    });
    await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    const skipped = await skipTranscodeOpportunity(101, "not interested");
    assert.deepEqual(skipped.copyTorrentIds, ["301"]);
    assert.equal(skipped.opportunities.some((item) => String(item.torrentId) === "101"), false);
    const { ui } = loadUi();
    ui.setScan(skipped);
    assert.equal([...ui.visibleOpportunities()].map((item) => String(item.torrentId)).join(","), "301");
  });

  test("the page still works when localStorage throws", () => {
    const { ui, elements, sources } = loadUi({ throwStorage: true });
    assert.equal([...ui.selectedSources()].join(","), "seeding,browse");
    ui.setScan({
      status: "done",
      message: "Finished. Checked 1 group. Found 1.",
      checked: 1,
      total: 1,
      opportunities: [{
        groupId: 1,
        torrentId: 101,
        artist: "Sample Artist",
        title: "Only Twenty Four",
        media: "CD",
        editionYear: 2020,
        warnings: [],
        openRequests: [],
        url: "https://redacted.sh/torrents.php?id=1&torrentid=101",
      }],
      excluded: [],
      skipped: [],
    });
    assert.equal(elements.get("transcode-results").hidden, false);
    sources[0].checked = false;
    sources[1].checked = false;
    ui.render();
    assert.equal(elements.get("transcode-start").disabled, true);
    assert.equal(elements.get("transcode-source-hint").hidden, false);
  });
});
