import test from "node:test";
import assert from "node:assert/strict";
import { GazelleClient, TRACKERS, limiterFor } from "../src/gaplist/lib/gazelle.js";

test("authorization headers follow each tracker's documentation", () => {
  assert.equal(TRACKERS.redacted.authorization("abc"), "abc");
  assert.equal(TRACKERS.orpheus.authorization("abc"), "token abc");
  assert.equal(TRACKERS.orpheus.authorization("token abc"), "token abc");
});

test("Redacted and Orpheus rate limits follow their request limits", () => {
  assert.equal(TRACKERS.redacted.maxRequests, 10);
  assert.equal(TRACKERS.redacted.windowMs, 10_500);
  assert.equal(TRACKERS.redacted.minGapMs, 0);
  assert.equal(TRACKERS.orpheus.creditBucket, true);
  assert.equal(TRACKERS.orpheus.maxRequests, Infinity);
});

test("Orpheus waits when the remaining balance is below the endpoint cost", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  let browseCalls = 0;
  globalThis.fetch = async (url) => {
    const action = new URL(url).searchParams.get("action");
    actions.push({ action, at: Date.now() });
    if (action === "endpoint") {
      return Response.json({
        status: "success",
        response: [{ endpoint: "browse", alias: ["search"], cost: 5 }],
        info: { balance: 100, ttl: 10 },
      });
    }
    browseCalls += 1;
    return Response.json({
      status: "success",
      response: { currentPage: 1, pages: 1, results: [] },
      info: browseCalls === 1 ? { balance: 3, ttl: 0.4 } : { balance: 90, ttl: 10 },
    });
  };
  try {
    const ops = new GazelleClient("orpheus", "ops-key");
    await ops.browse({ groupname: "Credit Test One" });
    await ops.browse({ groupname: "Credit Test Two" });
    const browses = actions.filter((call) => call.action === "browse");
    assert.equal(actions.filter((call) => call.action === "endpoint").length, 1);
    assert.equal(browses.length, 2);
    assert.ok(browses[1].at - browses[0].at >= 800, `waited ${browses[1].at - browses[0].at} ms`);
    assert.equal(limiterFor("orpheus").endpointCost("search"), 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requests use ajax.php and documented actions", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: new URL(url), authorization: options.headers.Authorization });
    const action = new URL(url).searchParams.get("action");
    const body =
      action === "artist"
        ? {
            status: "success",
            response: {
              name: "Logistics",
              torrentgroup: [{ groupId: 72189681, groupName: "Fear Not", groupYear: 2012, releaseType: 1 }],
            },
          }
        : {
            status: "success",
            response: {
              currentPage: 1,
              pages: 1,
              results: [{ groupId: 410618, groupName: "Jungle Music / Toytown", artist: "Logistics" }],
            },
          };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const red = new GazelleClient("redacted", "red-key");
    const releases = await red.artistReleases("Logistics");
    assert.equal(releases.groups[0].title, "Fear Not");
    assert.equal(releases.groups[0].artist, "Logistics");
    assert.equal(calls[0].url.pathname, "/ajax.php");
    assert.equal(calls[0].url.searchParams.get("action"), "artist");
    assert.equal(calls[0].url.searchParams.get("artistname"), "Logistics");
    assert.equal(calls[0].authorization, "red-key");

    const ops = new GazelleClient("orpheus", "ops-key");
    const groups = await ops.browse({ groupname: "Jungle Music / Toytown" });
    assert.equal(groups[0].artist, "Logistics");
    const browseCall = calls.find((call) => call.url.searchParams.get("action") === "browse");
    assert.equal(browseCall.url.origin, "https://orpheus.network");
    assert.equal(browseCall.url.searchParams.get("groupname"), "Jungle Music / Toytown");
    assert.equal(browseCall.authorization, "token ops-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an unknown artist is treated as having no releases", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ status: "failure", error: "artist not found" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  try {
    const result = await new GazelleClient("redacted", "red-key").artistReleases("Unknown Artist For Test");
    assert.equal(result.found, false);
    assert.deepEqual(result.groups, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the limiter is shared by clients for the same tracker", () => {
  assert.equal(limiterFor("redacted"), limiterFor("redacted"));
  assert.notEqual(limiterFor("redacted"), limiterFor("orpheus"));
});

test("a 429 response waits for Retry-After and then retries", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let browseCalls = 0;
  globalThis.fetch = async (url) => {
    const action = new URL(url).searchParams.get("action");
    calls.push({ action, at: Date.now() });
    if (action !== "browse") {
      return Response.json({ status: "success", response: {} });
    }
    browseCalls += 1;
    if (browseCalls === 1) {
      return new Response(JSON.stringify({ status: "failure", error: "rate limit exceeded" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      });
    }
    return Response.json({
      status: "success",
      response: { currentPage: 1, pages: 1, results: [{ groupId: 1, groupName: "Backoff", artist: "Test" }] },
    });
  };
  try {
    const limiter = limiterFor("redacted");
    limiter.blockedUntil = 0;
    limiter.timestamps = [];
    const client = new GazelleClient("redacted", "red-key");
    client.cache.clear();
    const groups = await client.browse({ groupname: "Backoff Retry After" });
    const browses = calls.filter((call) => call.action === "browse");
    assert.equal(groups[0].title, "Backoff");
    assert.equal(browses.length, 2);
    assert.ok(browses[1].at - browses[0].at >= 900, `waited ${browses[1].at - browses[0].at} ms`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
