import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-transcode-speed-"));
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
const { qbitTorrents, redTorrentIdFromComment } = await import("../src/gaplist/lib/qbit.js");

function hooks(client, extra = {}) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
    ...extra,
  };
}

function torrent(id, extra = {}) {
  return {
    id,
    torrentId: id,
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
    ...extra,
  };
}

function groupEntry(id, name, torrents, artist = "Sample Artist") {
  return {
    group: {
      id,
      name,
      year: 2020,
      recordLabel: "Sample",
      catalogueNumber: "SP-01",
      musicInfo: { artists: [{ name: artist }] },
    },
    torrents,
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
    if (params.action === "user_torrents") return { seeding: this.seeding, total: this.seeding.length };
    if (params.action === "browse") return { results: this.browse };
    if (params.action === "requests") return { results: this.requests };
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

function actions(client, action) {
  return client.calls.filter((call) => call.action === action);
}

describe("transcode scanner speed", { concurrency: false }, () => {
  test("a browsed group whose 24-bit already has a same-edition 16-bit makes no torrentgroup call", async () => {
    await clearData();
    const twentyFour = torrent(801);
    const sixteen = torrent(802, { encoding: "Lossless", description: "16-bit" });
    const client = new RedactedFixture({
      browse: [{
        groupId: 8,
        groupName: "Already Sixteen",
        groupYear: 2020,
        torrents: [twentyFour, sixteen],
      }],
      groups: { 8: groupEntry(8, "Already Sixteen", [twentyFour, sixteen]) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(actions(client, "torrentgroup").length, 0);
    assert.equal(done.opportunities.length, 0);
    const cache = JSON.parse(await fs.readFile(path.join(process.env.GAPLIST_DATA, "transcode-cache.json"), "utf8"));
    assert.equal(cache.groups["8"].complete, true);
    assert.deepEqual(cache.groups["8"].sixteenBitIds, ["801"]);
  });

  test("browse data missing edition fields still uses torrentgroup", async () => {
    await clearData();
    const twentyFour = torrent(101);
    const client = new RedactedFixture({
      browse: [{ groupId: 1, groupName: "Only Twenty Four" }],
      groups: { 1: groupEntry(1, "Only Twenty Four", [twentyFour]) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.opportunities[0].torrentId, 101);
    assert.equal(actions(client, "torrentgroup").length, 1);
  });

  test("a near-identical 16-bit edition is still checked with torrentgroup", async () => {
    await clearData();
    const twentyFour = torrent(901, { remasterRecordLabel: "Eremite", remasterCatalogueNumber: "MTE-55" });
    const sixteen = torrent(902, {
      encoding: "Lossless",
      remasterRecordLabel: "Eremite Records",
      remasterCatalogueNumber: "MTE-55",
    });
    const client = new RedactedFixture({
      browse: [{
        groupId: 9,
        groupName: "Near Edition",
        groupYear: 2020,
        torrents: [twentyFour, sixteen],
      }],
      groups: { 9: groupEntry(9, "Near Edition", [twentyFour, sixteen]) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["browse"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(actions(client, "torrentgroup").length, 1);
    assert.equal(done.opportunities.length, 1);
    assert.match(done.opportunities[0].warnings.join(" "), /near-identical edition/);
  });

  test("an excluded group makes no comments call", async () => {
    await clearData();
    const twentyFour = torrent(201);
    const sixteen = torrent(202, { encoding: "Lossless" });
    const client = new RedactedFixture({
      seeding: [{ groupId: 2, torrentId: 201, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 2: groupEntry(2, "Already Sixteen", [twentyFour, sixteen]) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.opportunities.length, 0);
    assert.equal(actions(client, "comments").length, 0);
    assert.equal(done.apiCallsByAction.comments, 0);
  });

  test("a possible opportunity still fetches comments", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: groupEntry(1, "Only Twenty Four", [torrent(101)]) },
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(done.opportunities.length, 1);
    assert.equal(actions(client, "comments").length, 1);
  });

  test("a qbit torrent with a RED comment link is matched without a download call", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [{ groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" }],
      groups: { 1: groupEntry(1, "Only Twenty Four", [torrent(101, { infoHash: "" })]) },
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
    assert.equal(done.opportunities[0].filesLabel, "Seeding, files present");
    assert.equal(downloads, 0);
    assert.equal(done.downloadsAvoided, 1);
    assert.equal(done.apiCallsByAction.download, 0);
  });

  test("qBittorrent reads a RED comment from torrents/info and from properties for RED categories", async () => {
    const hashA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const hashB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const calls = [];
    const listed = await qbitTorrents({
      qbitUrl: "http://127.0.0.1:8080",
      qbitUser: "gaplist",
      qbitPassword: "secret",
    }, async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.endsWith("/auth/login")) {
        return { ok: true, status: 200, text: async () => "Ok.", headers: { getSetCookie: () => ["SID=abc"] } };
      }
      if (href.endsWith("/auth/logout")) return { ok: true, status: 200, text: async () => "", headers: { getSetCookie: () => [] } };
      if (href.includes("/torrents/info")) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { hash: hashA, progress: 1, state: "uploading", comment: "https://redacted.sh/torrents.php?id=1&torrentid=101" },
            { hash: hashB, progress: 1, state: "stalledUP", category: "RED", comment: "" },
          ]),
        };
      }
      if (href.includes("/torrents/properties") && href.includes(hashB)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ comment: "https://redacted.sh/torrents.php?torrentid=202" }),
        };
      }
      throw new Error(`unexpected ${href}`);
    });
    assert.equal(redTorrentIdFromComment("https://redacted.sh/torrents.php?id=1&torrentid=101"), "101");
    assert.equal(listed.byRedId.get("101").state, "uploading");
    assert.equal(listed.byRedId.get("202").hash, hashB);
    assert.equal(calls.some((href) => href.includes("/torrents/properties") && href.includes(hashA)), false);
    assert.equal(calls.some((href) => href.includes("/torrents/properties") && href.includes(hashB)), true);
  });

  test("opportunities by the same artist reuse one requests search", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: {
        1: groupEntry(1, "Only Twenty Four", [torrent(101)]),
        3: groupEntry(3, "Other Pressing", [torrent(301, { remasterYear: 2011, remasterCatalogueNumber: "SP-03" })]),
      },
      requests: [{
        requestId: 55,
        title: "Only Twenty Four",
        categoryId: 1,
        year: 2020,
        bounty: 0,
        artists: [[{ name: "Sample Artist" }]],
      }],
    });
    const done = await waitForTranscodeScan((await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client))).id);
    assert.equal(actions(client, "requests").length, 1);
    assert.equal(done.opportunities.find((item) => item.torrentId === 101).openRequests[0].requestId, 55);
    assert.equal(done.apiCallsByAction.requests, 1);
  });

  test("a checked group is written to the cache before the run finishes", async () => {
    await clearData();
    const client = new RedactedFixture({
      seeding: [
        { groupId: 1, torrentId: 101, format: "FLAC", encoding: "24bit Lossless" },
        { groupId: 3, torrentId: 301, format: "FLAC", encoding: "24bit Lossless" },
      ],
      groups: {
        1: groupEntry(1, "Only Twenty Four", [torrent(101)]),
        3: groupEntry(3, "Other Pressing", [torrent(301)]),
      },
    });
    client.holdGroup = 3;
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client));
    const sawHold = await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (client.releaseHold) {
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
    const mid = await getTranscodeScan(started.id);
    assert.equal(mid.checked, 1);
    const cachePath = path.join(process.env.GAPLIST_DATA, "transcode-cache.json");
    const startedWait = Date.now();
    let midCache = "";
    while (Date.now() - startedWait < 4000) {
      midCache = await fs.readFile(cachePath, "utf8").catch(() => "");
      if (midCache.includes("\"1\"")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(midCache.includes("\"1\""), true);
    client.releaseHold();
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    const cache = JSON.parse(await fs.readFile(cachePath, "utf8"));
    assert.equal(cache.groups["1"].complete, true);
    assert.equal(cache.groups["3"].complete, true);
    assert.equal(done.apiCallsByAction.torrentgroup, 2);
    assert.match(
      `Checked ${done.checked} groups with ${done.apiCalls} Redacted calls (torrentgroup ${done.apiCallsByAction.torrentgroup}, comments ${done.apiCallsByAction.comments}, requests ${done.apiCallsByAction.requests}, download ${done.apiCallsByAction.download}, browse ${done.apiCallsByAction.browse}, user_torrents ${done.apiCallsByAction.user_torrents}), 0s.`,
      /^Checked 2 groups with \d+ Redacted calls \(torrentgroup 2, comments 2, requests 1, download 0, browse 0, user_torrents 1\), 0s\.$/,
    );
  });
});
