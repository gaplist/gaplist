import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-snipe-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const { groupMatchesRequest } = await import("../src/gaplist/lib/snipe.js");
const {
  startSnipeScan,
  waitForSnipeScan,
  cancelSnipeScan,
  resumeSnipeScan,
  resetSnipePosition,
  resetSnipeState,
  getSnipeScan,
} = await import("../src/gaplist/lib/snipe.js");

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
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
    username: "other-user",
    userId: 44,
    time: hoursAgo(48),
    ...overrides,
  };
}

function requestOf(overrides = {}) {
  return {
    requestId: 77,
    timeAdded: hoursAgo(72),
    bounty: 2 * 1024 ** 3,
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

class RedactedFixture {
  constructor({ requests = [], pages = null, groups = {}, browse = {}, views = {}, username = "me", userId = 9 } = {}) {
    this.requests = requests;
    this.pages = pages;
    this.groups = groups;
    this.browse = browse;
    this.views = views;
    this.username = username;
    this.userId = userId;
    this.calls = [];
    this.holdRequest = null;
    this.releaseHold = null;
    this.tracker = { id: "redacted", name: "Redacted", baseUrl: "https://redacted.sh" };
  }

  async request(params, signal) {
    this.calls.push({ ...params });
    if (!["index", "requests", "request", "browse", "torrentgroup"].includes(params.action)) {
      throw new Error(`Unexpected action ${params.action}`);
    }
    if (params.action === "index") return { id: this.userId, username: this.username };
    if (params.action === "requests") {
      const page = Number(params.page) || 1;
      if (this.pages) return this.pages[page - 1] || { results: [], pages: this.pages.length, currentPage: page };
      return { results: this.requests, pages: 1, currentPage: 1 };
    }
    if (params.action === "request") {
      const found = this.views[String(params.id)]
        || this.requests.find((request) => String(request.requestId) === String(params.id))
        || (this.pages || []).flatMap((page) => page.results || []).find((request) => String(request.requestId) === String(params.id));
      if (!found) throw new Error(`No request ${params.id}`);
      return found;
    }
    if (params.action === "browse") {
      const key = `${params.artistname || ""}|${params.groupname || ""}`;
      const found = this.browse[key] || this.browse.default || [];
      if (found && Array.isArray(found.pages)) {
        const page = Number(params.page) || 1;
        return found.pages[page - 1] || { results: [], pages: found.pages.length, currentPage: page };
      }
      return { results: Array.isArray(found) ? found : [], pages: 1 };
    }
    if (this.holdRequest && String(params.id) === String(this.holdRequest)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("Request sniping stopped."), { name: "AbortError" }));
        }, { once: true });
      });
    }
    const found = this.groups[String(params.id)];
    if (!found) throw new Error("bad id parameter");
    return found;
  }
}

function hooks(client) {
  return { clients: { redacted: client } };
}

async function clearData() {
  resetSnipeState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
}

function pagedCatalog(pageCount = 3, pageSize = 50) {
  const pages = [];
  const groups = {};
  const views = {};
  for (let page = 1; page <= pageCount; page += 1) {
    const results = [];
    for (let row = 0; row < pageSize; row += 1) {
      const n = (page - 1) * pageSize + row + 1;
      const request = requestOf({ requestId: n, groupId: 1000 + n, title: `Album ${n}` });
      results.push(request);
      views[n] = request;
      groups[1000 + n] = {
        group: groupOf({ id: 1000 + n, name: `Album ${n}` }),
        torrents: [torrentOf({ id: 2000 + n })],
      };
    }
    pages.push({ results, pages: pageCount, currentPage: page });
  }
  return { pages, groups, views };
}

function fixtureClient(extra = {}) {
  return new RedactedFixture({
    requests: [requestOf()],
    groups: { 10: { group: groupOf(), torrents: [torrentOf()] } },
    views: { 77: requestOf() },
    ...extra,
  });
}

test("a request and group match on normalized artist and title", () => {
  assert.equal(groupMatchesRequest(requestOf(), groupOf()), true);
  assert.equal(groupMatchesRequest(requestOf(), groupOf({ name: "Other Album", musicInfo: { artists: [{ name: "Artist A" }] } })), false);
  assert.equal(groupMatchesRequest(requestOf({ artists: [] }), groupOf()), true);
});

describe("request sniping jobs", { concurrency: false }, () => {
  test("open requests are paged with show filled off and highest bounty first", async () => {
    await clearData();
    const client = fixtureClient({
      pages: [
        { results: [requestOf()], pages: 2, currentPage: 1 },
        { results: [requestOf({ requestId: 78, title: "Night Drive", bounty: 1024 ** 3 })], pages: 2, currentPage: 2 },
      ],
      views: { 77: requestOf(), 78: requestOf({ requestId: 78, bounty: 1024 ** 3 }) },
    });
    const started = await startSnipeScan({}, hooks(client));
    const done = await waitForSnipeScan(started.id);
    assert.equal(done.status, "done");
    const pages = client.calls.filter((call) => call.action === "requests");
    assert.equal(pages.length, 2);
    assert.equal(Object.hasOwn(pages[0], "show_filled"), false);
    assert.equal(pages[0].order, "bounty");
    assert.equal(pages[0].sort, "desc");
    assert.equal(pages[1].page, 2);
    assert.deepEqual(done.snipeable.map((item) => item.requestId), [77, 78]);
  });

  test("a CD FLAC 100% log and cue request is not matched by WEB FLAC or a 95% log", async () => {
    await clearData();
    const web = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ media: "WEB", hasLog: false, hasCue: false, logScore: 0, logChecksum: false })] } },
    });
    const webDone = await waitForSnipeScan((await startSnipeScan({}, hooks(web))).id);
    assert.equal(webDone.snipeable.length, 0);
    assert.equal(webDone.wait.length, 0);

    await clearData();
    const log = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ logScore: 95 })] } },
    });
    const logDone = await waitForSnipeScan((await startSnipeScan({}, hooks(log))).id);
    assert.equal(logDone.snipeable.length, 0);
  });

  test("a request for label X is not matched by label Y", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf({ recordLabel: "Other Label" }), torrents: [torrentOf({ remasterRecordLabel: "Other Label" })] } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.snipeable.length, 0);
  });

  test("a torrent uploaded 3 hours ago goes to Wait, not Snipeable", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ time: hoursAgo(3) })] } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.snipeable.length, 0);
    assert.equal(done.wait.length, 1);
    assert.match(done.wait[0].waitText, /^fillable in \d+h$/);
  });

  test("a torrent uploaded before the request is excluded when that setting is on", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ timeAdded: hoursAgo(10) })],
      views: { 77: requestOf({ timeAdded: hoursAgo(10) }) },
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ time: hoursAgo(48) })] } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.snipeable.length, 0);
    const allowed = await waitForSnipeScan((await startSnipeScan({ requireAfterRequest: false, recheck: true }, hooks(client))).id);
    assert.equal(allowed.snipeable.length, 1);
  });

  test("the user's own torrent is excluded", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ username: "me", userId: 9 })] } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.snipeable.length, 0);
    assert.equal(done.wait.length, 0);
  });

  test("an unlinked request searches browse by artist and title", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ groupId: 0 })],
      views: { 77: requestOf({ groupId: 0 }) },
      browse: {
        "Artist A|Night Drive": [{ groupId: 10, groupName: "Night Drive", artist: "Artist A" }],
      },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(client.calls.some((call) => call.action === "browse" && call.artistname === "Artist A" && call.groupname === "Night Drive"), true);
    assert.equal(done.snipeable.length, 1);
  });

  test("a filled request is dropped on the recheck before listing", async () => {
    await clearData();
    const client = fixtureClient({
      views: { 77: requestOf({ isFilled: true }) },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "77"), true);
    assert.equal(done.snipeable.length, 0);
  });

  test("requests checked in the last 24 hours are skipped unless Recheck is on", async () => {
    await clearData();
    const client = fixtureClient();
    await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    const firstGroups = client.calls.filter((call) => call.action === "torrentgroup").length;
    resetSnipeState();
    const second = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    const secondGroups = client.calls.filter((call) => call.action === "torrentgroup").length;
    assert.equal(secondGroups, firstGroups);
    assert.equal(second.snipeable.length, 1);
    resetSnipeState();
    const recheckCalls = client.calls.filter((call) => call.action === "request").length;
    await waitForSnipeScan((await startSnipeScan({ recheck: true }, hooks(client))).id);
    assert.ok(client.calls.filter((call) => call.action === "request").length > recheckCalls);
  });

  test("minimum bounty, media, and format filters skip other requests", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [
        requestOf({ requestId: 77, bounty: 2 * 1024 ** 3, mediaList: ["CD"], formatList: ["FLAC"] }),
        requestOf({ requestId: 88, bounty: 100, mediaList: ["WEB"], formatList: ["MP3"], groupId: 20, title: "Other" }),
      ],
    });
    const done = await waitForSnipeScan((await startSnipeScan({
      minBounty: 1024 ** 3,
      media: "CD",
      format: "FLAC",
    }, hooks(client))).id);
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "20"), false);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "88"), false);
    assert.equal(done.snipeable.length, 1);
  });

  test("the API call cap pauses the run so it can resume", async () => {
    await clearData();
    const client = fixtureClient();
    const paused = await waitForSnipeScan((await startSnipeScan({ maxApiCalls: 2 }, hooks(client))).id);
    assert.equal(paused.status, "interrupted");
    assert.match(paused.message, /API limit/);
    const done = await waitForSnipeScan((await resumeSnipeScan(paused.id, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.snipeable.length, 1);
  });

  test("stop pauses the search and resume finishes the remaining requests", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf(), requestOf({ requestId: 78, groupId: 20 })],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()] },
        20: { group: groupOf({ id: 20 }), torrents: [torrentOf({ id: 21 })] },
      },
      views: { 77: requestOf(), 78: requestOf({ requestId: 78, groupId: 20 }) },
    });
    client.holdRequest = 20;
    const started = await startSnipeScan({}, hooks(client));
    await new Promise((resolve, reject) => {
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
    cancelSnipeScan(started.id);
    client.releaseHold();
    const stopped = await waitForSnipeScan(started.id);
    assert.equal(stopped.status, "cancelled");
    client.holdRequest = null;
    const done = await waitForSnipeScan((await resumeSnipeScan(started.id, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.snipeable.length, 2);
  });

  test("a group with one torrent object is still checked", async () => {
    await clearData();
    const client = fixtureClient({
      groups: { 10: { group: groupOf(), torrent: torrentOf() } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.snipeable.length, 1);
    assert.equal(done.snipeable[0].torrentId, 11);
  });

  test("an unlinked request does not page through a short first browse page", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ groupId: 0 })],
      views: { 77: requestOf({ groupId: 0 }) },
      browse: {
        "Artist A|Night Drive": {
          pages: [
            { results: [{ groupId: 99, groupName: "Other Album", artist: "Artist A" }], pages: 2, currentPage: 1 },
            { results: [{ groupId: 10, groupName: "Night Drive", artist: "Artist A" }], pages: 2, currentPage: 2 },
          ],
        },
      },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(client.calls.filter((call) => call.action === "browse").length, 1);
    assert.equal(client.calls.some((call) => call.action === "browse" && Number(call.page) === 2), false);
    assert.equal(done.snipeable.length, 0);
  });

  test("changing the after-request setting does not reuse the previous skip cache", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ timeAdded: hoursAgo(10) })],
      views: { 77: requestOf({ timeAdded: hoursAgo(10) }) },
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ time: hoursAgo(48) })] } },
    });
    const first = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(first.snipeable.length, 0);
    resetSnipeState();
    const second = await waitForSnipeScan((await startSnipeScan({ requireAfterRequest: false }, hooks(client))).id);
    assert.equal(second.snipeable.length, 1);
  });

  test("a sparse request is loaded before fill checks", async () => {
    await clearData();
    const sparse = requestOf();
    delete sparse.formatList;
    delete sparse.bitrateList;
    delete sparse.mediaList;
    delete sparse.logCue;
    delete sparse.needLogChecksum;
    const client = fixtureClient({
      requests: [sparse],
      views: { 77: requestOf() },
      groups: { 10: { group: groupOf(), torrents: [torrentOf({ media: "WEB", hasLog: false, hasCue: false, logScore: 0, logChecksum: false })] } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "77"), true);
    assert.equal(done.snipeable.length, 0);
  });

  test("a missing linked group does not fail the search", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ groupId: 999 }), requestOf({ requestId: 78, groupId: 10 })],
      groups: { 10: { group: groupOf(), torrents: [torrentOf()] } },
      views: { 77: requestOf({ groupId: 999 }), 78: requestOf({ requestId: 78, groupId: 10 }) },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.deepEqual(done.snipeable.map((item) => item.requestId), [78]);
  });

  test("Requests to check = 30 fetches only page 1 and checks exactly 30", async () => {
    await clearData();
    const catalog = pagedCatalog();
    const client = new RedactedFixture(catalog);
    const done = await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30 }, hooks(client))).id);
    assert.equal(done.status, "done");
    assert.equal(done.checked, 30);
    assert.deepEqual(client.calls.filter((call) => call.action === "requests").map((call) => Number(call.page) || 1), [1]);
    assert.equal(done.listing.page, 1);
    assert.equal(done.listing.index, 30);
  });

  test("the next run continues at request 31 on page 1, then moves to page 2 when needed", async () => {
    await clearData();
    const catalog = pagedCatalog();
    const client = new RedactedFixture(catalog);
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30, recheck: true }, hooks(client))).id);
    resetSnipeState();
    const second = await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30, recheck: true }, hooks(client))).id);
    const secondPages = client.calls.filter((call) => call.action === "requests").slice(1).map((call) => Number(call.page) || 1);
    assert.deepEqual(secondPages, [1, 2]);
    assert.equal(second.checked, 30);
    const secondGroups = client.calls.filter((call) => call.action === "torrentgroup").slice(30).map((call) => Number(call.id));
    assert.equal(secondGroups[0], 1031);
    assert.equal(secondGroups.includes(1001), false);
    assert.equal(secondGroups.at(-1), 1060);
  });

  test("Start from the top goes back to page 1, request 1", async () => {
    await clearData();
    const catalog = pagedCatalog();
    const client = new RedactedFixture(catalog);
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30, recheck: true }, hooks(client))).id);
    await resetSnipePosition();
    resetSnipeState();
    const top = await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30, recheck: true }, hooks(client))).id);
    const topRequests = client.calls.filter((call) => call.action === "request").slice(30).map((call) => Number(call.id));
    assert.equal(top.listing.page, 1);
    assert.equal(topRequests[0], 1);
    assert.equal(top.checked, 30);
  });

  test("a request without a linked group whose title search has 10 result pages costs at most 2 browse calls", async () => {
    await clearData();
    const pages = Array.from({ length: 10 }, (_, index) => ({
      results: Array.from({ length: 50 }, (_, row) => ({
        groupId: index === 0 && row === 0 ? 10 : 9000 + index * 50 + row,
        groupName: index === 0 && row === 0 ? "Night Drive" : `Other ${index}-${row}`,
        artist: "Artist A",
      })),
      pages: 10,
      currentPage: index + 1,
    }));
    const client = fixtureClient({
      requests: [requestOf({ groupId: 0 })],
      views: { 77: requestOf({ groupId: 0 }) },
      browse: { "Artist A|Night Drive": { pages } },
    });
    const done = await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    const browseCalls = client.calls.filter((call) => call.action === "browse");
    assert.ok(browseCalls.length <= 2);
    assert.equal(browseCalls.some((call) => Number(call.page) > 2), false);
    assert.equal(done.snipeable.length, 1);
  });

  test("requests below the minimum bounty cost no calls", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [
        requestOf({ requestId: 88, bounty: 100, groupId: 20, title: "Cheap" }),
        requestOf(),
      ],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()] },
        20: { group: groupOf({ id: 20, name: "Cheap" }), torrents: [torrentOf({ id: 21 })] },
      },
      views: { 77: requestOf(), 88: requestOf({ requestId: 88, bounty: 100, groupId: 20, title: "Cheap" }) },
    });
    const done = await waitForSnipeScan((await startSnipeScan({ minBounty: 1024 ** 3 }, hooks(client))).id);
    assert.equal(client.calls.some((call) => ["torrentgroup", "browse", "request"].includes(call.action) && String(call.id) === "20"), false);
    assert.equal(client.calls.some((call) => call.action === "request" && String(call.id) === "88"), false);
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "10"), true);
    assert.equal(done.checked, 1);
  });

  test("no listing call includes show_filled", async () => {
    await clearData();
    const client = fixtureClient({
      pages: [
        { results: [requestOf()], pages: 2, currentPage: 1 },
        { results: [requestOf({ requestId: 78, groupId: 20 })], pages: 2, currentPage: 2 },
      ],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()] },
        20: { group: groupOf({ id: 20 }), torrents: [torrentOf({ id: 21 })] },
      },
      views: { 77: requestOf(), 78: requestOf({ requestId: 78, groupId: 20 }) },
    });
    await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    const listings = client.calls.filter((call) => call.action === "requests");
    assert.ok(listings.length >= 1);
    assert.equal(listings.every((call) => !Object.hasOwn(call, "show_filled")), true);
  });

  test("linked requests on a page are checked before unlinked ones", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf({ requestId: 78, groupId: 0, title: "Night Drive" }), requestOf()],
      views: { 77: requestOf(), 78: requestOf({ requestId: 78, groupId: 0 }) },
      browse: { "Artist A|Night Drive": [{ groupId: 10, groupName: "Night Drive", artist: "Artist A" }] },
    });
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 10 }, hooks(client))).id);
    const work = client.calls.filter((call) => call.action === "torrentgroup" || call.action === "browse");
    assert.equal(work[0].action, "torrentgroup");
    assert.equal(String(work[0].id), "10");
    assert.equal(work.some((call) => call.action === "browse"), true);
  });

  test("cached skips do not count toward Requests to check and cost no calls", async () => {
    await clearData();
    const catalog = pagedCatalog();
    const client = new RedactedFixture(catalog);
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30 }, hooks(client))).id);
    await resetSnipePosition();
    resetSnipeState();
    const before = client.calls.length;
    const second = await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 10 }, hooks(client))).id);
    const extra = client.calls.slice(before);
    assert.equal(second.fromCache, 30);
    assert.equal(second.checked, 10);
    assert.equal(extra.some((call) => call.action === "torrentgroup" && Number(call.id) <= 1030), false);
    assert.equal(extra.filter((call) => call.action === "torrentgroup")[0].id, 1031);
  });

  test("changing the order starts from the top", async () => {
    await clearData();
    const catalog = pagedCatalog();
    const client = new RedactedFixture(catalog);
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 30, recheck: true }, hooks(client))).id);
    resetSnipeState();
    await waitForSnipeScan((await startSnipeScan({ requestsToCheck: 10, order: "newest", recheck: true }, hooks(client))).id);
    const newestRequests = client.calls.filter((call) => call.action === "request").slice(30).map((call) => Number(call.id));
    assert.equal(newestRequests[0], 1);
  });

  test("snipeable rows are present before the run finishes", async () => {
    await clearData();
    const client = fixtureClient({
      requests: [requestOf(), requestOf({ requestId: 78, groupId: 20 })],
      groups: {
        10: { group: groupOf(), torrents: [torrentOf()] },
        20: { group: groupOf({ id: 20 }), torrents: [torrentOf({ id: 21 })] },
      },
      views: { 77: requestOf(), 78: requestOf({ requestId: 78, groupId: 20 }) },
    });
    client.holdRequest = 20;
    const started = await startSnipeScan({ requestsToCheck: 10 }, hooks(client));
    await new Promise((resolve, reject) => {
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
    const live = await getSnipeScan(started.id);
    assert.equal(live.status, "running");
    assert.equal(live.snipeable.length, 1);
    assert.match(live.message, /^Checked \d+ of 10 \(\d+ from cache\) · page \d+ · \d+ calls/);
    client.holdRequest = null;
    client.releaseHold();
    const done = await waitForSnipeScan(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.snipeable.length, 2);
  });

  test("the search stays read-only", async () => {
    await clearData();
    const client = fixtureClient();
    await waitForSnipeScan((await startSnipeScan({}, hooks(client))).id);
    assert.equal(client.calls.some((call) => !["index", "requests", "request", "browse", "torrentgroup"].includes(call.action)), false);
  });
});

test("the Snipe page shows the banner, Wait list, and permalink controls", async () => {
  const html = await fs.readFile(new URL("../webui/snipe.html", import.meta.url), "utf8");
  const js = await fs.readFile(new URL("../webui/snipe.js", import.meta.url), "utf8");
  assert.match(html, /Request sniping/);
  assert.match(html, /Check Redacted's request rules before filling with someone else's upload/);
  assert.match(html, /Highest bounty first/);
  assert.match(html, /Wait/);
  assert.match(html, /id="snipe-after"[^>]*checked/);
  assert.match(html, /value="24"/);
  assert.match(html, /value="400"/);
  assert.match(js, /Open request/);
  assert.match(js, /Copy permalink/);
  assert.match(js, /gaplist\.snipe\.controls/);
  assert.match(js, /decodeEntities/);
  assert.match(html, /Requests to check this run/);
  assert.match(html, /Start from the top/);
  assert.match(html, /id="snipe-requests"[^>]*value="100"/);
  assert.match(js, /requestsToCheck/);
  assert.match(js, /\/api\/snipe\/reset/);
  assert.match(html, /snipe\.js\?v=snipe-3/);
  assert.match(js, /about \$\{seconds\}s left|about \$\{minutes\} min left/);
  const server = await fs.readFile(new URL("../src/gaplist/server.js", import.meta.url), "utf8");
  assert.match(server, /\/api\/snipe/);
  assert.match(server, /data-snipe-link/);
});
