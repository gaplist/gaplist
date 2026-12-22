import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-edges-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/transcode/editions.json", import.meta.url), "utf8"));
const {
  assessTranscode,
  isRetryableTranscodeError,
  startTranscodeScan,
  waitForTranscodeScan,
  resumeTranscodeScan,
  latestTranscodeScan,
  resetTranscodeState,
} = await import("../src/gaplist/lib/transcode.js");
const { qbitTorrents } = await import("../src/gaplist/lib/qbit.js");

function flac(id, extra = {}) {
  return {
    id,
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2020,
    remasterTitle: "",
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: "SP-EDGE",
    description: "96 kHz",
    filePath: "Album",
    fileList: "01 Track.flac{{{1000}}}",
    ...extra,
  };
}

function release(id, name, torrents) {
  return {
    group: {
      id,
      name,
      year: 2020,
      recordLabel: "Sample",
      catalogueNumber: "SP-EDGE",
      musicInfo: { artists: [{ name: "Sample Artist" }] },
    },
    torrents,
  };
}

function groupOf(entry) {
  return { group: entry.group, torrents: entry.torrents };
}

function hooks(client, extra = {}) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
    ...extra,
  };
}

function tooMany() {
  const error = new Error("Too many requests.");
  error.status = 429;
  return error;
}

function timedOut() {
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

function idsOf(items) {
  return items.map((item) => String(item.torrentId));
}

function assertOnce(items) {
  const ids = idsOf(items);
  assert.equal(new Set(ids).size, ids.length, ids.join(","));
}

class EdgeClient {
  constructor({ seeding = [], groups = {}, missing = [], fail = null } = {}) {
    this.seeding = seeding;
    this.groups = groups;
    this.missing = new Set(missing.map(String));
    this.fail = fail;
    this.calls = [];
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params) {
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
    if (params.action === "requests") return { results: [] };
    if (params.action === "browse") return { results: [] };
    if (this.fail && String(params.id) === String(this.fail.id) && this.fail.times > 0) {
      this.fail.times -= 1;
      throw this.fail.error();
    }
    if (this.missing.has(String(params.id))) {
      const error = new Error("bad id parameter");
      error.status = 400;
      throw error;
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

function seed(groupId, torrentId) {
  return { groupId, torrentId, format: "FLAC", encoding: "24bit Lossless" };
}

test("several editions in one group show only the edition that lacks a 16-bit", () => {
  const cd = flac(2001, { media: "CD", remasterCatalogueNumber: "SP-CD" });
  const web = flac(2002, { media: "WEB", remasterCatalogueNumber: "SP-WEB" });
  const web16 = flac(2003, { media: "WEB", encoding: "Lossless", remasterCatalogueNumber: "SP-WEB" });
  const entry = release(20, "Two Editions", [cd, web, web16]);
  assert.equal(assessTranscode(entry.group, cd, entry.torrents).show, true);
  const hidden = assessTranscode(entry.group, web, entry.torrents);
  assert.equal(hidden.show, false);
  assert.match(hidden.reasons.join(" "), /already has a 16-bit FLAC/);
});

test("reported, trumpable, lossy master, and lossy web are hidden, and vinyl is only a warning", () => {
  const group = { id: 21, name: "Flags", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } };
  const cases = [
    [flac(2101, { reported: true }), /Reported/],
    [flac(2102, { trumpable: true }), /Trumpable/],
    [flac(2103, { canBeTrumped: "1" }), /Trumpable/],
    [flac(2104, { lossyMaster: true }), /Lossy master/],
    [flac(2105, { lossyWeb: "true" }), /Lossy web/],
  ];
  for (const [torrent, pattern] of cases) {
    const decision = assessTranscode(group, torrent, [torrent]);
    assert.equal(decision.show, false);
    assert.match(decision.reasons.join(" "), pattern);
  }
  const vinyl = assessTranscode(group, flac(2106, { media: "Vinyl" }), []);
  assert.equal(vinyl.show, true);
  assert.equal(vinyl.editionNotes.includes("vinyl: check for clicks and pops before converting"), true);
  assert.equal(vinyl.editionNotes.includes("Rule 2.5.6: copy the rip lineage into your description"), true);
  const cd = assessTranscode(group, flac(2107, { media: "CD" }), []);
  assert.deepEqual(cd.editionNotes, []);
});

describe("transcode edge searches", { concurrency: false }, () => {
  test("a mixed group, hidden flags, vinyl, and a seeding torrent Redacted no longer has", async () => {
    await clearData();
    const cd = flac(2001, { media: "CD", remasterCatalogueNumber: "SP-CD" });
    const web = flac(2002, { media: "WEB", remasterCatalogueNumber: "SP-WEB" });
    const web16 = flac(2003, { media: "WEB", encoding: "Lossless", remasterCatalogueNumber: "SP-WEB" });
    const vinyl = flac(2004, { media: "Vinyl", remasterCatalogueNumber: "SP-V" });
    const editions = release(20, "Two Editions", [cd, web, web16, vinyl]);
    const flags = release(21, "Flags", [
      flac(2101, { remasterYear: 2011, reported: true }),
      flac(2102, { remasterYear: 2012, trumpable: 1 }),
      flac(2103, { remasterYear: 2013, lossyMaster: "true" }),
      flac(2104, { remasterYear: 2014, lossyWeb: true }),
    ]);
    const partial = release(31, "Still Here", [flac(3102, { remasterCatalogueNumber: "SP-31" })]);
    const client = new EdgeClient({
      seeding: [
        seed(20, 2001),
        seed(20, 2002),
        seed(20, 2004),
        seed(21, 2101),
        seed(21, 2102),
        seed(21, 2103),
        seed(21, 2104),
        seed(30, 3001),
        seed(31, 3101),
        seed(31, 3102),
      ],
      groups: { 20: editions, 21: flags, 31: partial },
      missing: [30],
    });
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 20 }, hooks(client));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.deepEqual(idsOf(done.opportunities).sort(), ["2001", "2004", "3102"]);
    const vinylRow = done.opportunities.find((item) => String(item.torrentId) === "2004");
    assert.equal(vinylRow.warnings.includes("vinyl: check for clicks and pops before converting"), true);
    assert.equal(vinylRow.warnings.includes("Rule 2.5.6: copy the rip lineage into your description"), true);
    const cdRow = done.opportunities.find((item) => String(item.torrentId) === "2001");
    assert.equal(cdRow.warnings.some((warning) => /vinyl/i.test(warning)), false);
    const reasons = Object.fromEntries(done.excluded.map((item) => [String(item.torrentId), item.reasons.join(" ")]));
    assert.match(reasons["2002"], /already has a 16-bit FLAC/);
    assert.match(reasons["2101"], /Reported/);
    assert.match(reasons["2102"], /Trumpable/);
    assert.match(reasons["2103"], /Lossy master/);
    assert.match(reasons["2104"], /Lossy web/);
    assert.equal(reasons["3001"], "This torrent is no longer on Redacted.");
    assert.equal(reasons["3101"], "This torrent is no longer on Redacted.");
    assert.equal(done.opportunities.some((item) => String(item.torrentId) === "3001"), false);
    assert.equal(client.calls.some((call) => !["index", "user_torrents", "torrentgroup", "browse", "requests", "comments"].includes(call.action)), false);
  });

  test("an edition whose 16-bit was deleted shows again on the next run", async () => {
    await clearData();
    const source = flac(801);
    const sixteen = flac(802, { encoding: "Lossless" });
    const entry = release(8, "Brought Back", [source, sixteen]);
    const client = new EdgeClient({
      seeding: [seed(8, 801)],
      groups: { 8: entry },
    });
    const first = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"] }, hooks(client))).id);
    assert.equal(first.opportunities.length, 0);
    assert.match(first.excluded.find((item) => String(item.torrentId) === "801").reasons.join(" "), /already has a 16-bit FLAC/);
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.deepEqual(cache.groups["8"].sixteenBitIds, ["801"]);

    entry.torrents = [source];
    const aged = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    aged.groups["8"].checkedAt = Date.now() - 15 * 24 * 60 * 60 * 1000;
    await fs.writeFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), JSON.stringify(aged));
    const second = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"] }, hooks(client))).id);
    assert.deepEqual(idsOf(second.opportunities), ["801"]);
    assert.equal(second.excluded.some((item) => String(item.torrentId) === "801"), false);
  });

  test("a Redacted 429 partway through resumes without duplicating rows", async () => {
    await clearData();
    const qbit = { calls: 0, timeouts: 0 };
    const client = new EdgeClient({
      seeding: [seed(1, 101), seed(3, 301)],
      groups: { 1: groupOf(fixture.only24), 3: groupOf(fixture.otherEdition) },
      fail: { id: 3, times: 1, error: tooMany },
    });
    const scanHooks = hooks(client, {
      qbitTorrents: async () => {
        qbit.calls += 1;
        if (qbit.calls <= qbit.timeouts) throw timedOut();
        return new Map();
      },
    });
    const paused = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"] }, scanHooks)).id);
    assert.equal(paused.status, "interrupted");
    assert.deepEqual(idsOf(paused.opportunities), ["101"]);
    assertOnce(paused.opportunities);

    qbit.timeouts = qbit.calls + 1;
    const qbitPaused = await waitForTranscodeScan((await resumeTranscodeScan(paused.id, scanHooks)).id);
    assert.equal(qbitPaused.status, "interrupted");
    assert.deepEqual(idsOf(qbitPaused.opportunities), ["101"]);
    assertOnce(qbitPaused.opportunities);
    assertOnce(qbitPaused.excluded);

    const done = await waitForTranscodeScan((await resumeTranscodeScan(paused.id, scanHooks)).id);
    assert.equal(done.status, "done");
    assert.deepEqual(idsOf(done.opportunities).sort(), ["101", "301"]);
    assertOnce(done.opportunities);
    assertOnce(done.excluded);
  });

  test("a Redacted timeout partway through resumes without duplicating rows", async () => {
    await clearData();
    const client = new EdgeClient({
      seeding: [seed(1, 101), seed(3, 301)],
      groups: { 1: groupOf(fixture.only24), 3: groupOf(fixture.otherEdition) },
      fail: { id: 3, times: 1, error: timedOut },
    });
    const paused = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"] }, hooks(client))).id);
    assert.equal(paused.status, "interrupted");
    assert.equal(isRetryableTranscodeError(timedOut()), true);
    assert.deepEqual(idsOf(paused.opportunities), ["101"]);
    const done = await waitForTranscodeScan((await resumeTranscodeScan(paused.id, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.deepEqual(idsOf(done.opportunities).sort(), ["101", "301"]);
    assertOnce(done.opportunities);
    assertOnce(done.excluded);
  });

  test("a cached run from before these fields still loads", async () => {
    await clearData();
    const data = process.env.GAPLIST_DATA;
    await fs.mkdir(data, { recursive: true });
    await fs.writeFile(path.join(data, "transcode-scan.json"), JSON.stringify({
      id: "old-scan",
      status: "done",
      startedAt: 1,
      checked: 1,
      total: 1,
      opportunities: [{
        groupId: 1,
        torrentId: 101,
        artist: "Sample Artist",
        title: "Only Twenty Four",
        sampleRateText: "96 kHz, converts to 48 kHz",
      }],
      excluded: [{ groupId: 2, torrentId: 201, reasons: ["This edition already has a 16-bit FLAC."] }],
    }));
    await fs.writeFile(path.join(data, "transcode-cache.json"), JSON.stringify({
      seedingOffset: 0,
      groups: {
        1: {
          complete: true,
          seenTorrentIds: ["101"],
          opportunities: [{ groupId: 1, torrentId: 101, artist: "Sample Artist", title: "Only Twenty Four" }],
        },
        2: { complete: true, seenTorrentIds: ["201"] },
        9: null,
      },
    }));
    const loaded = await latestTranscodeScan();
    assert.equal(loaded.id, "old-scan");
    assert.equal(loaded.status, "done");
    assert.equal(loaded.opportunities[0].title, "Only Twenty Four");
    assert.deepEqual(loaded.copyTorrentIds, ["101"]);
    assert.equal(Array.isArray(loaded.notes), true);
    assert.equal(loaded.excluded[0].reasons[0].includes("16-bit"), true);

    const client = new EdgeClient({
      seeding: [seed(1, 101), seed(2, 201), seed(4, 401)],
      groups: {
        1: groupOf(fixture.only24),
        2: groupOf(fixture.has16),
        4: release(4, "Fresh", [flac(401, { remasterCatalogueNumber: "SP-FRESH" })]),
      },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "2"), false);
    assert.equal(done.opportunities.some((item) => String(item.torrentId) === "401"), true);
    assert.equal(done.opportunities.some((item) => String(item.torrentId) === "101"), true);
  });
});

test("qBittorrent 429 and timeout can be resumed, and other failures stay generic", async () => {
  const password = "qbit-edge-password";
  const settings = { qbitUrl: "http://127.0.0.1:9", qbitUser: "gaplist", qbitPassword: password };
  const login = async () => ({
    ok: true,
    status: 200,
    text: async () => "Ok.",
    headers: { getSetCookie: () => ["SID=abc"] },
  });
  await assert.rejects(
    () => qbitTorrents(settings, async () => { throw Object.assign(new Error("connect timeout"), { name: "TimeoutError" }); }),
    (error) => {
      assert.equal(error.name, "TimeoutError");
      assert.equal(error.message, "qBittorrent timed out.");
      assert.equal(isRetryableTranscodeError(error), true);
      assert.equal(JSON.stringify(error.message).includes(password), false);
      return true;
    },
  );
  await assert.rejects(
    () => qbitTorrents(settings, async (url) => {
      if (String(url).endsWith("/auth/login")) return login();
      return { ok: false, status: 429, text: async () => "slow down", json: async () => [] };
    }),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.message, "qBittorrent asked Gaplist to wait.");
      assert.equal(String(error.message).includes(password), false);
      return true;
    },
  );
  await assert.rejects(
    () => qbitTorrents(settings, async () => { throw new Error("socket hang up"); }),
    (error) => {
      assert.equal(error.message, "Could not reach qBittorrent.");
      assert.equal(error.message.includes(password), false);
      return true;
    },
  );
});
