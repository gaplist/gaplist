import test from "node:test";
import assert from "node:assert/strict";
import { classifyChecks, resultViews } from "../src/gaplist/lib/results.js";
import { comparisonActionAllowed, comparisonActionItems } from "../src/gaplist/lib/torrent-download.js";
import { findBestMatch, reviewEvidence } from "../src/gaplist/lib/match.js";

test("a review result is a possible duplicate and not missing", () => {
  const album = {
    key: "review",
    title: "Loosies",
    checks: [{
      tracker: "redacted",
      trackerName: "Redacted",
      status: "review",
      titleScore: 100,
      artistScore: 100,
      evidence: ["same label and year"],
      match: { title: "Loosies", url: "https://redacted.sh/torrents.php?id=358711", formats: ["FLAC"] },
    }],
  };
  assert.equal(classifyChecks(album.checks, album, 88), "possibleDuplicate");
  const views = resultViews({ results: [album], threshold: 88 });
  assert.deepEqual(views.results, []);
  assert.equal(views.possibleDuplicates.length, 1);
  assert.equal(views.possibleDuplicates[0].key, "review");
});

test("a review marked checked, not a duplicate counts as missing", () => {
  const album = {
    key: "cleared",
    title: "Loosies",
    checks: [{
      tracker: "redacted",
      trackerName: "Redacted",
      status: "review",
      notDuplicate: true,
      titleScore: 40,
      artistScore: 100,
      match: { title: "Loosies", formats: ["FLAC"] },
    }],
  };
  assert.equal(classifyChecks(album.checks, album, 88), "new");
  const views = resultViews({ possibleDuplicates: [album], threshold: 88 });
  assert.equal(views.results.length, 1);
  assert.equal(views.possibleDuplicates.length, 0);
});

test("torrent actions exclude matched and unmarked review results", () => {
  const missing = { groupId: 1, torrentId: 11, destination: "missing" };
  const matched = { groupId: 2, torrentId: 22, destination: "matched", matched: true };
  const review = { groupId: 3, torrentId: 33, review: true };
  const cleared = { groupId: 4, torrentId: 44, review: true, notDuplicate: true };
  const addFormat = { groupId: 5, torrentId: 55, destination: "add-format", targetGroupId: 5 };
  const addFormatNote = { groupId: 6, torrentId: 66, reason: "Redacted has this release by the same artist and label in CD. If it is the same album, upload it with Add Format into group 61, not as a new group.", targetGroupId: 61 };
  assert.equal(comparisonActionAllowed(missing), true);
  assert.equal(comparisonActionAllowed(matched), false);
  assert.equal(comparisonActionAllowed(review), false);
  assert.equal(comparisonActionAllowed(cleared), true);
  assert.equal(comparisonActionAllowed(addFormat), false);
  assert.equal(comparisonActionAllowed(addFormatNote), false);

  const comparison = {
    results: [missing, matched, addFormat],
    possibleDuplicates: [review, cleared],
    unverified: [addFormatNote],
  };
  const allowed = comparisonActionItems(comparison, ["1:11", "2:22", "3:33", "4:44", "5:55", "6:66"]);
  assert.deepEqual(allowed.map((item) => item.torrentId), [11, 44]);
});

test("review evidence names the catalogue, label, contained title, and live date", () => {
  const evidence = reviewEvidence(
    {
      title: "Piano Sonatas Nos. 1-9",
      label: "Ondine",
      year: 2011,
      catalogueNumber: "ODE 1103-2Q",
      fileNames: ["01 Piano Sonata No. 1.flac"],
    },
    {
      title: "Prokofiev: Piano Sonatas Nos. 1-9, Romeo and Juliet",
      year: 2011,
      matchedFileName: "01 Piano Sonata No. 1.flac",
      editions: [{ label: "Ondine Oy, Helsinki", catalogueNumber: "ODE 1103-2Q", year: 2011 }],
    },
  );
  assert.deepEqual(evidence, ["same catalogue number", "same file name", "same label and year", "title contained"]);
  assert.ok(reviewEvidence(
    { title: "2023-05-19: Kia Forum, Inglewood, CA" },
    { title: "Live At Kia Forum, Inglewood, CA 51923" },
  ).includes("same live date"));

  const live = findBestMatch(
    { artist: "Dead & Company", title: "Live At Kia Forum, Inglewood, CA", year: 2023 },
    [{
      artist: "Dead & Company",
      title: "Live At Kia Forum, Inglewood, CA 51923",
      year: 2023,
      editions: [{ label: "Rhino", media: "WEB", year: 2024 }],
    }],
    88,
  );
  assert.equal(live?.matched, true);
});
