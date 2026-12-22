import test from "node:test";
import assert from "node:assert/strict";
import { findBestMatch } from "../src/gaplist/lib/match.js";
import { comparePathReview, comparePathUnverifiedReason, destinationRelease, releaseTypeReviewReason } from "../src/gaplist/lib/compare.js";
import { GazelleClient } from "../src/gaplist/lib/gazelle.js";

test("a WEB FLAC whose destination copy is CD only is add-format", () => {
  const client = new GazelleClient("redacted", "key");
  const [group] = client.withUrls(client.parseArtist({
    name: "Sample Artist",
    torrentgroup: [{
      groupId: "77",
      groupName: "Same Title",
      groupYear: 2014,
      torrent: [{
        media: "CD",
        format: "FLAC",
        encoding: "Lossless",
        remasterYear: 2014,
        remasterRecordLabel: "Eremite Records",
        remasterCatalogueNumber: "MTE-61",
      }],
    }],
  }));
  assert.equal(group.groupId, 77);
  assert.deepEqual(group.torrents, [{
    media: "CD",
    format: "FLAC",
    encoding: "Lossless",
    remasterYear: 2014,
    remasterRecordLabel: "Eremite Records",
    remasterCatalogueNumber: "MTE-61",
    groupId: 77,
  }]);
  const source = { artist: "Sample Artist", title: "Same Title", media: "WEB", year: 2014 };
  const match = findBestMatch(source, [group], 88);
  assert.equal(match?.matched, true);
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed.bucket, "add-format");
  assert.equal(placed.fields.destination, "add-format");
  assert.equal(placed.fields.targetGroupId, 77);
  assert.equal(placed.fields.targetTitle, "Same Title");
  assert.equal(placed.fields.targetUrl, "https://redacted.sh/torrents.php?id=77");
  assert.deepEqual(placed.fields.targetEditions, ["CD / FLAC / 2014 Eremite Records MTE-61"]);
});

test("Vinyl FLAC is present when the destination group already has Vinyl FLAC", () => {
  const client = new GazelleClient("redacted", "key");
  const [group] = client.parseBrowse({
    results: [{
      groupId: 80,
      groupName: "Same Title",
      artist: "Sample Artist",
      groupYear: 2014,
      torrents: [
        { media: "Vinyl", format: "FLAC", encoding: "24bit Lossless", remasterYear: 2014, remasterRecordLabel: "Eremite Records", remasterCatalogueNumber: "MTE-61" },
        { media: "CD", format: "FLAC", encoding: "Lossless", remasterYear: 2014, remasterRecordLabel: "Eremite Records", remasterCatalogueNumber: "MTE-62" },
      ],
    }],
  });
  assert.equal(group.torrents[0].groupId, 80);
  assert.equal(group.torrents[1].encoding, "Lossless");
  const source = { artist: "Sample Artist", title: "Same Title", media: "Vinyl" };
  const match = findBestMatch(source, [group], 88);
  assert.equal(match?.matched, true);
  assert.equal(destinationRelease(source, match, "Redacted").bucket, "present");
});

test("Joshua Abrams Natural Information Society matches Joshua Abrams and needs Add Format", () => {
  const source = {
    artist: "Joshua Abrams Natural Information Society",
    title: "Represencing",
    year: 2012,
    media: "WEB",
  };
  const group = {
    groupId: 4321,
    url: "https://redacted.sh/torrents.php?id=4321",
    artist: "Joshua Abrams",
    title: "Represencing",
    year: 2012,
    formats: ["FLAC"],
    torrents: [{
      media: "CD",
      format: "FLAC",
      encoding: "Lossless",
      remasterYear: 2014,
      remasterRecordLabel: "Eremite Records",
      remasterCatalogueNumber: "MTE-61",
      groupId: 4321,
    }],
  };
  const match = findBestMatch(source, [group], 88);
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 4321);
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed.bucket, "add-format");
  assert.equal(placed.fields.destination, "add-format");
  assert.equal(placed.fields.targetGroupId, 4321);
  assert.equal(placed.fields.targetUrl, group.url);
  assert.equal(placed.fields.targetTitle, "Represencing");
  assert.deepEqual(placed.fields.targetEditions, ["CD / FLAC / 2014 Eremite Records MTE-61"]);
});

test("the same artist, year, and label in a different media is unverified for Add Format", () => {
  const source = {
    artist: "Example Artist",
    title: "An Entirely Different Title",
    year: 2014,
    label: "Eremite Records",
    media: "WEB",
  };
  const group = {
    groupId: 61,
    url: "https://redacted.sh/torrents.php?id=61",
    artist: "Example Artist",
    title: "Original Title",
    year: 2014,
    editions: [{ label: "Eremite Records", media: "CD", year: 2014 }],
    torrents: [{ media: "CD", format: "FLAC", encoding: "Lossless", remasterYear: 2014, remasterRecordLabel: "Eremite Records", remasterCatalogueNumber: "MTE-61", groupId: 61 }],
    formats: ["FLAC"],
  };
  const match = findBestMatch(source, [group], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  assert.equal(match?.differentMedia, "CD");
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed.bucket, "unverified");
  assert.equal(placed.fields.targetGroupId, 61);
  assert.equal(placed.fields.targetUrl, group.url);
  assert.equal(
    placed.fields.reason,
    "Redacted has this release by the same artist and label in CD. If it is the same album, upload it with Add Format into group 61, not as a new group.",
  );
});

test("a matched group with no FLAC is still missing FLAC", () => {
  const source = { artist: "Sample Artist", title: "Same Title", media: "CD" };
  const group = {
    groupId: 15,
    url: "https://redacted.sh/torrents.php?id=15",
    artist: "Sample Artist",
    title: "Same Title",
    formats: ["MP3"],
    torrents: [{ media: "CD", format: "MP3", encoding: "320", remasterYear: 2014, remasterRecordLabel: "Eremite Records", remasterCatalogueNumber: "MTE-61", groupId: 15 }],
  };
  const match = findBestMatch(source, [group], 88);
  assert.equal(match?.matched, true);
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed.bucket, "missing-flac");
  assert.equal(placed.fields.destination, "missing-flac");
  assert.equal(placed.fields.targetGroupId, undefined);
  assert.deepEqual(placed.fields.targetFormats, ["MP3"]);
});

test("same-media lossy plus FLAC in another media is missing FLAC, not Add Format", () => {
  const source = { artist: "Sample Artist", title: "Same Title", media: "Web" };
  const group = {
    groupId: 44,
    url: "https://redacted.sh/torrents.php?id=44",
    artist: "Sample Artist",
    title: "Same Title",
    formats: ["MP3", "FLAC"],
    torrents: [
      { media: "WEB", format: "MP3", encoding: "320", groupId: 44 },
      { media: "CD", format: "FLAC", encoding: "Lossless", groupId: 44 },
    ],
  };
  const match = findBestMatch(source, [group], 88);
  assert.equal(match?.matched, true);
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed.bucket, "missing-flac");
  assert.equal(placed.fields.destination, "missing-flac");
  assert.notEqual(placed.bucket, "add-format");
});

test("FLAC already in the source media stays present beside other media", () => {
  const source = { artist: "Sample Artist", title: "Same Title", media: "WEB" };
  const group = {
    groupId: 45,
    artist: "Sample Artist",
    title: "Same Title",
    torrents: [
      { media: "WEB", format: "FLAC", groupId: 45 },
      { media: "Vinyl", format: "MP3", groupId: 45 },
    ],
  };
  const placed = destinationRelease(source, findBestMatch(source, [group], 88), "Redacted");
  assert.equal(placed.bucket, "present");
});

test("Add Format is withheld when the destination group id is not a positive integer", () => {
  const source = { artist: "Sample Artist", title: "Same Title", media: "WEB", year: 2014, label: "Eremite Records" };
  for (const groupId of [null, 0, -4, "nope", ""]) {
    const group = {
      groupId,
      artist: "Sample Artist",
      title: "Same Title",
      torrents: [{ media: "CD", format: "FLAC", groupId }],
    };
    const placed = destinationRelease(source, findBestMatch(source, [group], 88), "Redacted");
    assert.notEqual(placed.bucket, "add-format", `group ${groupId}`);
    assert.equal(placed.fields?.targetGroupId, undefined);
    assert.equal(placed.bucket, "unverified");
  }
  const numbered = {
    groupId: "90",
    artist: "Sample Artist",
    title: "Same Title",
    torrents: [{ media: "CD", format: "FLAC", remasterYear: 2014, remasterRecordLabel: "Eremite Records", remasterCatalogueNumber: "CAT-1", groupId: "90" }],
  };
  const placed = destinationRelease(source, findBestMatch(source, [numbered], 88), "Redacted");
  assert.equal(placed.bucket, "add-format");
  assert.equal(placed.fields.targetGroupId, 90);

  const unverified = destinationRelease(source, findBestMatch({
    artist: "Example Artist",
    title: "An Entirely Different Title",
    year: 2014,
    label: "Eremite Records",
    media: "WEB",
  }, [{
    groupId: "missing",
    artist: "Example Artist",
    title: "Original Title",
    year: 2014,
    editions: [{ label: "Eremite Records", media: "CD", year: 2014 }],
    torrents: [{ media: "CD", format: "FLAC", groupId: "missing" }],
  }], 88), "Redacted");
  assert.equal(unverified.bucket, "unverified");
  assert.equal(unverified.fields.targetGroupId, undefined);
  assert.doesNotMatch(unverified.fields.reason, /Add Format/);
});

test("a group that already has the source media is not an Add Format suggestion", () => {
  const source = {
    artist: "Example Artist",
    title: "An Entirely Different Title",
    year: 2014,
    label: "Eremite Records",
    media: "WEB",
  };
  const group = {
    groupId: 61,
    artist: "Example Artist",
    title: "Original Title",
    year: 2014,
    editions: [
      { label: "Older Label", media: "WEB", year: 2001 },
      { label: "Eremite Records", media: "CD", year: 2014 },
    ],
    torrents: [
      { media: "WEB", format: "MP3", groupId: 61 },
      { media: "CD", format: "FLAC", groupId: 61 },
    ],
    formats: ["MP3", "FLAC"],
  };
  const placed = destinationRelease(source, findBestMatch(source, [group], 88), "Redacted");
  assert.notEqual(placed.bucket, "add-format");
  assert.notEqual(placed.fields?.destination, "missing");
  assert.equal(placed.bucket, "missing-flac");
});

test("credit prefixes do not match made-up near-miss artists", () => {
  const pairs = [
    ["Eli Marsh", "Eli Marshall"],
    ["June Hart", "June Hartley"],
    ["Theo Lane", "Theo Lantern"],
  ];
  for (const [left, right] of pairs) {
    const match = findBestMatch(
      { artist: left, title: "Paper Lanterns", media: "WEB" },
      [{
        artist: right,
        title: "Paper Lanterns",
        media: "CD",
        groupId: 9,
        formats: ["FLAC"],
        torrents: [{ media: "CD", format: "FLAC", groupId: 9 }],
      }],
      88,
    );
    assert.notEqual(match?.matched, true, `${left} / ${right}`);
    assert.notEqual(match?.artistScore, 100, `${left} / ${right}`);
    assert.equal(match?.differentMedia, undefined, `${left} / ${right}`);
  }
});

test("John Smith does not match John Smithson through the credit prefix", () => {
  const match = findBestMatch(
    { artist: "John Smith", title: "Represencing", media: "WEB" },
    [{ artist: "John Smithson", title: "Represencing", media: "CD", groupId: 9, formats: ["FLAC"], torrents: [{ media: "CD", format: "FLAC", groupId: 9 }] }],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("Thirst - EP typed EP against Thirst typed Album is unverified", () => {
  const source = {
    artist: "Reid Willis",
    title: "Thirst - EP",
    year: 2018,
    media: "WEB",
    releaseType: "EP",
    fileCount: 4,
    size: 80_000_000,
  };
  const match = findBestMatch(source, [{
    artist: "Reid Willis",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "Album",
    groupId: 44,
    editions: [{ label: "", media: "WEB", year: 2018, fileCount: 4, size: 82_000_000 }],
  }], 88);
  assert.equal(match?.releaseTypeReview, true);
  assert.notEqual(match?.matched, true);
  const reason = releaseTypeReviewReason(source, match, "Redacted");
  assert.match(reason, /^Redacted has Thirst by the same artist typed as Album\. Check whether it is the same release\./);
  assert.match(reason, /4 tracks/);
  const placed = destinationRelease(source, match, "Redacted");
  assert.equal(placed, null);
});

test("Thirst - EP against Thirst by a different artist stays missing", () => {
  const source = {
    artist: "Reid Willis",
    title: "Thirst - EP",
    year: 2018,
    media: "WEB",
    releaseType: "EP",
  };
  const match = findBestMatch(source, [{
    artist: "Someone Else",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "Album",
    groupId: 45,
  }], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.releaseTypeReview, true);
  assert.equal(destinationRelease(source, match, "Redacted"), null);
});

test("a 214-character source path is unverified, and a 179-character path is kept", () => {
  const folder = "Artist - Title";
  const pathOf = (length) => {
    const name = `${"a".repeat(length - folder.length - 1 - ".flac".length)}.flac`;
    return { filePath: folder, fileList: `${name}{{{1000}}}` };
  };
  const over = comparePathReview(pathOf(214), "Redacted");
  const allowed = comparePathReview(pathOf(179), "Redacted");
  assert.equal(over.longestLength, 214);
  assert.equal(
    over.reason,
    "The longest path is 214 characters; Redacted allows 180. Rename the folder or files before uploading.",
  );
  assert.equal([...over.longestPath].length, 214);
  assert.equal(
    comparePathUnverifiedReason(over),
    `The longest path is 214 characters; Redacted allows 180. Rename the folder or files before uploading. ${over.longestPath}`,
  );
  assert.equal(allowed, null);
});
