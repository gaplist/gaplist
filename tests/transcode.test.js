import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/transcode/editions.json", import.meta.url), "utf8"));

const {
  assessTranscode,
  formatSampleRate,
  officialSixteenBitWarning,
  torrentIdsToCopy,
  startTranscodeScan,
  waitForTranscodeScan,
  getTranscodeScan,
  cancelTranscodeScan,
  resumeTranscodeScan,
  markTranscodeUploaded,
  resetTranscodeState,
} = await import("../src/gaplist/lib/transcode.js");
const { caesuraPaths } = await import("../src/gaplist/lib/caesura-name.js");

function longFlacName(group, torrent, length) {
  const folder = caesuraPaths(group, { ...torrent, fileList: "a.flac{{{1}}}" }).folder;
  const stem = "a".repeat(length - [...folder].length - 1 - ".flac".length);
  return `${stem}.flac`;
}

function groupOf(entry) {
  return { group: entry.group, torrents: entry.torrents };
}

test("a 24-bit edition with no 16-bit FLAC is shown, with its sample rate", () => {
  const entry = fixture.only24;
  const decision = assessTranscode(entry.group, entry.torrents[0], entry.torrents);
  assert.equal(decision.show, true);
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.sampleRate.khz, 96);
  assert.equal(decision.sampleRate.targetKhz, 48);
  assert.equal(formatSampleRate(decision.sampleRate), "96 kHz, converts to 48 kHz");
});

test("an edition that already has a 16-bit FLAC is hidden", () => {
  const entry = fixture.has16;
  const decision = assessTranscode(entry.group, entry.torrents[0], entry.torrents);
  assert.equal(decision.show, false);
  assert.match(decision.reasons.join(" "), /already has a 16-bit FLAC/);
});

test("a 16-bit FLAC on another edition of the same group still leaves the 24-bit edition", () => {
  const entry = fixture.otherEdition;
  const decision = assessTranscode(entry.group, entry.torrents[0], entry.torrents);
  assert.equal(decision.show, true);
  assert.equal(decision.sampleRate.khz, 88.2);
  assert.equal(decision.sampleRate.targetKhz, 44.1);
});

test("a near-identical Eremite Records 16-bit edition is shown with a warning", () => {
  const group = {
    id: 8,
    name: "Near Edition",
    year: 2012,
    recordLabel: "Eremite",
    catalogueNumber: "MTE-55",
    musicInfo: { artists: [{ name: "Sample Artist" }] },
  };
  const twentyFour = {
    id: 801,
    media: "WEB",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2012,
    remasterTitle: "",
    remasterRecordLabel: "Eremite",
    remasterCatalogueNumber: "MTE-55",
    description: "96 kHz",
    filePath: "Near Edition",
    fileList: "01 Track.flac{{{1000}}}",
  };
  const sixteen = {
    id: 802,
    media: "WEB",
    format: "FLAC",
    encoding: "Lossless",
    remasterYear: 2012,
    remasterTitle: "",
    remasterRecordLabel: "Eremite Records",
    remasterCatalogueNumber: "MTE-55",
    filePath: "Near Edition 16",
    fileList: "01 Track.flac{{{1000}}}",
  };
  const decision = assessTranscode(group, twentyFour, [twentyFour, sixteen]);
  assert.equal(decision.show, true);
  assert.deepEqual(decision.reasons, []);
  assert.ok(decision.editionNotes.includes(
    "A 16-bit FLAC exists in a near-identical edition (2012 / Eremite Records / WEB). Check it is a different edition before uploading.",
  ));
});

test("a 16-bit FLAC in a CD edition does not block a 24-bit WEB edition", () => {
  const group = {
    id: 9,
    name: "Split Media",
    year: 2012,
    recordLabel: "Eremite",
    catalogueNumber: "MTE-55",
    musicInfo: { artists: [{ name: "Sample Artist" }] },
  };
  const twentyFour = {
    id: 901,
    media: "WEB",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2012,
    remasterTitle: "",
    remasterRecordLabel: "Eremite",
    remasterCatalogueNumber: "MTE-55",
    description: "96 kHz",
    filePath: "Split Media WEB",
    fileList: "01 Track.flac{{{1000}}}",
  };
  const sixteen = {
    id: 902,
    media: "CD",
    format: "FLAC",
    encoding: "Lossless",
    remasterYear: 2012,
    remasterTitle: "",
    remasterRecordLabel: "Eremite Records",
    remasterCatalogueNumber: "MTE-55",
    filePath: "Split Media CD",
    fileList: "01 Track.flac{{{1000}}}",
  };
  const decision = assessTranscode(group, twentyFour, [twentyFour, sixteen]);
  assert.equal(decision.show, true);
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.editionNotes.some((note) => /near-identical edition/.test(note)), false);
});

test("a lossy-master 24-bit is hidden with a reason", () => {
  const entry = fixture.lossyMaster;
  const decision = assessTranscode(entry.group, entry.torrents[0], entry.torrents);
  assert.equal(decision.show, false);
  assert.match(decision.reasons.join(" "), /Lossy master/);
});

test("a caesura path longer than 180 characters is hidden, and 180 is kept", () => {
  const group = {
    id: 5,
    name: "Long Path",
    year: 2001,
    recordLabel: "Sample",
    catalogueNumber: "SP-05",
    musicInfo: { artists: [{ name: "Sample Artist" }] },
  };
  const base = {
    id: 501,
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2001,
    remasterTitle: "",
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: "SP-05",
  };
  const over = { ...base, fileList: `${longFlacName(group, base, 181)}{{{1000}}}` };
  const exact = { ...base, fileList: `${longFlacName(group, base, 180)}{{{1000}}}` };
  const tooLong = assessTranscode(group, over, [over]);
  const allowed = assessTranscode(group, exact, [exact]);
  assert.equal(tooLong.show, false);
  assert.match(tooLong.reasons.join(" "), /181 characters/);
  assert.equal(allowed.show, true);
  assert.equal(allowed.conversion.longestLength, 180);
  assert.equal(allowed.conversion.folder, "Sample Artist - Long Path [2001] [CD FLAC]");
});

test("sample rates convert in integer steps, and a store 16-bit is only a WEB warning", () => {
  const rates = [
    ["44.1 kHz", 44.1, 44.1],
    ["48kHz", 48, 48],
    ["192 kHz", 192, 48],
  ];
  for (const [description, khz, target] of rates) {
    const info = assessTranscode({ year: 2020 }, {
      format: "FLAC",
      encoding: "24bit Lossless",
      media: "CD",
      description,
      filePath: "Short",
      fileList: "01.flac{{{10}}}",
    }, []).sampleRate;
    assert.equal(info.khz, khz);
    assert.equal(info.targetKhz, target);
  }
  assert.equal(officialSixteenBitWarning("CD", [{ store: "Qobuz", sixteenBit: true }]), "");
  assert.match(officialSixteenBitWarning("WEB", [{ store: "Qobuz", sixteenBit: true }]), /official 16-bit might trump/);
  assert.deepEqual(torrentIdsToCopy([
    { torrentId: 101 },
    { torrentId: 401, blocked: true },
    { torrentId: "" },
  ]), ["101"]);
});

function hooks(client, extra = {}) {
  return {
    clients: { redacted: client },
    generatedContent: extra.generatedContent || (async () => ({ matched: false })),
    lookupOfficialSixteenBit: extra.lookupOfficialSixteenBit || (async () => []),
  };
}

class RedactedFixture {
  constructor({ seeding = [], groups = {}, browse = [], requests = [] } = {}) {
    this.seeding = seeding;
    this.groups = groups;
    this.browse = browse;
    this.requests = requests;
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
    if (params.action === "user_torrents") {
      assert.equal(params.type, "seeding");
      return { seeding: this.seeding, total: this.seeding.length };
    }
    if (params.action === "browse") return { results: this.browse };
    if (params.action === "requests") return { results: this.requests };
    if (this.holdGroup && String(params.id) === String(this.holdGroup)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        if (this.holdIgnoresAbort) return;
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

describe("transcode search jobs", { concurrency: false }, () => {
  test("seeding search keeps the five fixture outcomes and skips checked groups next time", async () => {
    await clearData();
    const entries = [fixture.only24, fixture.has16, fixture.otherEdition, fixture.lossyMaster];
    const longGroupBase = {
      group: { id: 5, name: "Long Path", year: 2001, recordLabel: "Sample", catalogueNumber: "SP-05", musicInfo: { artists: [{ name: "Sample Artist" }] } },
      torrents: [{
        id: 501,
        media: "CD",
        format: "FLAC",
        encoding: "24bit Lossless",
        remasterYear: 2001,
        remasterTitle: "",
        remasterRecordLabel: "Sample",
        remasterCatalogueNumber: "SP-05",
      }],
    };
    longGroupBase.torrents[0].fileList = `${longFlacName(longGroupBase.group, longGroupBase.torrents[0], 181)}{{{1000}}}`;
    const longGroup = longGroupBase;
    const all = [...entries.map(groupOf), longGroup];
    const groups = Object.fromEntries(all.map((entry) => [String(entry.group.id), entry]));
    const client = new RedactedFixture({
      seeding: all.map((entry) => ({
        groupId: entry.group.id,
        torrentId: entry.torrents[0].id,
        format: "FLAC",
        encoding: "24bit Lossless",
      })),
      groups,
      requests: [{
        requestId: 55,
        title: "Only Twenty Four",
        categoryId: 1,
        year: 2020,
        bounty: 1024 ** 3,
        formatList: ["FLAC"],
        bitrateList: ["Lossless"],
        mediaList: ["CD"],
        artists: [[{ name: "Sample Artist" }]],
      }],
    });
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
    const shown = done.opportunities.find((item) => item.torrentId === 101);
    assert.equal(shown.seeding, true);
    assert.equal(shown.sampleRateText, "96 kHz, converts to 48 kHz");
    assert.equal(shown.targetText, "16-bit at 48 kHz");
    assert.equal(shown.folder, "Sample Artist - Only Twenty Four [2020] [CD FLAC]");
    assert.equal(shown.longestPath, "Sample Artist - Only Twenty Four [2020] [CD FLAC]/02 Second.flac");
    assert.equal(shown.openRequests.length, 1);
    assert.equal(shown.openRequests[0].requestId, 55);
    assert.equal(done.opportunities.find((item) => item.torrentId === 301).sampleRate.khz, 88.2);
    assert.equal(done.opportunities.find((item) => item.torrentId === 301).folder, "Sample Artist - Other Pressing (Remaster) [2011] [CD FLAC]");
    const hidden = Object.fromEntries(done.excluded.map((item) => [item.torrentId, item.reasons.join(" ")]));
    assert.match(hidden[201], /16-bit FLAC/);
    assert.match(hidden[401], /Lossy master/);
    assert.match(hidden[501], /181 characters/);
    assert.deepEqual(done.copyTorrentIds.sort(), ["101", "301"]);
    assert.equal(client.calls.some((call) => call.action === "better"), false);

    const groupCalls = client.calls.filter((call) => call.action === "torrentgroup").length;
    const again = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    const second = await waitForTranscodeScan(again.id);
    assert.equal(client.calls.filter((call) => call.action === "torrentgroup").length, groupCalls + 2);
    assert.equal(second.skippedCached, 3);
    assert.deepEqual(second.counts, { new: 0, open: 2, recheck: 0 });
    assert.deepEqual(second.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
    assert.deepEqual(second.copyTorrentIds.sort(), ["101", "301"]);
  });

  test("browse reads newest and random 24-bit FLAC pages and does not call better", async () => {
    await clearData();
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }],
      groups: { 1: groupOf(fixture.only24) },
    });
    const started = await startTranscodeScan({
      sources: ["browse"],
      media: "CD",
      year: "2020",
      maxGroups: 5,
    }, hooks(client, {
      lookupOfficialSixteenBit: async () => [{ store: "Qobuz", sixteenBit: true }],
    }));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.opportunities[0].torrentId, 101);
    assert.equal(done.opportunities[0].seeding, null);
    assert.equal(done.opportunities[0].warnings.length, 0);
    const browseCalls = client.calls.filter((call) => call.action === "browse");
    assert.deepEqual(browseCalls.map((call) => call.order_by), ["time", "random"]);
    assert.equal(browseCalls[0].format, "FLAC");
    assert.equal(browseCalls[0].encoding, "24bit Lossless");
    assert.equal(browseCalls[0].media, "CD");
    assert.equal(browseCalls[0].year, "2020");
    assert.equal(client.calls.some((call) => call.action === "user_torrents" || call.action === "better"), false);
  });

  test("browse can filter more than one media, and Blu-ray is sent as Blu-Ray", async () => {
    await clearData();
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }],
      groups: { 1: groupOf(fixture.only24) },
    });
    const started = await startTranscodeScan({
      sources: ["browse"],
      media: ["CD", "Vinyl", "blu-ray"],
      maxGroups: 5,
    }, hooks(client));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.media, ["CD", "Vinyl", "Blu-Ray"]);
    const browseCalls = client.calls.filter((call) => call.action === "browse");
    assert.deepEqual([...new Set(browseCalls.map((call) => call.media))], ["CD", "Vinyl", "Blu-Ray"]);
    assert.equal(browseCalls.every((call) => call.media), true);
    assert.equal(browseCalls.some((call) => call.order_by === "time" && call.media === "CD"), true);
    assert.equal(browseCalls.some((call) => call.order_by === "time" && call.media === "Vinyl"), true);
    assert.equal(browseCalls.some((call) => call.order_by === "random" && call.media === "Blu-Ray"), true);
  });

  test("selecting every media browses without a media filter", async () => {
    await clearData();
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }],
      groups: { 1: groupOf(fixture.only24) },
    });
    const started = await startTranscodeScan({
      sources: ["browse"],
      media: ["CD", "WEB", "Vinyl", "SACD", "DVD", "Blu-Ray", "Cassette", "Soundboard", "DAT"],
      maxGroups: 5,
    }, hooks(client));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    const browseCalls = client.calls.filter((call) => call.action === "browse");
    assert.equal(browseCalls.length > 0, true);
    assert.equal(browseCalls.every((call) => call.media == null), true);
  });

  test("upload blocks and generated matches stay out of the copied ids", async () => {
    await clearData();
    const blocked = {
      group: { id: 9, name: "Spam", year: 2020, recordLabel: "Sample", catalogueNumber: "SP-09", musicInfo: { artists: [{ name: "Paul_DVR" }] } },
      torrents: [{
        id: 901,
        media: "CD",
        format: "FLAC",
        encoding: "24bit Lossless",
        remasterYear: 2020,
        filePath: "Spam",
        fileList: "01.flac{{{10}}}",
      }],
    };
    const generated = {
      group: { id: 10, name: "Generated Piece", year: 2024, recordLabel: "Sample", catalogueNumber: "SP-10", musicInfo: { artists: [{ name: "Sample Artist" }] } },
      torrents: [{
        id: 1001,
        media: "WEB",
        format: "FLAC",
        encoding: "24bit Lossless",
        remasterYear: 2024,
        description: "https://sample.bandcamp.com/album/generated-piece",
        filePath: "Generated",
        fileList: "01.flac{{{10}}}",
      }],
    };
    const client = new RedactedFixture({
      seeding: [
        { groupId: 9, torrentId: 901, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 10, torrentId: 1001, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: { 9: blocked, 10: generated },
    });
    const started = await startTranscodeScan({ sources: ["seeding"] }, hooks(client, {
      generatedContent: async (album) => ({ matched: album.title === "Generated Piece", quote: "made with AI" }),
      lookupOfficialSixteenBit: async () => [{ store: "Deezer", sixteenBit: true }],
    }));
    const done = await waitForTranscodeScan(started.id);
    assert.deepEqual(done.opportunities, []);
    assert.deepEqual(done.copyTorrentIds, []);
    const reasons = Object.fromEntries(done.excluded.map((item) => [item.torrentId, item.reasons.join(" ")]));
    assert.match(reasons[901], /Do Not Upload/);
    assert.match(reasons[1001], /generated/);
  });

  test("a WEB store that sells 16-bit adds a warning and leaves the row", async () => {
    await clearData();
    const web = structuredClone(fixture.only24);
    web.group.id = 11;
    web.torrents[0].id = 1101;
    web.torrents[0].media = "WEB";
    const client = new RedactedFixture({
      seeding: [{ groupId: 11, torrentId: 1101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 11: groupOf(web) },
    });
    const started = await startTranscodeScan({ sources: ["seeding"] }, hooks(client, {
      lookupOfficialSixteenBit: async () => [{ store: "Qobuz", sixteenBit: true }],
    }));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.opportunities.length, 1);
    assert.match(done.opportunities[0].warnings.join(" "), /Qobuz sells a 16-bit/);
    assert.deepEqual(done.copyTorrentIds, ["1101"]);
  });

  test("cancel stops the search and resume finishes the remaining groups", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: { 1: groupOf(fixture.only24), 3: groupOf(fixture.otherEdition) },
    });
    client.holdGroup = 3;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client));
    const sawHold = await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (client.releaseHold && client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "1")) {
          clearInterval(timer);
          resolve(true);
        }
      }, 10);
      setTimeout(() => {
        clearInterval(timer);
        reject(new Error("The search did not reach the held group."));
      }, 4000);
    });
    assert.equal(sawHold, true);
    cancelTranscodeScan(started.id);
    client.releaseHold();
    const stopped = await waitForTranscodeScan(started.id);
    assert.equal(stopped.status, "cancelled");
    client.holdGroup = null;
    const resumed = await resumeTranscodeScan(started.id, hooks(client));
    const done = await waitForTranscodeScan(resumed.id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
  });

  test("marking a candidate as uploaded hides it, and a new 16-bit from anyone hides the edition", async () => {
    await clearData();
    const uploaded = structuredClone(fixture.only24);
    const added = structuredClone(fixture.otherEdition);
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: { 1: groupOf(uploaded), 3: groupOf(added) },
    });
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    const done = await waitForTranscodeScan(started.id);
    assert.deepEqual(done.opportunities.map((item) => item.torrentId).sort(), [101, 301]);
    const calls = client.calls.length;
    const marked = await markTranscodeUploaded(101, 9001);
    assert.equal(client.calls.length, calls);
    assert.equal(marked.opportunities.some((item) => String(item.torrentId) === "101"), false);
    assert.match(marked.excluded.find((item) => String(item.torrentId) === "101").reasons.join(" "), /9001/);
    await assert.rejects(() => markTranscodeUploaded(301, "nope"), /RED torrent ID/);
    await assert.rejects(() => markTranscodeUploaded(301, 301), /not the 24-bit source/);

    added.torrents.push({
      ...added.torrents[0],
      id: 399,
      encoding: "Lossless",
      description: "16-bit",
    });
    const again = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client));
    const second = await waitForTranscodeScan(again.id);
    assert.equal(second.opportunities.some((item) => String(item.torrentId) === "101" || String(item.torrentId) === "301"), false);
    assert.match(second.excluded.find((item) => String(item.torrentId) === "301").reasons.join(" "), /16-bit FLAC/);
    assert.equal(client.calls.some((call) => call.action === "download" || call.action === "upload"), false);
  });

  test("a media filter keeps only matching 24-bit editions, including cached rows", async () => {
    await clearData();
    const mixed = {
      group: { id: 21, name: "Mixed Media", year: 2014, recordLabel: "Sample", catalogueNumber: "SP-21", musicInfo: { artists: [{ name: "Sample Artist" }] } },
      torrents: [
        {
          id: 2101,
          media: "CD",
          format: "FLAC",
          encoding: "24bit Lossless",
          remasterYear: 2014,
          remasterRecordLabel: "Sample",
          remasterCatalogueNumber: "SP-21",
          filePath: "Mixed CD",
          fileList: "01 First.flac{{{1000}}}",
        },
        {
          id: 2102,
          media: "Blu-Ray",
          format: "FLAC",
          encoding: "24bit Lossless",
          remasterYear: 2014,
          remasterRecordLabel: "Sample",
          remasterCatalogueNumber: "SP-21",
          filePath: "Mixed Blu-ray",
          fileList: "01 First.flac{{{1000}}}",
        },
      ],
    };
    const client = new RedactedFixture({
      browse: [{ groupId: 21, groupName: "Mixed Media" }],
      groups: { 21: mixed },
    });
    const filtered = await startTranscodeScan({ sources: ["browse"], media: ["CD"], maxGroups: 5 }, hooks(client));
    const cdRun = await waitForTranscodeScan(filtered.id);
    assert.equal(cdRun.status, "done");
    assert.deepEqual(cdRun.opportunities.map((item) => item.torrentId), [2101]);
    assert.equal(cdRun.hiddenByMedia, 1);
    const cached = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(cached.groups["21"].opportunities.map((item) => item.torrentId).sort(), [2101, 2102]);

    const full = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(full.status, "done");
    assert.equal(full.opportunities.some((item) => String(item.torrentId) === "2102"), true);
    assert.equal(cached.groups["21"].opportunities.some((item) => Number(item.torrentId) === 2102), true);
  });

  test("a WEB run browses WEB instead of spending its groups on carried-over CD groups", async () => {
    await clearData();
    const cdGroups = {};
    const cdBrowse = [];
    for (let id = 1; id <= 51; id += 1) {
      cdBrowse.push({ groupId: id, groupName: `CD ${id}` });
      cdGroups[id] = {
        group: { id, name: `CD ${id}`, year: 2020, recordLabel: "Sample", catalogueNumber: `CD-${id}`, musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [{
          id: id * 10,
          media: "CD",
          format: "FLAC",
          encoding: "24bit Lossless",
          remasterYear: 2020,
          remasterRecordLabel: "Sample",
          remasterCatalogueNumber: `CD-${id}`,
          filePath: `CD ${id}`,
          fileList: "01 First.flac{{{1000}}}",
        }],
      };
    }
    const client = new RedactedFixture({ browse: cdBrowse, groups: cdGroups });
    client.holdGroup = 1;
    const started = await startTranscodeScan({ sources: ["browse"], media: ["CD"], maxGroups: 60 }, hooks(client));
    await waitForCheck(() => Boolean(client.releaseHold));
    cancelTranscodeScan(started.id);
    client.releaseHold();
    const stopped = await waitForTranscodeScan(started.id);
    assert.equal(stopped.status, "cancelled");
    const pendingBefore = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(Object.keys(pendingBefore.pending).length >= 50, true);

    const webGroups = {};
    const webBrowse = [];
    for (let id = 101; id <= 120; id += 1) {
      webBrowse.push({ groupId: id, groupName: `WEB ${id}` });
      webGroups[id] = {
        group: { id, name: `WEB ${id}`, year: 2021, recordLabel: "Sample", catalogueNumber: `WEB-${id}`, musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [{
          id: id * 10,
          media: "WEB",
          format: "FLAC",
          encoding: "24bit Lossless",
          remasterYear: 2021,
          remasterRecordLabel: "Sample",
          remasterCatalogueNumber: `WEB-${id}`,
          filePath: `WEB ${id}`,
          fileList: "01 First.flac{{{1000}}}",
        }],
      };
    }
    client.browse = webBrowse;
    client.groups = { ...cdGroups, ...webGroups };
    client.holdGroup = null;
    client.calls.length = 0;
    const web = await startTranscodeScan({ sources: ["browse"], media: ["WEB"], maxGroups: 20 }, hooks(client));
    const done = await waitForTranscodeScan(web.id);
    assert.equal(done.status, "done");
    assert.equal(client.calls.some((call) => call.action === "browse" && call.media === "WEB"), true);
    assert.equal(done.opportunities.length, 20);
    assert.equal(done.opportunities.every((item) => item.media === "WEB"), true);
    const pendingAfter = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(Object.keys(pendingAfter.pending).length >= 50, true);
    assert.equal(Object.keys(pendingAfter.pending).every((id) => Number(id) <= 51), true);
  });

  test("starting again waits for the stopped search and keeps the new run", async () => {
    await clearData();
    const groups = {
      1: groupOf(fixture.only24),
      2: {
        group: { id: 2, name: "Second Album", year: 2020, recordLabel: "Sample", catalogueNumber: "SP-02", musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [{
          id: 201,
          media: "CD",
          format: "FLAC",
          encoding: "24bit Lossless",
          remasterYear: 2020,
          remasterRecordLabel: "Sample",
          remasterCatalogueNumber: "SP-02",
          filePath: "Second Album",
          fileList: "01 First.flac{{{1000}}}",
        }],
      },
    };
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }, { groupId: 2, groupName: "Second Album" }],
      groups,
    });
    client.holdGroup = 1;
    client.holdIgnoresAbort = true;
    const started = await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client));
    await waitForCheck(() => Boolean(client.releaseHold), "The first search did not reach the held group.");
    cancelTranscodeScan(started.id);
    const nextPromise = startTranscodeScan({ sources: ["browse"], media: ["CD"], maxGroups: 5 }, hooks(client));
    await new Promise((resolve) => setTimeout(resolve, 40));
    client.holdGroup = null;
    client.holdIgnoresAbort = false;
    client.releaseHold();
    const next = await nextPromise;
    const done = await waitForTranscodeScan(next.id);
    assert.equal(done.status, "done");
    assert.notEqual(done.id, started.id);
    const saved = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-scan.json"), "utf8"));
    assert.equal(saved.id, next.id);
    assert.notEqual(saved.status, "cancelled");
    const { latestTranscodeScan } = await import("../src/gaplist/lib/transcode.js");
    const latest = await latestTranscodeScan();
    assert.equal(latest.id, next.id);
    assert.notEqual(latest.status, "cancelled");
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(Boolean(cache.groups["1"]), true);
  });

  test("a leftover abort does not stop the next transcode run", async () => {
    await clearData();
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }],
      groups: { 1: groupOf(fixture.only24) },
    });
    let checks = 0;
    const started = await startTranscodeScan({ sources: ["browse"], media: ["CD"], maxGroups: 5 }, hooks(client, {
      generatedContent: async (_album, signal) => {
        checks += 1;
        if (checks === 1) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 30_000);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(Object.assign(new Error("Transcode search stopped."), { name: "AbortError" }));
            }, { once: true });
          });
        }
        if (checks === 2) {
          throw Object.assign(new Error("Transcode search stopped."), { name: "AbortError" });
        }
        return { matched: false };
      },
    }));
    await waitForCheck(() => checks === 1);
    cancelTranscodeScan(started.id);
    const stopped = await waitForTranscodeScan(started.id);
    assert.equal(stopped.status, "cancelled");

    const next = await startTranscodeScan({ sources: ["browse"], media: ["CD"], maxGroups: 5 }, hooks(client, {
      generatedContent: async () => {
        checks += 1;
        if (checks === 2) throw Object.assign(new Error("Transcode search stopped."), { name: "AbortError" });
        return { matched: false };
      },
    }));
    const done = await waitForTranscodeScan(next.id);
    assert.equal(done.status, "done");
    assert.equal(done.opportunities.some((item) => String(item.torrentId) === "101"), true);
    assert.equal(checks >= 3, true);
  });
});

async function waitForCheck(ready, message = "The generated-content check did not start.") {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}
