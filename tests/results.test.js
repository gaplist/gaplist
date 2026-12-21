import test from "node:test";
import assert from "node:assert/strict";
import { resultViews, rowsForList } from "../src/gaplist/lib/results.js";
import { GazelleClient, dicSessionCookie, encodeSessionCookie } from "../src/gaplist/lib/gazelle.js";

const check = (tracker, status, formats = null) => ({
  tracker,
  trackerName: tracker,
  status,
  match: status === "found" ? { title: "Album", formats } : null,
});

test("releases on one tracker and missing from another are tracker differences", () => {
  const difference = { key: "a", checks: [check("redacted", "found", ["FLAC"]), check("orpheus", "missing")] };
  const everywhere = { key: "b", checks: [check("redacted", "found", ["FLAC"]), check("orpheus", "found", ["FLAC"])] };
  const missing = { key: "c", checks: [check("redacted", "missing"), check("orpheus", "missing")] };
  const views = resultViews({ results: [missing], excluded: [difference, everywhere], unverified: [] });
  assert.deepEqual(views.differences, [difference]);
  assert.deepEqual(views.excluded, [everywhere]);
  assert.deepEqual(views.results, [missing]);
  assert.deepEqual(rowsForList({ results: [missing], excluded: [difference, everywhere] }, "differences"), [difference]);
});

test("a skipped or failed tracker check does not count as a difference", () => {
  const skipped = { key: "a", checks: [check("redacted", "found"), check("orpheus", "skipped")] };
  const failed = { key: "b", checks: [check("redacted", "found"), check("dic", "error")] };
  const views = resultViews({ excluded: [skipped, failed] });
  assert.equal(views.differences.length, 0);
  assert.deepEqual(views.excluded, [skipped, failed]);
  const unknown = { key: "c", checks: [check("redacted", "missing"), check("dic", "error")] };
  assert.deepEqual(resultViews({ unverified: [unknown] }).unverified, [unknown]);
});

test("matches close to the fuzzy threshold go to Unverified", () => {
  const nearMiss = {
    key: "near",
    title: "Album Name",
    checks: [{ tracker: "redacted", trackerName: "Redacted", status: "missing", titleScore: 86, artistScore: 95, match: null }],
  };
  const weakMatch = {
    key: "weak",
    title: "Album Name",
    checks: [{ tracker: "redacted", trackerName: "Redacted", status: "found", titleScore: 89, artistScore: 100, match: { title: "Album", formats: ["FLAC"] } }],
  };
  const otherArtist = {
    key: "other",
    title: "Tomorrow",
    checks: [{ tracker: "redacted", trackerName: "Redacted", status: "missing", titleScore: 100, artistScore: 31, match: null }],
  };
  const edition = {
    key: "edition",
    title: "For All The Dogs Scary Hours Edition",
    checks: [{ tracker: "redacted", trackerName: "Redacted", status: "found", titleScore: 94, artistScore: 100, match: { title: "For All the Dogs", formats: ["FLAC"] } }],
  };
  const views = resultViews({
    threshold: 88,
    results: [nearMiss, otherArtist],
    excluded: [weakMatch, edition],
  });
  assert.deepEqual(views.unverified.map((album) => album.key).sort(), ["near", "weak"]);
  assert.deepEqual(views.results, [otherArtist]);
  assert.deepEqual(views.excluded, [edition]);
});

test("matched entries without FLAC appear in Missing FLAC once", () => {
  const mp3 = { key: "a", checks: [check("redacted", "found", ["MP3"])] };
  const flac = { key: "b", checks: [check("redacted", "found", ["MP3", "FLAC"])] };
  const unknown = { key: "c", checks: [check("orpheus", "found", null)] };
  const run = { excluded: [mp3, flac, unknown], missingFlac: [mp3] };
  const views = resultViews(run);
  assert.deepEqual(views.missingFlac, [mp3]);
  assert.equal(views.excluded.length, 3);
});

test("DIC session cookies accept the cookie value or a session assignment", () => {
  assert.equal(dicSessionCookie("abc123"), "abc123");
  assert.equal(dicSessionCookie("session=abc123"), "abc123");
  assert.equal(dicSessionCookie("Cookie: other=1; session=abc123; x=2"), "abc123");
  assert.throws(() => dicSessionCookie("abc\r\nX: y"));
  assert.equal(new GazelleClient("dic", "abc").tracker.baseUrl, "https://dicmusic.com");
});

test("DIC session cookies are sent percent-encoded like a browser sends them", () => {
  assert.equal(encodeSessionCookie("abc/def+ghi:jkl=="), "abc%2Fdef%2Bghi%3Ajkl%3D%3D");
  assert.equal(encodeSessionCookie("abc%2Fdef%2Bghi%3Ajkl%3D%3D"), "abc%2Fdef%2Bghi%3Ajkl%3D%3D");
  assert.equal(encodeSessionCookie("abc%zz"), "abc%25zz");
});

test("tracker groups keep torrent formats", () => {
  const client = new GazelleClient("redacted", "key");
  const [group] = client.parseBrowse({
    results: [{ groupId: 1, groupName: "Album", artist: "Artist", torrents: [{ format: "MP3" }, { format: "FLAC" }] }],
  });
  assert.deepEqual(group.formats, ["MP3", "FLAC"]);

  const [encoded] = client.parseBrowse({
    results: [{
      groupId: 2,
      groupName: "Album",
      artist: "Artist",
      torrents: [
        { format: "MP3", encoding: "V0 (VBR)" },
        { format: "MP3", encoding: "320" },
        { format: "FLAC", encoding: "Lossless" },
        { format: "FLAC", encoding: "24bit Lossless" },
      ],
    }],
  });
  assert.deepEqual(encoded.formats, ["MP3 V0 (VBR)", "MP3 320", "FLAC"]);
});
