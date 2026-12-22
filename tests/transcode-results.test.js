import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import requireFs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-results-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const {
  startTranscodeScan,
  waitForTranscodeScan,
  getTranscodeScan,
  resetTranscodeState,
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
    time: "2021-04-05 06:07:08",
    username: "someone",
    ...extra,
  };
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
    if (params.action === "index") return { id: 7, username: "gaplist" };
    if (params.action === "user_torrents") return { seeding: this.seeding, total: this.seeding.length };
    if (params.action === "comments") return { comments: [] };
    if (params.action === "requests") return { results: [] };
    if (params.action === "browse") return { results: [] };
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

async function waitFor(predicate, message) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

function loadUi(storage = {}) {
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
  const source = requireFs.readFileSync(new URL("../webui/transcode.js", import.meta.url), "utf8");
  vm.runInNewContext(`${source}
globalThis.__ui = {
  render,
  visibleOpportunities,
  emptyStateText,
  progressDetail,
  statusMessage,
  groupExcluded,
  applyStoredView,
  writeStoredView,
  setScan(value) { scan = value; resultsCleared = false; render(); },
};`, context);
  return { ui: context.__ui, elements, store };
}

function opportunity(extra = {}) {
  return {
    groupId: 1,
    torrentId: 101,
    artist: "Sample Artist",
    title: "Only Twenty Four",
    media: "CD",
    editionYear: 2020,
    label: "Sample",
    catalogueNumber: "SP-01",
    sampleRateText: "96 kHz, converts to 48 kHz",
    targetText: "16-bit at 48 kHz",
    seeding: true,
    uploadedAt: "2021-04-05 06:07:08",
    warnings: [],
    openRequests: [],
    url: "https://redacted.sh/torrents.php?id=1&torrentid=101",
    ...extra,
  };
}

describe("transcode results", { concurrency: false }, () => {
  test("opportunities appear during a run with new and earlier-run badges", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: {
        1: { group: { id: 1, name: "First Album", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] },
        2: { group: { id: 2, name: "Second Album", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(201)] },
      },
    });
    client.holdGroup = 2;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client));
    await waitFor(async () => {
      const scan = await getTranscodeScan(started.id);
      return scan?.opportunities?.some((item) => String(item.torrentId) === "101") && client.releaseHold;
    }, "The first opportunity did not appear while the run was still going.");
    const mid = await getTranscodeScan(started.id);
    assert.equal(mid.status, "running");
    assert.equal(mid.opportunities.length, 1);
    assert.equal(String(mid.currentGroup.groupId), "2");
    const { ui, elements } = loadUi();
    ui.setScan({
      ...mid,
      opportunities: [
        opportunity({ torrentId: 101, title: "First Album" }),
        opportunity({ torrentId: 201, title: "Older Album", fromEarlierRun: true }),
      ],
    });
    assert.equal(elements.get("transcode-results").hidden, false);
    assert.match(elements.get("transcode-items").innerHTML, /new this run/);
    assert.match(elements.get("transcode-items").innerHTML, /from an earlier run/);
    client.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.opportunities.some((item) => item.title === "Second Album"), true);
  });

  test("recommended sort puts files on hand first, then bounty, then newest", () => {
    const { ui, elements } = loadUi();
    ui.setScan({
      status: "done",
      message: "Finished. Checked 3 groups. Found 3.",
      checked: 3,
      total: 3,
      opportunities: [
        opportunity({ torrentId: 1, title: "Newest rest", uploadedAt: "2024-01-01 00:00:00" }),
        opportunity({ torrentId: 2, title: "Has files", zeroDownload: true, filesLabel: "Seeding, files present", uploadedAt: "2020-01-01 00:00:00" }),
        opportunity({
          torrentId: 3,
          title: "Big bounty",
          uploadedAt: "2022-01-01 00:00:00",
          openRequests: [{ requestId: 9, title: "Need 16", bounty: 5000, bountyText: "4.88 KiB" }],
        }),
      ],
      excluded: [],
      skipped: [],
    });
    assert.equal([...ui.visibleOpportunities()].map((item) => item.title).join("|"), "Has files|Big bounty|Newest rest");
    elements.get("transcode-sort").value = "artist";
    ui.render();
    assert.equal([...ui.visibleOpportunities()].map((item) => item.torrentId).join(","), "3,2,1");
    const html = requireFs.readFileSync(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(html, /Recommended/);
    assert.match(html, /Bounty/);
    assert.match(html, /Newest/);
    assert.match(html, /Artist/);
  });

  test("filters hide rows and are remembered in localStorage", () => {
    const { ui, elements, store } = loadUi();
    ui.setScan({
      status: "done",
      checked: 3,
      total: 3,
      opportunities: [
        opportunity({ torrentId: 1, title: "Have it", zeroDownload: true }),
        opportunity({ torrentId: 2, title: "Vinyl rip", media: "Vinyl", warnings: ["vinyl: check for clicks and pops before converting"] }),
        opportunity({ torrentId: 3, title: "Warned", warnings: ["Unusual sample rate"] }),
      ],
      excluded: [],
      skipped: [],
    });
    elements.get("transcode-filter-have").checked = true;
    ui.writeStoredView();
    ui.render();
    assert.equal([...ui.visibleOpportunities()].map((item) => item.title).join("|"), "Have it");
    assert.equal(JSON.parse(store["gaplist.transcode.view"]).have, true);
    elements.get("transcode-filter-have").checked = false;
    elements.get("transcode-filter-vinyl").checked = true;
    elements.get("transcode-filter-warnings").checked = true;
    ui.render();
    assert.equal([...ui.visibleOpportunities()].map((item) => item.title).join("|"), "Have it");
    const html = requireFs.readFileSync(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(html, /Only ones I already have/);
    assert.match(html, /Only with requests/);
    assert.match(html, /Hide vinyl/);
    assert.match(html, /Hide items with warnings/);
    const remembered = loadUi({
      "gaplist.transcode.view": JSON.stringify({ sort: "newest", have: false, requests: true, hideVinyl: true, hideWarnings: false }),
    });
    remembered.ui.applyStoredView();
    assert.equal(remembered.elements.get("transcode-sort").value, "newest");
    assert.equal(remembered.elements.get("transcode-filter-requests").checked, true);
    assert.equal(remembered.elements.get("transcode-filter-vinyl").checked, true);
  });

  test("cards stay compact and the checklist lives in one disclosure", () => {
    const { ui, elements } = loadUi();
    ui.setScan({
      status: "done",
      checked: 1,
      total: 1,
      opportunities: [opportunity({ warnings: ["vinyl: check for clicks and pops before converting"] })],
      excluded: [],
      skipped: [],
    });
    const html = elements.get("transcode-items").innerHTML;
    assert.match(html, /Sample Artist – Only Twenty Four/);
    assert.match(html, /CD · 2020 · Sample · SP-01 · 96 kHz → 16-bit at 48 kHz · Seeding/);
    assert.match(html, /transcode-chip/);
    assert.equal(html.includes("Convert it with caesura."), false);
    assert.equal(html.includes("transcode-steps"), false);
    const page = requireFs.readFileSync(new URL("../webui/transcode.html", import.meta.url), "utf8");
    assert.match(page, /How to transcode/);
    assert.match(page, /Convert it with caesura/);
  });

  test("excluded items are grouped by reason with counts", () => {
    const { ui, elements } = loadUi();
    const excluded = [
      { torrentId: 1, artist: "A", title: "One", reasons: ["This edition already has a 16-bit FLAC."] },
      { torrentId: 2, artist: "A", title: "Two", reasons: ["This edition already has a 16-bit FLAC."] },
      { torrentId: 3, artist: "A", title: "Three", reasons: ["Flagged: Reported."] },
      { torrentId: 4, artist: "A", title: "Four", reasons: ["The 16-bit path is 190 characters. Caesura and Redacted keep each path to 180 characters."] },
    ];
    ui.setScan({
      status: "done",
      checked: 4,
      total: 4,
      opportunities: [],
      excluded,
      skipped: [],
    });
    const groups = ui.groupExcluded(excluded);
    assert.equal(groups[0].label, "already have a 16-bit FLAC");
    assert.equal(groups[0].count, 2);
    const html = elements.get("transcode-excluded-items").innerHTML;
    assert.match(html, /2 already have a 16-bit FLAC/);
    assert.match(html, /1 reported/);
    assert.match(html, /1 path too long/);
    assert.match(html, /<details class="transcode-excluded-group">/);
  });

  test("progress shows the current group, ETA inputs, API calls, and clear end states", () => {
    const { ui, elements } = loadUi();
    const startedAt = Date.now() - 20_000;
    ui.setScan({
      status: "running",
      message: "Checked 2 of 4 (new 2/4, open 0/0, rechecks 0/0)",
      checked: 2,
      total: 4,
      startedAt,
      apiCalls: 11,
      currentGroup: { artist: "Sample Artist", title: "Only Twenty Four" },
      opportunities: [opportunity()],
      excluded: [],
      skipped: [],
    });
    assert.equal(elements.get("transcode-message").textContent, "Checking: Sample Artist – Only Twenty Four");
    assert.match(ui.progressDetail({
      status: "running",
      checked: 2,
      total: 4,
      startedAt,
      apiCalls: 11,
      currentGroup: { title: "Only Twenty Four" },
      message: "Checked 2 of 4 (new 2/4, open 0/0, rechecks 0/0)",
    }), /11 API calls/);
    assert.match(elements.get("transcode-progress-detail").textContent, /left/);
    assert.match(ui.progressDetail({
      status: "running",
      checked: 2,
      total: 4,
      startedAt,
      apiCalls: 11,
      browseProgress: "browse page 3 · groups seen 150 · new 4 (hit rate 2.7%) · calls 11",
    }), /browse page 3 · groups seen 150 · new 4 \(hit rate 2\.7%\) · calls 11/);
    assert.match(ui.progressDetail({
      status: "running",
      checked: 2,
      total: 4,
      startedAt,
      apiCalls: 11,
      carriedOver: 219,
    }), /219 groups carried over from an earlier run/);
    assert.match(ui.progressDetail({
      status: "done",
      checked: 2,
      total: 2,
      hiddenByMedia: 3,
    }), /3 results hidden by the media filter/);
    ui.setScan({
      status: "done",
      message: "Finished. Checked 2 groups. Found 1.",
      media: ["CD"],
      checked: 2,
      total: 2,
      opportunities: [opportunity()],
      excluded: [],
      skipped: [],
    });
    assert.match(elements.get("transcode-message").textContent, /Showing results from the last run \(media: CD\)/);
    ui.setScan({ status: "cancelled", message: "Stopped by you", checked: 2, total: 4, opportunities: [], excluded: [], skipped: [] });
    assert.equal(elements.get("transcode-message").textContent, "Stopped by you");
    assert.equal(elements.get("transcode-resume").textContent, "Resume");
    ui.setScan({ status: "interrupted", message: "Paused at the API limit, Resume to continue", checked: 2, total: 4, opportunities: [], excluded: [], skipped: [] });
    assert.equal(elements.get("transcode-message").textContent, "Paused at the API limit, Resume to continue");
    assert.equal(elements.get("transcode-resume").textContent, "Resume to continue");
    ui.setScan({ status: "done", message: "Finished. Checked 4 groups. Found 1.", checked: 4, total: 4, opportunities: [opportunity()], excluded: [], skipped: [] });
    assert.match(elements.get("transcode-message").textContent, /^Finished/);
  });

  test("an empty run explains why and suggests the next action", () => {
    const { ui, elements } = loadUi();
    ui.setScan({
      status: "done",
      message: "Finished. Checked 66 groups. No 24-bit edition still needs a 16-bit FLAC.",
      checked: 66,
      total: 66,
      skippedCached: 0,
      opportunities: [],
      excluded: [
        ...Array.from({ length: 57 }, (_, index) => ({ torrentId: index + 1, reasons: ["This edition already has a 16-bit FLAC."] })),
        ...Array.from({ length: 9 }, (_, index) => ({ torrentId: 100 + index, reasons: ["Not a 24-bit FLAC."] })),
      ],
      skipped: [],
    });
    assert.equal(elements.get("transcode-empty").hidden, false);
    assert.equal(elements.get("transcode-empty").textContent, "66 groups checked: 57 already have a 16-bit FLAC, 9 not 24-bit. Try Browse with a year or media filter.");
    ui.setScan({
      status: "done",
      checked: 4,
      total: 4,
      skippedCached: 12,
      opportunities: [],
      excluded: [],
      skipped: [],
    });
    assert.match(elements.get("transcode-empty").textContent, /Reset checked groups/);
  });

  test("a finished scan keeps the upload time used for newest sort", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: { group: { id: 1, name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, torrents: [torrent(101)] } },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.opportunities[0].uploadedAt, "2021-04-05 06:07:08");
    assert.equal(done.message.startsWith("Finished"), true);
  });
});
