import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-fillable-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const { requestFillCheck } = await import("../src/gaplist/lib/trust-checks.js");
const {
  startFillableScan,
  waitForFillableScan,
  cancelFillableScan,
  resumeFillableScan,
  resetFillableState,
} = await import("../src/gaplist/lib/fillable.js");

function daysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function groupOf(overrides = {}) {
  return {
    id: 10,
    name: "Night Drive",
    year: 2012,
    recordLabel: "Sample Records",
    catalogueNumber: "SAMP-12",
    releaseTypeName: "Album",
    musicInfo: { artists: [{ name: "Artist A" }] },
    ...overrides,
  };
}

function torrentOf(overrides = {}) {
  return {
    id: 11,
    media: "CD",
    format: "FLAC",
    encoding: "Lossless",
    remasterYear: 2012,
    remasterTitle: "",
    remasterRecordLabel: "Sample Records",
    remasterCatalogueNumber: "SAMP-12",
    hasLog: true,
    hasCue: true,
    logScore: 100,
    logChecksum: true,
    reported: false,
    trumpable: false,
    time: daysAgo(10),
    ...overrides,
  };
}

function requestOf(overrides = {}) {
  return {
    requestId: 77,
    timeAdded: daysAgo(40),
    bounty: 1024 ** 3,
    categoryId: 1,
    artists: [[{ name: "Artist A" }]],
    title: "Night Drive",
    year: 2012,
    recordLabel: "Sample Records",
    catalogueNumber: "SAMP-12",
    releaseType: "Album",
    bitrateList: ["Lossless"],
    formatList: ["FLAC"],
    mediaList: ["CD"],
    logCue: "Log (100%) + Cue",
    needLogChecksum: true,
    isFilled: false,
    groupId: 10,
    ...overrides,
  };
}

test("a matching torrent fills the request", () => {
  const check = requestFillCheck(requestOf(), torrentOf(), groupOf());
  assert.equal(check.fills, true);
  assert.deepEqual(check.reasons, []);
});

test("format must be in the request allowed formats", () => {
  const check = requestFillCheck(requestOf(), torrentOf({ format: "MP3", encoding: "320" }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /FLAC/);
});

test("encoding must be in the request allowed bitrates", () => {
  const check = requestFillCheck(requestOf(), torrentOf({ encoding: "24bit Lossless" }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /Lossless/);
});

test("media must be in the request allowed media, and Any is accepted", () => {
  const miss = requestFillCheck(requestOf(), torrentOf({ media: "WEB" }), groupOf());
  assert.equal(miss.fills, false);
  assert.match(miss.reasons.join(" "), /CD/);
  const any = requestFillCheck(requestOf({ mediaList: ["Any"], formatList: ["Any"], bitrateList: ["Any"] }), torrentOf({ media: "WEB" }), groupOf());
  assert.equal(any.fills, true);
});

test("a request that needs a log rejects a torrent with none", () => {
  const check = requestFillCheck(requestOf({ logCue: "Log", needLogChecksum: false }), torrentOf({ hasLog: false, logScore: 0, hasCue: false, logChecksum: false }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /needs a log/);
});

test("a request that needs a 100% log keeps the torrent score in the reason", () => {
  const check = requestFillCheck(requestOf({ needLogChecksum: false, logCue: "Log (100%)" }), torrentOf({ logScore: 95, hasCue: false }), groupOf());
  assert.equal(check.fills, false);
  assert.equal(check.reasons.includes("request needs 100% log; torrent has 95%"), true);
});

test("a request that needs a cue rejects a torrent with none", () => {
  const check = requestFillCheck(requestOf({ logCue: "Cue", needLogChecksum: false }), torrentOf({ hasCue: false }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /cue/);
});

test("a request that needs a checksum rejects a log without a valid checksum", () => {
  const check = requestFillCheck(requestOf({ logCue: "Log", needLogChecksum: true }), torrentOf({ logChecksum: false, hasCue: false }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /checksum/);
});

test("a named record label must match after label normalization", () => {
  const check = requestFillCheck(requestOf({ recordLabel: "Sample Records Ltd" }), torrentOf({ remasterRecordLabel: "The Sample" }), groupOf({ recordLabel: "The Sample" }));
  assert.equal(check.fills, true);
  const miss = requestFillCheck(requestOf({ recordLabel: "Other Label" }), torrentOf(), groupOf());
  assert.equal(miss.fills, false);
  assert.match(miss.reasons.join(" "), /label/);
});

test("a named catalogue number must match the existing catalogue comparison", () => {
  const miss = requestFillCheck(requestOf({ catalogueNumber: "OTHER-99" }), torrentOf(), groupOf());
  assert.equal(miss.fills, false);
  assert.match(miss.reasons.join(" "), /catalogue/);
  const same = requestFillCheck(requestOf({ catalogueNumber: "SAMP 12" }), torrentOf({ remasterCatalogueNumber: "SAMP-12" }), groupOf());
  assert.equal(same.fills, true);
});

test("a named year must equal the remaster year, or the group year when there is no remaster year", () => {
  const remaster = requestFillCheck(requestOf({ year: 2012 }), torrentOf({ remasterYear: 2018 }), groupOf({ year: 2012 }));
  assert.equal(remaster.fills, false);
  assert.match(remaster.reasons.join(" "), /2012/);
  const groupYear = requestFillCheck(requestOf({ year: 2012 }), torrentOf({ remasterYear: 0 }), groupOf({ year: 2012 }));
  assert.equal(groupYear.fills, true);
});

test("release type must match when the request specifies one", () => {
  const check = requestFillCheck(requestOf({ releaseType: "EP" }), torrentOf(), groupOf({ releaseTypeName: "Album" }));
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /EP/);
});

test("a reported torrent does not fill unless the request allows it", () => {
  const check = requestFillCheck(requestOf(), torrentOf({ reported: true }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /reported/);
  const allowed = requestFillCheck(requestOf({ allowReported: true }), torrentOf({ reported: true }), groupOf());
  assert.equal(allowed.fills, true);
});

test("a trumpable torrent does not fill unless the request allows it", () => {
  const check = requestFillCheck(requestOf(), torrentOf({ trumpable: true }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /trumpable/);
});

test("a lossy master or lossy web torrent does not fill unless the request allows it", () => {
  const master = requestFillCheck(requestOf(), torrentOf({ lossyMaster: true }), groupOf());
  assert.equal(master.fills, false);
  assert.match(master.reasons.join(" "), /lossy master/);
  const web = requestFillCheck(requestOf(), torrentOf({ lossyWeb: true }), groupOf());
  assert.equal(web.fills, false);
  assert.match(web.reasons.join(" "), /lossy web/);
  const allowed = requestFillCheck(requestOf({ allowLossyWeb: true }), torrentOf({ lossyWeb: true }), groupOf());
  assert.equal(allowed.fills, true);
});

test("by default the torrent must have been uploaded after the request was created", () => {
  const check = requestFillCheck(requestOf({ timeAdded: daysAgo(5) }), torrentOf({ time: daysAgo(10) }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /before the request/);
  const allowed = requestFillCheck(requestOf({ timeAdded: daysAgo(5) }), torrentOf({ time: daysAgo(10) }), groupOf(), { requireAfterRequest: false });
  assert.equal(allowed.fills, true);
});

test("Not On Label is treated as an unnamed label", () => {
  const check = requestFillCheck(requestOf({ recordLabel: "Not On Label" }), torrentOf(), groupOf());
  assert.equal(check.fills, true);
});

test("a numeric release type uses releaseTypeName", () => {
  const check = requestFillCheck(requestOf({ releaseType: 1, releaseTypeName: "Album" }), torrentOf(), groupOf({ releaseTypeName: "Album" }));
  assert.equal(check.fills, true);
  const miss = requestFillCheck(requestOf({ releaseType: 5, releaseTypeName: "EP" }), torrentOf(), groupOf({ releaseTypeName: "Album" }));
  assert.equal(miss.fills, false);
  assert.match(miss.reasons.join(" "), /EP/);
});

test("a minimum log score below 100 is enforced on CD torrents", () => {
  const check = requestFillCheck(requestOf({ logCue: "Log", needLog: true, minLogScore: 90, needLogChecksum: false }), torrentOf({ logScore: 80, hasCue: false }), groupOf());
  assert.equal(check.fills, false);
  assert.match(check.reasons.join(" "), /log score 90/);
  const pass = requestFillCheck(requestOf({ logCue: "Log", needLog: true, minLogScore: 90, needLogChecksum: false }), torrentOf({ logScore: 95, hasCue: false }), groupOf());
  assert.equal(pass.fills, true);
});

test("CD log and cue requirements are skipped for a WEB torrent", () => {
  const check = requestFillCheck(
    requestOf({ mediaList: ["CD", "WEB"], logCue: "Log (100%) + Cue", needLogChecksum: true }),
    torrentOf({ media: "WEB", hasLog: false, hasCue: false, logScore: 0, logChecksum: false }),
    groupOf(),
  );
  assert.equal(check.fills, true);
});

class RedactedFixture {
  constructor({ uploads = [], groups = {}, requests = [], requestPages = null, linked = {}, views = {} } = {}) {
    this.uploads = uploads;
    this.groups = groups;
    this.requests = requests;
    this.requestPages = requestPages;
    this.linked = linked;
    this.views = views;
    this.calls = [];
    this.holdGroup = null;
    this.releaseHold = null;
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params, signal) {
    this.calls.push({ ...params });
    if (!["index", "user_torrents", "torrentgroup", "requests", "request"].includes(params.action)) {
      throw new Error(`Unexpected action ${params.action}`);
    }
    if (params.action === "index") return { id: 9 };
    if (params.action === "user_torrents") {
      assert.equal(params.type, "uploaded");
      assert.equal(String(params.id), "9");
      const offset = Number(params.offset) || 0;
      const limit = Number(params.limit) || 500;
      return { uploaded: this.uploads.slice(offset, offset + limit), total: this.uploads.length };
    }
    if (params.action === "requests") {
      if (params.groupid) return { results: this.linked[String(params.groupid)] || [] };
      if (this.requestPages) {
        const page = Number(params.page) || 1;
        return this.requestPages[page - 1] || { results: [], pages: this.requestPages.length, currentPage: page };
      }
      return { results: this.requests, pages: 1, currentPage: 1 };
    }
    if (params.action === "request") {
      const found = this.views[String(params.id)]
        || this.requests.find((request) => String(request.requestId) === String(params.id))
        || Object.values(this.linked).flat().find((request) => String(request.requestId) === String(params.id));
      if (!found) throw new Error(`No request ${params.id}`);
      return found;
    }
    if (this.holdGroup && String(params.id) === String(this.holdGroup)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("Fillable search stopped."), { name: "AbortError" }));
        }, { once: true });
      });
    }
    const found = this.groups[String(params.id)];
    if (!found) throw new Error(`No group ${params.id}`);
    return found;
  }
}

function hooks(client) {
  return { clients: { redacted: client } };
}

async function clearData() {
  resetFillableState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
}

function fixtureClient(extra = {}) {
  return new RedactedFixture({
    uploads: [{ groupId: 10, torrentId: 11, name: "Night Drive", artistName: "Artist A", time: daysAgo(10) }],
    groups: { 10: { group: groupOf(), torrents: [torrentOf()], requests: [requestOf()] } },
    requests: [requestOf({ groupId: 0 })],
    linked: { 10: [requestOf()] },
    ...extra,
  });
}

describe("fillable search jobs", { concurrency: false }, () => {
  test("uploads come from paged user_torrents using the index user id", async () => {
    await clearData();
    const uploads = Array.from({ length: 501 }, (_, index) => ({
      groupId: 10,
      torrentId: 11,
      name: "Night Drive",
      artistName: "Artist A",
      time: daysAgo(3),
    }));
    const client = fixtureClient({ uploads });
    const started = await startFillableScan({ days: 90 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.status, "done");
    const pages = client.calls.filter((call) => call.action === "user_torrents");
    assert.equal(pages.length, 2);
    assert.equal(pages[0].offset, 0);
    assert.equal(pages[1].offset, 500);
    assert.equal(client.calls[0].action, "index");
    assert.equal(done.fillable.length, 1);
    assert.equal(done.fillable[0].permalink, "https://redacted.sh/torrents.php?torrentid=11");
  });

  test("the default 90 day filter skips older uploads", async () => {
    await clearData();
    const client = new RedactedFixture({
      uploads: [
        { groupId: 10, torrentId: 11, name: "Night Drive", artistName: "Artist A", time: daysAgo(10) },
        { groupId: 20, torrentId: 21, name: "Old Record", artistName: "Artist A", time: daysAgo(120) },
      ],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()], requests: [requestOf()] },
        20: { group: groupOf({ id: 20, name: "Old Record" }), torrents: [torrentOf({ id: 21, time: daysAgo(120) })], requests: [requestOf({ requestId: 88, title: "Old Record", groupId: 20 })] },
      },
      requests: [requestOf({ groupId: 0 })],
      linked: { 10: [requestOf()], 20: [requestOf({ requestId: 88, title: "Old Record", groupId: 20 })] },
    });
    const started = await startFillableScan({}, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.days, 90);
    assert.deepEqual(done.fillable.map((item) => item.torrentId), [11]);
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "20"), false);
  });

  test("a blank days field keeps the default of 90", async () => {
    await clearData();
    const client = fixtureClient();
    const started = await startFillableScan({ days: "" }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.days, 90);
  });

  test("uploads without a time are filtered by the torrent upload time", async () => {
    await clearData();
    const client = new RedactedFixture({
      uploads: [
        { groupId: 10, torrentId: 11, name: "Night Drive", artistName: "Artist A" },
        { groupId: 20, torrentId: 21, name: "Old Record", artistName: "Artist A" },
      ],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()], requests: [requestOf()] },
        20: { group: groupOf({ id: 20, name: "Old Record" }), torrents: [torrentOf({ id: 21, time: daysAgo(120) })], requests: [requestOf({ requestId: 88, title: "Old Record", groupId: 20 })] },
      },
      requests: [requestOf({ groupId: 0, recordLabel: "", catalogueNumber: "", year: 0, releaseType: null, logCue: "", needLogChecksum: false })],
    });
    const started = await startFillableScan({}, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "20"), true);
    assert.deepEqual(done.fillable.map((item) => item.torrentId), [11]);
  });

  test("group-linked requests are used before the artist and title search", async () => {
    await clearData();
    const linked = requestOf({ requestId: 77, title: "Night Drive", groupId: 10 });
    const searched = requestOf({ requestId: 78, title: "Night Drive", groupId: 0, recordLabel: "", catalogueNumber: "", year: 0, releaseType: null, logCue: "", needLogChecksum: false });
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf()], requests: [linked] } },
      requests: [searched],
      linked: { 10: [linked] },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    const requestCalls = client.calls.filter((call) => call.action === "requests");
    assert.equal(requestCalls.some((call) => call.groupid), false);
    assert.match(String(requestCalls[0].search), /Artist A/);
    assert.match(String(requestCalls[0].search), /Night Drive/);
    assert.deepEqual(done.fillable.map((item) => item.requestId).sort(), [77, 78]);
  });

  test("sparse group-linked requests are loaded in full before the fill check", async () => {
    await clearData();
    const sparse = { requestId: 77, categoryId: 1, title: "Night Drive", year: 2012, timeAdded: daysAgo(40), bounty: 1024 ** 3 };
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ logScore: 95 })], requests: [sparse] } },
      requests: [],
      views: { 77: requestOf() },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "77"), true);
    assert.equal(done.fillable.length, 0);
    assert.equal(done.almost.length, 1);
    assert.equal(done.almost[0].missing, "request needs 100% log; torrent has 95%");
  });

  test("a multi-artist group matches a request credited to one of those artists", async () => {
    await clearData();
    const client = fixtureClient({
      groups: {
        10: {
          group: groupOf({ musicInfo: { artists: [{ name: "Artist A" }, { name: "Artist B" }] } }),
          torrents: [torrentOf()],
          requests: [],
        },
      },
      requests: [requestOf({ groupId: 0, artists: [[{ name: "Artist B" }]], recordLabel: "", catalogueNumber: "", year: 0, releaseType: null, logCue: "", needLogChecksum: false })],
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.fillable.length, 1);
    assert.equal(done.fillable[0].requestId, 77);
  });

  test("an upload missing from the torrent group is skipped", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ id: 12 })], requests: [requestOf()] } },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.fillable.length, 0);
    assert.equal(done.almost.length, 0);
  });

  test("request lookups for a group are reused for 24 hours", async () => {
    await clearData();
    const client = fixtureClient();
    const first = await startFillableScan({ days: 0 }, hooks(client));
    await waitForFillableScan(first.id);
    const firstRequests = client.calls.filter((call) => call.action === "requests").length;
    assert.ok(firstRequests >= 1);
    resetFillableState();
    const second = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(second.id);
    const secondRequests = client.calls.filter((call) => call.action === "requests").length;
    assert.equal(secondRequests, firstRequests);
    assert.equal(done.fillable.length, 1);
  });

  test("a torrent that misses one requirement is listed as almost", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ logScore: 95 })] } },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.fillable.length, 0);
    assert.equal(done.almost.length, 1);
    assert.equal(done.almost[0].missing, "request needs 100% log; torrent has 95%");
  });

  test("the API call cap pauses the run so it can resume", async () => {
    await clearData();
    const client = fixtureClient();
    const started = await startFillableScan({ days: 0, maxApiCalls: 3 }, hooks(client));
    const paused = await waitForFillableScan(started.id);
    assert.equal(paused.status, "interrupted");
    assert.match(paused.message, /API limit/);
    assert.equal(paused.apiCalls, 3);
    const resumed = await resumeFillableScan(paused.id, hooks(client));
    const done = await waitForFillableScan(resumed.id);
    assert.equal(done.status, "done");
    assert.equal(done.fillable.length, 1);
  });

  test("stop pauses the search and resume finishes the remaining groups", async () => {
    await clearData();
    const client = new RedactedFixture({
      uploads: [
        { groupId: 10, torrentId: 11, name: "Night Drive", artistName: "Artist A", time: daysAgo(4) },
        { groupId: 20, torrentId: 21, name: "Night Drive", artistName: "Artist A", time: daysAgo(4) },
      ],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()], requests: [] },
        20: { group: groupOf({ id: 20 }), torrents: [torrentOf({ id: 21 })], requests: [] },
      },
      requests: [requestOf({ groupId: 0, recordLabel: "", catalogueNumber: "", year: 0, releaseType: null, logCue: "", needLogChecksum: false })],
      linked: {},
    });
    client.holdGroup = 20;
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const sawHold = await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (client.releaseHold && client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "10")) {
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
    cancelFillableScan(started.id);
    client.releaseHold();
    const stopped = await waitForFillableScan(started.id);
    assert.equal(stopped.status, "cancelled");
    client.holdGroup = null;
    const resumed = await resumeFillableScan(started.id, hooks(client));
    const done = await waitForFillableScan(resumed.id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.fillable.map((item) => item.torrentId).sort(), [11, 21]);
  });

  test("a group with one torrent object still finds the upload", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrent: torrentOf(), requests: [requestOf()] } },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.fillable.length, 1);
    assert.equal(done.fillable[0].torrentId, 11);
  });

  test("request search keeps looking through later pages", async () => {
    await clearData();
    const later = requestOf({ requestId: 88, groupId: 0, recordLabel: "", catalogueNumber: "", year: 0, releaseType: null, logCue: "", needLogChecksum: false });
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf()], requests: [] } },
      requests: [],
      requestPages: [
        { results: [requestOf({ requestId: 99, title: "Other Album", groupId: 0 })], pages: 2, currentPage: 1 },
        { results: [later], pages: 2, currentPage: 2 },
      ],
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(client.calls.some((call) => call.action === "requests" && Number(call.page) === 2), true);
    assert.deepEqual(done.fillable.map((item) => item.requestId), [88]);
  });

  test("a sparse searched request is loaded before the fill check", async () => {
    await clearData();
    const sparse = { requestId: 77, categoryId: 1, title: "Night Drive", year: 2012, timeAdded: daysAgo(40), bounty: 1024 ** 3, artists: [[{ name: "Artist A" }]], groupId: 0, isFilled: false };
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ media: "WEB", hasLog: false, hasCue: false, logScore: 0, logChecksum: false })], requests: [] } },
      requests: [sparse],
      views: { 77: requestOf({ groupId: 0 }) },
    });
    const started = await startFillableScan({ days: 0 }, hooks(client));
    const done = await waitForFillableScan(started.id);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "77"), true);
    assert.equal(done.fillable.length, 0);
  });

  test("the search stays read-only", async () => {
    await clearData();
    const client = fixtureClient();
    const started = await startFillableScan({ days: 0 }, hooks(client));
    await waitForFillableScan(started.id);
    assert.equal(client.calls.some((call) => !["index", "user_torrents", "torrentgroup", "requests", "request"].includes(call.action)), false);
  });
});

test("the Fillable page shows the request, permalink, and Almost list", async () => {
  const html = await fs.readFile(new URL("../webui/fillable.html", import.meta.url), "utf8");
  const js = await fs.readFile(new URL("../webui/fillable.js", import.meta.url), "utf8");
  assert.match(html, /Fillable by me/);
  assert.match(html, /Almost/);
  assert.match(html, /id="fillable-after"[^>]*checked/);
  assert.match(html, /value="90"/);
  assert.match(html, /value="300"/);
  assert.match(js, /Open request/);
  assert.match(js, /Copy permalink/);
  assert.match(js, /about \$\{seconds\}s left|about \$\{minutes\} min left/);
  const server = await fs.readFile(new URL("../src/gaplist/server.js", import.meta.url), "utf8");
  assert.match(server, /\/api\/fillable/);
  assert.match(server, /data-fillable-link/);
});
