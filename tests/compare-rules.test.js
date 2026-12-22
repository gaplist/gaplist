import test from "node:test";
import assert from "node:assert/strict";
import { destinationRelease, mqaUnverifiedReason } from "../src/gaplist/lib/compare.js";
import { annotateUploadChecks, compareSourceRules } from "../src/gaplist/lib/upload-checks.js";

function release(extra = {}) {
  return {
    artist: "Sample Artist",
    title: "Rule Album",
    year: 2020,
    media: "CD",
    encoding: "Lossless",
    edition: "",
    editionYear: 2020,
    label: "Sample",
    description: "16-bit 44.1 kHz",
    filePath: "Sample Artist - Rule Album",
    fileList: "01 First.flac{{{1000}}}|||02 Second.flac{{{1000}}}",
    ...extra,
  };
}

function matched(source, torrents) {
  return destinationRelease(source, {
    matched: true,
    group: {
      groupId: 77,
      url: "https://redacted.sh/torrents.php?id=77",
      title: "Rule Album",
      artist: "Sample Artist",
      torrents,
    },
  }, "Redacted");
}

test("rule 2.10.1.1 keeps a cassette off Add Format when the destination has any torrent", () => {
  const source = release({ media: "Cassette" });
  const placed = matched(source, [{ media: "CD", format: "FLAC", encoding: "Lossless", groupId: 77 }]);
  assert.equal(placed.bucket, "unverified");
  assert.match(placed.fields.reason, /2\.10\.1\.1/);
  assert.doesNotMatch(placed.fields.reason, /Add Format/);
  assert.equal(placed.fields.targetGroupId, undefined);
  const formatsOnly = destinationRelease(source, {
    matched: true,
    group: { groupId: 77, title: "Rule Album", artist: "Sample Artist", formats: ["MP3"] },
  }, "Redacted");
  assert.equal(formatsOnly.bucket, "unverified");
  assert.match(formatsOnly.fields.reason, /2\.10\.1\.1/);
});

test("rule 2.12.1.1 blocks a CD-R when the destination has the same tracks on CD", () => {
  const source = release({ media: "CD-R" });
  const placed = matched(source, [{ media: "CD", format: "FLAC", encoding: "Lossless", groupId: 77 }]);
  assert.equal(placed.bucket, "unverified");
  assert.match(placed.fields.reason, /2\.12\.1\.1/);
});

test("rule 2.13.5.1 blocks WEB MQA when the destination has the release in another format", () => {
  const source = release({ media: "WEB", edition: "MQA", description: "WEB MQA" });
  const placed = matched(source, [{ media: "CD", format: "FLAC", encoding: "Lossless", groupId: 77 }]);
  assert.equal(placed.bucket, "unverified");
  assert.match(placed.fields.reason, /2\.13\.5\.1/);
  assert.match(placed.fields.reason, /exclusive content/);
  const cdMqa = compareSourceRules(release({ media: "CD", edition: "MQA", description: "MQA" }));
  assert.match(cdMqa.block.join(" "), /Rule 2\.13: MQA is allowed only under strict conditions/);
});

test("rules 2.11.2.6.1, 2.11.2.6.4, and 2.11.2.6.5 treat sample-rate tiers as one slot", () => {
  const sixteen = release({
    media: "CD",
    encoding: "Lossless",
    description: "16-bit 48 kHz",
  });
  const sixteenPlaced = matched(sixteen, [{
    media: "CD",
    format: "FLAC",
    encoding: "Lossless",
    description: "16-bit 44.1 kHz",
    groupId: 77,
  }]);
  assert.equal(sixteenPlaced.bucket, "present");

  const twentyFour = release({
    media: "CD",
    encoding: "24bit Lossless",
    description: "24-bit 96 kHz",
  });
  const twentyFourPlaced = matched(twentyFour, [{
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    description: "24-bit 88.2 kHz",
    groupId: 77,
  }]);
  assert.equal(twentyFourPlaced.bucket, "present");

  const high = release({
    media: "CD",
    encoding: "24bit Lossless",
    description: "24-bit 192 kHz",
  });
  assert.equal(matched(high, [{
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    description: "24-bit 176.4 kHz",
    groupId: 77,
  }]).bucket, "present");

  const vinyl = release({
    media: "Vinyl",
    encoding: "24bit Lossless",
    description: "24-bit 96 kHz vinyl rip",
  });
  const trump = matched(vinyl, [{
    media: "Vinyl",
    format: "FLAC",
    encoding: "24bit Lossless",
    description: "24-bit 88.2 kHz",
    groupId: 77,
  }]);
  assert.equal(trump.bucket, "add-format");

  const open = matched(release({
    media: "CD",
    encoding: "24bit Lossless",
    description: "24-bit 96 kHz",
  }), [{
    media: "CD",
    format: "FLAC",
    encoding: "Lossless",
    description: "16-bit 44.1 kHz",
    groupId: 77,
  }]);
  assert.equal(open.bucket, "add-format");
});

test("rule 2.11.2.6.3 warns on 24/44.1 unless the source is vinyl, cassette, analog soundboard, or a WEB store that sells it that way", () => {
  const cd = compareSourceRules(release({
    encoding: "24bit Lossless",
    description: "24-bit 44.1 kHz",
  }));
  assert.equal(cd.block.length, 0);
  assert.match(cd.warn.join(" "), /2\.11\.2\.6\.3/);
  const vinyl = compareSourceRules(release({
    media: "Vinyl",
    encoding: "24bit Lossless",
    description: "24-bit 44.1 kHz",
  }));
  assert.equal(vinyl.warn.some((note) => /2\.11\.2\.6\.3/.test(note)), false);
  const web = compareSourceRules(release({
    media: "WEB",
    encoding: "24bit Lossless",
    description: "24-bit 44.1 kHz from the store",
  }));
  assert.equal(web.warn.some((note) => /2\.11\.2\.6\.3/.test(note)), false);
  const webUnknown = compareSourceRules(release({
    media: "WEB",
    encoding: "24bit Lossless",
    description: "24-bit download",
    fileList: "01 First.flac{{{1000}}}|||02 Second.flac{{{1000}}}",
  }));
  assert.equal(webUnknown.warn.some((note) => /2\.11\.2\.6\.3/.test(note)), false);
});

test("rule 2.3.20 blocks a leading space in a file or folder name", () => {
  const rules = compareSourceRules(release({ fileList: " 01 First.flac{{{1000}}}|||02 Second.flac{{{1000}}}" }));
  assert.match(rules.block.join(" "), /2\.3\.20/);
});

test("rule 1.1.5.1 blocks site names or URLs in file or folder names", () => {
  const rules = compareSourceRules(release({ filePath: "Sample Artist - Rule Album www.example.com" }));
  assert.match(rules.block.join(" "), /1\.1\.5\.1/);
});

test("current track naming styles are not flagged", () => {
  const names = [
    ["01- BODKA.flac", "02- Other.flac"],
    ["1. Tu Mil Jaaye.flac", "2. Other.flac"],
    ["Artist - Album - 01 Position.flac", "Artist - Album - 02 Position.flac"],
    ["01-SlalomOverBitterness.flac", "02-Other.flac"],
    ["A1 Intro.flac", "A2 Other.flac"],
    ["CD1/01 Track.flac", "CD1/02 Track.flac"],
  ];
  for (const [first, second] of names) {
    const rules = compareSourceRules(release({
      media: first.startsWith("A1") ? "Vinyl" : "CD",
      fileList: `${first}{{{1000}}}|||${second}{{{1000}}}`,
    }));
    assert.deepEqual(rules.block, [], first);
    assert.equal(rules.warn.some((note) => /2\.3\.3|2\.3\.13/.test(note)), false, first);
  }
});

test("rule 2.3.13 blocks audio files with no track number", () => {
  const rules = compareSourceRules(release({ fileList: "First.flac{{{1000}}}|||Second.flac{{{1000}}}" }));
  assert.match(rules.block.join(" "), /2\.3\.13/);
  const vinyl = compareSourceRules(release({
    media: "Vinyl",
    fileList: "A1 First.flac{{{1000}}}|||B2 Second.flac{{{1000}}}",
  }));
  assert.equal(vinyl.block.some((note) => /2\.3\.13/.test(note)), false);
  const single = compareSourceRules(release({ fileList: "Rule Album.flac{{{1000}}}" }));
  assert.equal(single.block.some((note) => /2\.3\.13/.test(note)), false);
});

test("rule 2.1.5.1 blocks one FLAC plus a cue sheet", () => {
  const rules = compareSourceRules(release({ fileList: "Rule Album.flac{{{1000}}}|||Rule Album.cue{{{100}}}" }));
  assert.match(rules.block.join(" "), /2\.1\.5\.1/);
});

test("rule 2.3.3 warns on unnecessary nested folders", () => {
  const rules = compareSourceRules(release({ fileList: "FLAC/01 First.flac{{{1000}}}|||FLAC/02 Second.flac{{{1000}}}" }));
  assert.equal(rules.block.length, 0);
  assert.match(rules.warn.join(" "), /2\.3\.3/);
  const shown = annotateUploadChecks(release({ fileList: "FLAC/01 First.flac{{{1000}}}|||FLAC/02 Second.flac{{{1000}}}" }));
  assert.match(shown.ruleWarnings.join(" "), /2\.3\.3/);
});

test("rule 2.1.6.1 warns on mixed sample rates or bit depths in a non-WEB release", () => {
  const rules = compareSourceRules(release({ description: "Tracks 1-2 are 16-bit 44.1 kHz, tracks 3-4 are 24-bit 96 kHz" }));
  assert.equal(rules.block.length, 0);
  assert.match(rules.warn.join(" "), /2\.1\.6\.1/);
  const web = compareSourceRules(release({
    media: "WEB",
    description: "Tracks 1-2 are 16-bit 44.1 kHz, tracks 3-4 are 24-bit 96 kHz",
  }));
  assert.equal(web.warn.some((note) => /mixed sample rates/.test(note)), false);
});

test("rule 2.1.22 warns on a pre-1983 CD rip with no remaster year or label", () => {
  const rules = compareSourceRules(release({ year: 1979, editionYear: null, label: "" }));
  assert.equal(rules.block.length, 0);
  assert.match(rules.warn.join(" "), /2\.1\.22/);
  const unknown = compareSourceRules(release({ year: 1979, editionYear: null, label: "", edition: "Unknown Release" }));
  assert.equal(unknown.warn.some((note) => /2\.1\.22/.test(note)), false);
});

test("rules 2.1.12 and 2.1.11 send audience recordings, radio rips, and podcasts to unverified", () => {
  const audience = compareSourceRules(release({ tags: ["audience"], description: "AUD recording" }));
  assert.match(audience.block.join(" "), /2\.1\.12/);
  const radio = compareSourceRules(release({ description: "FM radio broadcast" }));
  assert.match(radio.block.join(" "), /2\.1\.11/);
  const podcast = compareSourceRules(release({ description: "Taken from the podcast" }));
  assert.match(podcast.block.join(" "), /2\.1\.12/);
});

test("rule 2.13 sends MQA to unverified without treating it as banned outright", () => {
  const cdMqa = compareSourceRules(release({ media: "CD", edition: "MQA", description: "MQA CD" }));
  assert.match(cdMqa.block.join(" "), /Rule 2\.13: MQA is allowed only under strict conditions \(MQA CD, or WEB MQA with exclusive content or no other version on the site; never a transcode\)\. Check before uploading\./);
  assert.doesNotMatch(cdMqa.block.join(" "), /not allowed/);
  const fileOnly = compareSourceRules(release({
    filePath: "Sample Artist - Rule Album MQA",
    fileList: "01 First MQA.flac{{{1000}}}|||02 Second.flac{{{1000}}}",
  }));
  assert.equal(fileOnly.block.some((note) => /2\.13/.test(note)), false);
  const web = release({ media: "WEB", edition: "MQA", description: "WEB MQA" });
  const placed = matched(web, [{ media: "CD", format: "FLAC", encoding: "Lossless", groupId: 77 }]);
  assert.equal(placed.bucket, "unverified");
  assert.match(placed.fields.reason, /2\.13\.5\.1/);
  const cdPlaced = destinationRelease(release({ media: "CD", edition: "MQA", description: "MQA CD" }), {
    matched: true,
    group: {
      groupId: 77,
      url: "https://redacted.sh/torrents.php?id=77",
      title: "Rule Album",
      artist: "Sample Artist",
      torrents: [{ media: "Vinyl", format: "FLAC", encoding: "Lossless", groupId: 77 }],
    },
  }, "Redacted");
  assert.match(cdPlaced.fields.reason, /Rule 2\.13: MQA is allowed only under strict conditions/);
  const webMatch = {
    matched: true,
    group: {
      groupId: 77,
      url: "https://redacted.sh/torrents.php?id=77",
      title: "Rule Album",
      artist: "Sample Artist",
      torrents: [{ media: "CD", format: "FLAC", encoding: "Lossless", groupId: 77 }],
    },
  };
  assert.match(mqaUnverifiedReason(web, webMatch, "Redacted"), /2\.13\.5\.1/);
  assert.match(mqaUnverifiedReason(web, { matched: false }, "Redacted"), /Rule 2\.13: MQA is allowed only under strict conditions/);
});

test("rule 2.1.5.1 is the unsplit image check for one FLAC plus a cue sheet", () => {
  const rules = compareSourceRules(release({ fileList: "Rule Album.flac{{{1000}}}|||Rule Album.cue{{{100}}}" }));
  assert.match(rules.block.join(" "), /Rule 2\.1\.5\.1: one FLAC plus a \.cue is an unsplit image rip\./);
  assert.equal(rules.block.some((note) => /2\.1\.6\.1/.test(note)), false);
});

test("audience and radio checks ignore incidental description words", () => {
  const matrix = compareSourceRules(release({ description: "The Matrix soundtrack, 16-bit 44.1 kHz" }));
  assert.equal(matrix.block.some((note) => /2\.1\.12|2\.1\.11/.test(note)), false);
  const fm84 = compareSourceRules(release({ description: "FM-84 inspired synthwave, 16-bit 44.1 kHz" }));
  assert.equal(fm84.block.some((note) => /2\.1\.12|2\.1\.11/.test(note)), false);
  const tagged = compareSourceRules(release({ tags: ["audience"] }));
  assert.match(tagged.block.join(" "), /2\.1\.12/);
  const phrase = compareSourceRules(release({ description: "audience recording from the balcony" }));
  assert.match(phrase.block.join(" "), /2\.1\.12/);
});
