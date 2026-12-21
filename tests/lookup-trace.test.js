import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lookupAlbumWithTrace } from "../src/gaplist/lib/jobs.js";
import { FixtureClient, replayLookup } from "../src/gaplist/lib/explain.js";
import {
  compactLookupTrace,
  startLookupTrace,
  stripTraceSecrets,
  traceForResult,
} from "../src/gaplist/lib/lookup-trace.js";

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "lookup");

test("stored lookup traces drop keys, passkeys, authkeys, and announce URLs", () => {
  const cleaned = stripTraceSecrets({
    apiKey: "secret",
    query: "https://tracker.example/announce?passkey=abc123",
    link: "https://tracker.example/x?authkey=abcd&torrent_pass=efgh",
  });
  assert.equal(cleaned.apiKey, undefined);
  assert.match(cleaned.query, /removed announce URL/);
  assert.doesNotMatch(cleaned.link, /abcd|efgh/);

  const trace = compactLookupTrace(
    { artist: "Example", title: "Album", year: 2020 },
    [{ type: "browse", query: "groupname https://tracker.example/announce?passkey=abc123", groups: 1 }],
    [{
      groupId: 1,
      artist: "Example",
      title: "Album",
      year: 2020,
      announce: "https://tracker.example/announce",
    }],
  );
  const stored = JSON.stringify(trace);
  assert.doesNotMatch(stored, /passkey=abc123|apiKey|secret/);
  assert.match(stored, /removed/);
});

test("stored lookup traces decode titles and keep the decided group", () => {
  const album = { artist: "A-Trak", title: "Midnight Snack Collection", year: 2012, label: "Fool's Gold Records" };
  const groups = [
    { groupId: 1, artist: "A-Trak", title: "Electro Shock", year: 2012 },
    { groupId: 2, artist: "A-Trak", title: "Electro Shock 2", year: 2013 },
    { groupId: 3, artist: "A-Trak", title: "Grey Goose", year: 2007 },
    { groupId: 13817, artist: "A-Trak", title: "Money Makin&#8217;", year: 2012 },
  ];
  const trace = compactLookupTrace(album, [{ type: "artist", query: "A-Trak", groups: 4 }], groups, groups[3]);
  assert.equal(trace.groups.length, 3);
  assert.equal(trace.groups[0].groupId, 13817);
  assert.equal(trace.groups[0].title, "Money Makin’");
});

test("stored lookup traces keep only the best 3 groups", () => {
  const album = { artist: "Example Artist", title: "Exact Title", year: 2020 };
  const groups = [1, 2, 3, 4, 5].map((id) => ({
    groupId: id,
    artist: "Example Artist",
    title: id === 1 ? "Exact Title" : `Other Title ${id}`,
    year: 2020,
  }));
  const trace = compactLookupTrace(album, Array.from({ length: 35 }, (_, index) => ({
    type: "browse",
    query: `groupname Search ${index}`,
    groups: 1,
  })), groups);
  assert.equal(trace.groups.length, 3);
  assert.equal(trace.groups[0].groupId, 1);
  assert.equal(trace.searches.length, 30);
  assert.equal(trace.moreSearches, 5);
  assert.equal(traceForResult("found", trace), undefined);
  assert.equal(traceForResult("missing", trace), trace);
  assert.equal(traceForResult("review", trace), trace);
});

test("lookup traces record searches, counts, and scored groups", async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, "fools-gold-loosies.json"), "utf8"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Lookup tests must not use the network.");
  };
  try {
    const source = new FixtureClient(fixture.source, fixture.responses);
    const target = new FixtureClient(fixture.target, fixture.responses);
    const replayed = await replayLookup({
      sourceClient: source,
      targetClient: target,
      torrent: fixture.torrent,
      group: fixture.group,
      threshold: 88,
    });
    const freshTarget = new FixtureClient(fixture.target, fixture.responses);
    const { match, trace } = await lookupAlbumWithTrace(freshTarget, replayed.album, 88, new AbortController().signal);
    assert.equal(match?.matched, true);
    assert.ok(trace.searches.length > 0);
    assert.ok(trace.searches.every((search) => Number.isFinite(search.groups)));
    assert.ok(trace.groups.length > 0 && trace.groups.length <= 3);
    assert.ok(trace.groups.some((entry) => Number(entry.groupId) === 358711));
    assert.equal(typeof trace.groups[0].titleScore, "number");
    assert.equal(typeof trace.groups[0].artistScore, "number");
    assert.ok(Array.isArray(trace.groups[0].evidence));
    assert.equal(trace.groups[0].groupId, 358711);
    const stored = JSON.stringify(trace);
    assert.doesNotMatch(stored, /passkey|authkey|announce|apiKey/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("lookup tracing restores the original client methods", async () => {
  const client = {
    tracker: { id: "redacted", name: "Redacted" },
    async artistReleases() {
      return { found: true, groups: [] };
    },
    async browse() {
      return [];
    },
  };
  const originalBrowse = client.browse;
  const originalArtist = client.artistReleases;
  const session = startLookupTrace(client);
  await client.artistReleases("Example");
  await client.browse({ groupname: "Example" });
  const trace = session.finish({ artist: "Example", title: "Example" });
  session.stop();
  assert.equal(client.browse, originalBrowse);
  assert.equal(client.artistReleases, originalArtist);
  assert.equal(trace.searches.length, 2);
  assert.equal(trace.searches[0].type, "artist");
  assert.equal(trace.searches[1].query, "groupname Example");
});
