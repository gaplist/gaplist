import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import requireFs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-controls-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const {
  startTranscodeScan,
  waitForTranscodeScan,
  resetTranscodeState,
  resetTranscodeChecks,
  saveTranscodeCache,
  backupTranscodeCache,
  skipTranscodeOpportunity,
  skipTranscodeOpportunities,
  unskipTranscodeOpportunity,
  clearTranscodeSkips,
  detectTranscodeUpload,
  markTranscodeUploads,
  latestTranscodeScan,
} = await import("../src/gaplist/lib/transcode.js");

function hooks(client) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
  };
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
  constructor({ seeding = [], groups = {}, username = "gaplist" } = {}) {
    this.seeding = seeding;
    this.groups = groups;
    this.username = username;
    this.calls = [];
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params) {
    this.calls.push({ ...params });
    if (params.action === "index") return { id: 7, username: this.username };
    if (params.action === "user_torrents") return { seeding: this.seeding, total: this.seeding.length };
    if (params.action === "comments") return { comments: [] };
    if (params.action === "requests") return { results: [] };
    if (params.action === "browse") return { results: [] };
    const found = this.groups[String(params.id)];
    if (!found) throw new Error(`No group ${params.id}`);
    return found;
  }
}

async function clearData() {
  resetTranscodeState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
}

async function scanOne(client) {
  return waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
}

function loadUi(storage = {}) {
  const elements = new Map();
  const sources = [
    { value: "seeding", checked: true },
    { value: "browse", checked: true },
  ];
  const mediaBoxes = ["CD", "WEB", "Vinyl", "SACD", "DVD", "Blu-Ray", "Cassette", "Soundboard", "DAT"].map((value) => ({
    name: "media",
    value,
    checked: false,
    disabled: false,
  }));
  function stub(id = "") {
    if (id && elements.has(id)) return elements.get(id);
    const node = {
      id,
      hidden: true,
      open: false,
      _text: "",
      innerHTML: "",
      get textContent() { return this._text; },
      set textContent(value) { this._text = String(value ?? ""); },
      value: id === "transcode-max" ? "40" : (id === "transcode-calls" ? "2000" : ""),
      checked: false,
      disabled: false,
      style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {},
      contains() { return false; },
      querySelector(selector) {
        if (String(selector).startsWith("#")) return stub(selector.slice(1));
        return null;
      },
      querySelectorAll(selector) {
        if (selector === 'input[name="source"]' || selector === 'input[name="source"]:checked') {
          return selector.endsWith(":checked") ? sources.filter((item) => item.checked) : sources;
        }
        if (selector === 'input[name="media"]' || selector === 'input[name="media"]:checked') {
          return selector.endsWith(":checked") ? mediaBoxes.filter((item) => item.checked) : mediaBoxes;
        }
        if (selector === "input, select") return [...sources, ...mediaBoxes];
        return [];
      },
      closest() { return this; },
    };
    if (id) elements.set(id, node);
    return node;
  }
  const store = { ...storage };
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
      getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
      setItem(key, value) { store[key] = String(value); },
    },
    fetch: async () => ({ ok: true, json: async () => ({ scan: null }) }),
    navigator: { clipboard: { async writeText(value) { context.copied = value; } } },
    window: {},
    setTimeout,
    clearTimeout,
    Date,
    URL,
  };
  context.window = context;
  const source = fsSync(new URL("../webui/transcode.js", import.meta.url));
  vm.runInNewContext(`${source}
globalThis.__ui = { render, selectedSources, selectedMedia, applyStoredControls, writeStoredControls, commandFor, setScan(value) { scan = value; resultsCleared = false; render(); }, clear() { resultsCleared = true; render(); } };`, context);
  return { ui: context.__ui, elements, sources, mediaBoxes, store, context };
}

function fsSync(url) {
  return requireFs.readFileSync(url, "utf8");
}

describe("transcode page controls", { concurrency: false }, () => {
  test("both sources start ticked, and the page remembers the last controls", async () => {
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(html, /name="source" value="seeding" checked/);
    assert.match(html, /name="source" value="browse" checked/);
    assert.match(html, /Tick at least one source/);
    assert.match(html, /Clear results/);
    assert.match(html, /Reset checked groups/);
    assert.match(html, /Copy commands/);
    assert.match(html, /id="transcode-media"/);
    assert.match(html, /check-dropdown/);
    assert.match(html, /value="Blu-Ray"/);
    assert.match(html, /value="Cassette"/);
    assert.match(html, /value="Soundboard"/);
    assert.match(html, /value="DAT"/);
    assert.match(html, /id="transcode-media-any"/);
    assert.match(html, /data-browse-field/);
    assert.match(html, /class="grid search-grid" id="transcode-fields"/);
    const { ui, sources, mediaBoxes, store, elements } = loadUi({
      "gaplist.transcode.controls": JSON.stringify({ sources: ["browse"], media: "WEB", year: "2019", maxGroups: "12" }),
    });
    ui.applyStoredControls();
    assert.equal([...ui.selectedSources()].join(","), "browse");
    assert.deepEqual([...ui.selectedMedia()], ["WEB"]);
    assert.equal(mediaBoxes.find((item) => item.value === "WEB").checked, true);
    assert.equal(elements.get("transcode-media-summary").textContent, "WEB");
    assert.equal(elements.get("transcode-media-any").checked, false);
    assert.equal(elements.get("transcode-year").value, "2019");
    assert.equal(elements.get("transcode-max").value, "12");
    sources[0].checked = false;
    sources[1].checked = false;
    ui.render();
    assert.equal(elements.get("transcode-start").disabled, true);
    assert.equal(elements.get("transcode-source-hint").hidden, false);
    assert.equal(elements.get("transcode-source-hint").textContent || "Tick at least one source", "Tick at least one source");
    sources[1].checked = true;
    ui.writeStoredControls();
    assert.equal(JSON.parse(store["gaplist.transcode.controls"]).sources.join(","), "browse");
  });

  test("the media dropdown can restore more than one saved type", () => {
    const { ui, mediaBoxes, elements } = loadUi({
      "gaplist.transcode.controls": JSON.stringify({ sources: ["browse"], media: ["Vinyl", "DAT", "Soundboard"] }),
    });
    ui.applyStoredControls();
    assert.deepEqual([...ui.selectedMedia()], ["Vinyl", "Soundboard", "DAT"]);
    assert.equal(mediaBoxes.find((item) => item.value === "Vinyl").checked, true);
    assert.equal(mediaBoxes.find((item) => item.value === "DAT").checked, true);
    assert.equal(mediaBoxes.find((item) => item.value === "CD").checked, false);
    assert.equal(elements.get("transcode-media-summary").textContent, "Vinyl, Soundboard, DAT");
    assert.equal(elements.get("transcode-media-any").checked, false);
    ui.writeStoredControls();
  });

  test("clear results hides the list and leaves the cache alone", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] } },
    });
    const done = await scanOne(client);
    const before = await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8");
    const { ui, elements } = loadUi();
    ui.setScan(done);
    assert.equal(elements.get("transcode-results").hidden, false);
    ui.clear();
    assert.equal(elements.get("transcode-results").hidden, true);
    assert.equal(elements.get("transcode-progress").hidden, true);
    const after = await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8");
    assert.equal(after, before);
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(html, /id="transcode-clear"/);
    assert.match(js, /resultsCleared = true/);
    assert.equal(js.includes("/api/transcode/reset"), true);
  });

  test("reset checked groups keeps uploads and skips", async () => {
    await clearData();
    await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify({
      groups: { 1: { complete: true, opportunities: [], seenTorrentIds: ["101"], sixteenBitIds: [] } },
      uploads: { 101: { sourceTorrentId: "101", uploadedTorrentId: "9001" } },
      skips: { 202: { torrentId: "202", reason: "other", skippedAt: 1 } },
      pending: { 9: { scope: "any", seedingTorrentIds: [], kind: "new", queuedAt: 1 } },
      browsePage: 4,
      seedingOffset: 500,
    }));
    const server = await fs.readFile(new URL("../src/gaplist/server.js", import.meta.url), "utf8");
    assert.match(server, /\/api\/transcode\/reset/);
    const result = await resetTranscodeChecks();
    assert.equal(result.ok, true);
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(cache.groups, {});
    assert.equal(cache.browsePage, 4);
    assert.equal(cache.seedingOffset, 0);
    assert.equal(cache.uploads["101"].uploadedTorrentId, "9001");
    assert.equal(cache.skips["202"].reason, "other");
    assert.equal(cache.pending["9"].kind, "new");
    assert.equal(result.backup.endsWith("transcode-cache.json.bak"), true);
    const backup = JSON.parse(await fs.readFile(result.backup, "utf8"));
    assert.equal(backup.groups["1"].complete, true);
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(js, /Forget every group Gaplist has checked\? The next run checks them again\. Marked uploads and skips are kept\./);
    assert.match(js, /A backup is at/);
    assert.match(js, /\/api\/transcode\/backup/);
  });

  test("20,000 cached groups save in under a second", async () => {
    await clearData();
    const groups = {};
    for (let id = 1; id <= 20000; id += 1) {
      groups[String(id)] = { complete: true, opportunities: [], seenTorrentIds: [String(id)], sixteenBitIds: [], checkedAt: 1 };
    }
    const started = Date.now();
    await saveTranscodeCache({ groups, uploads: {}, skips: {}, seedingOffset: 0 });
    assert.equal(Date.now() - started < 1000, true);
    const saved = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(Object.keys(saved.groups).length, 20000);
  });

  test("cache saves keep the last 3 daily backups", async () => {
    await clearData();
    await saveTranscodeCache({ groups: { 1: { complete: true, opportunities: [], seenTorrentIds: [], sixteenBitIds: [] } }, uploads: {}, skips: {}, seedingOffset: 0 });
    const first = await backupTranscodeCache({ force: true });
    await saveTranscodeCache({ groups: { 2: { complete: true, opportunities: [], seenTorrentIds: [], sixteenBitIds: [] } }, uploads: {}, skips: {}, seedingOffset: 0 });
    await backupTranscodeCache({ force: true });
    await saveTranscodeCache({ groups: { 3: { complete: true, opportunities: [], seenTorrentIds: [], sixteenBitIds: [] } }, uploads: {}, skips: {}, seedingOffset: 0 });
    await backupTranscodeCache({ force: true });
    await saveTranscodeCache({ groups: { 4: { complete: true, opportunities: [], seenTorrentIds: [], sixteenBitIds: [] } }, uploads: {}, skips: {}, seedingOffset: 0 });
    const newest = JSON.parse(await fs.readFile(`${path.join(process.env.GAPLIST_DATA, "transcode-cache.json")}.bak`, "utf8"));
    const previous = JSON.parse(await fs.readFile(`${path.join(process.env.GAPLIST_DATA, "transcode-cache.json")}.bak.1`, "utf8"));
    const oldest = JSON.parse(await fs.readFile(`${path.join(process.env.GAPLIST_DATA, "transcode-cache.json")}.bak.2`, "utf8"));
    assert.equal(Boolean(newest.groups["3"]), true);
    assert.equal(Boolean(previous.groups["2"]), true);
    assert.equal(Boolean(oldest.groups["1"]), true);
    assert.equal(first.endsWith("transcode-cache.json.bak"), true);
    await assert.rejects(() => fs.access(`${path.join(process.env.GAPLIST_DATA, "transcode-cache.json")}.bak.3`));
  });

  test("skip stores a reason, hides the row from copy, and undo restores it", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] } },
    });
    const done = await scanOne(client);
    assert.equal(done.opportunities.length, 1);
    const skipped = await skipTranscodeOpportunity(101, "bad spectrogram");
    assert.equal(skipped.opportunities.length, 0);
    assert.equal(skipped.skipped.length, 1);
    assert.equal(skipped.skipped[0].skippedReason, "bad spectrogram");
    assert.deepEqual(skipped.copyTorrentIds, []);
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(cache.skips["101"].reason, "bad spectrogram");
    assert.equal(typeof cache.skips["101"].skippedAt, "number");
    const restored = await unskipTranscodeOpportunity(101);
    assert.equal(restored.opportunities.length, 1);
    assert.equal(restored.skipped.length, 0);
    assert.equal(restored.opportunities[0].skippedReason, undefined);
    await skipTranscodeOpportunity(101, "not interested");
    const cleared = await clearTranscodeSkips();
    assert.equal(cleared.skipped.length, 0);
    assert.equal(cleared.opportunities.length, 1);
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(html, /Skipped \(0\)/);
    assert.match(html, /Clear skips/);
    assert.match(html, /Select all/);
    assert.match(js, /data-skip-id/);
    assert.match(js, /data-undo-skip/);
    assert.doesNotMatch(js, /Skip this opportunity"/);
  });

  test("mark as uploaded finds one matching 16-bit, preferring the current user", async () => {
    await clearData();
    const source = torrent(101);
    const mine = torrent(901, { encoding: "Lossless", username: "gaplist" });
    const other = torrent(902, { encoding: "Lossless", username: "someone" });
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [source] } },
    });
    await scanOne(client);
    client.groups["1"].torrents = [source, mine, other];
    const detected = await detectTranscodeUpload(101, hooks(client));
    assert.equal(detected.marked, true);
    assert.equal(detected.uploadedTorrentId, "901");
    const latest = await latestTranscodeScan();
    assert.equal(latest.opportunities.some((item) => String(item.torrentId) === "101"), false);
    const server = await fs.readFile(new URL("../src/gaplist/server.js", import.meta.url), "utf8");
    assert.match(server, /\/api\/transcode\/detect-upload/);
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    assert.match(js, /Mark this opportunity as uploaded\?/);
    assert.doesNotMatch(js, /RED torrent ID of the new 16-bit/);
  });

  test("several or no matching 16-bit uploads can still be marked without a torrent ID", async () => {
    await clearData();
    const source = torrent(101);
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [source] } },
    });
    await scanOne(client);
    const none = await detectTranscodeUpload(101, hooks(client));
    assert.equal(none.marked, false);
    assert.deepEqual(none.found, []);
    client.groups["1"].torrents = [
      source,
      torrent(901, { encoding: "Lossless", username: "one" }),
      torrent(902, { encoding: "Lossless", username: "two" }),
    ];
    const several = await detectTranscodeUpload(101, hooks(client));
    assert.equal(several.marked, false);
    assert.deepEqual(several.found.map((item) => item.torrentId).sort(), ["901", "902"]);
    const marked = await markTranscodeUploads([101]);
    assert.equal(marked.opportunities.some((item) => String(item.torrentId) === "101"), false);
    assert.match(marked.excluded.find((item) => String(item.torrentId) === "101").reasons.join(" "), /Marked as uploaded/);
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(js, /sourceTorrentIds/);
    assert.match(html, /transcode-bulk-skip/);
    assert.match(html, /transcode-bulk-uploaded/);
  });

  test("bulk skip and bulk upload hide every selected opportunity", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: {
        1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] },
        2: { group: { id: 2, name: "Second Album", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(201)] },
        3: { group: { id: 3, name: "Third Album", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(301)] },
      },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client))).id);
    assert.equal(done.opportunities.length, 3);
    const skipped = await skipTranscodeOpportunities([101, 201]);
    assert.deepEqual(skipped.opportunities.map((item) => String(item.torrentId)), ["301"]);
    assert.equal(skipped.skipped.length, 2);
    const uploaded = await markTranscodeUploads([301]);
    assert.equal(uploaded.opportunities.length, 0);
    assert.equal(uploaded.skipped.length, 2);
  });

  test("copy command uses transcode and the torrent id", async () => {
    const { ui } = loadUi();
    assert.equal(ui.commandFor(101), "transcode 101");
    const js = await fs.readFile(new URL("../webui/transcode.js", import.meta.url), "utf8");
    const html = await fs.readFile(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(js, /transcode \$\{torrentId\}/);
    assert.match(js, /Copy command/);
    assert.match(html, /Copy commands/);
  });
});
