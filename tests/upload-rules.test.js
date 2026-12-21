import test from "node:test";
import assert from "node:assert/strict";
import { uploadRestrictions, discoveryRestriction, comparisonRestriction, annotateListItem } from "../src/gaplist/lib/upload-rules.js";
import { resultViews } from "../src/gaplist/lib/results.js";
import { bandcampDescription, generatedWording } from "../src/gaplist/lib/generated-content.js";

const matches = (album, trackers) => uploadRestrictions(album, trackers);
const blocked = (album, trackers) => matches(album, trackers).filter((match) => match.level === "block").map((match) => match.reason).join(" | ");
const warned = (album, trackers) => matches(album, trackers).filter((match) => match.level === "warn").map((match) => match.reason).join(" | ");

test("exact Redacted release blacklist entries are blocked", () => {
  assert.match(blocked({ artist: "Dr. Dre", title: "Detox" }, ["redacted"]), /Redacted release blacklist: Dr\. Dre – Detox/);
  assert.match(blocked({ artist: "Nicole 12", title: "Any Release" }, ["redacted"]), /Nicole 12/);
  assert.match(blocked({ artist: "Various Artists", title: "Yes Means Nein" }, ["redacted"]), /Yes Means Nein/);
  assert.match(blocked({ artist: "Adobe", title: "Adobe Master Collection (Creative Cloud)" }, ["redacted"]), /Adobe Master Collection/);
  assert.match(blocked({ artist: "Microsoft", title: "Microsoft COFEE" }, ["redacted"]), /Microsoft COFEE/);
  assert.match(blocked({ artist: "J.D Salinger", title: "J.D Salinger's Leaked Stories" }, ["redacted"]), /Leaked Stories/);
  assert.match(blocked({ artist: "Cellebrite", title: "Cellebrite Hacking Utilities" }, ["redacted"]), /Cellebrite/);
  assert.match(blocked({ artist: "J.R.R. Tolkien", title: "The Hobbit" }, ["redacted"]), /Tolkien/);
  assert.equal(blocked({ artist: "Boards of Canada", title: "Music Has the Right to Children" }, ["redacted"]), "");
  assert.equal(matches({ artist: "Viper UK", title: "Album" }, ["redacted"]).length, 0);
});

test("blacklist entries that allow staff approval are warnings", () => {
  assert.equal(blocked({ artist: "Viper", title: "Album" }, ["redacted"]), "");
  assert.match(warned({ artist: "Viper", title: "Album" }, ["redacted"]), /staff approval/);
  assert.match(warned({ artist: "Boards of Canada", title: "Hooper Bay" }, ["redacted"]), /Contact staff/);
  assert.match(warned({ artist: "Ayesha Erotica", title: "Album" }, ["redacted"]), /staff approval/);
  assert.match(warned({ artist: "Madlib", title: "Recycled Records: The Album" }, ["redacted"]), /staff approve/);
});

test("titles that only contain a blacklisted title are warnings", () => {
  const album = { artist: "Dr. Dre", title: "Detox Demos and Outtakes" };
  assert.equal(blocked(album, ["redacted"]), "");
  assert.match(warned(album, ["redacted"]), /close to this entry/);
});

test("edition titles can match blacklist entries", () => {
  assert.match(blocked({ artist: "Fleet Foxes", title: "Shore", edition: "Stems Edition" }, ["redacted"]), /Shore \(Stems Edition\)/);
  assert.equal(matches({ artist: "Fleet Foxes", title: "Shore" }, ["redacted"]).length, 0);
});

test("Orpheus Do Not Upload entries apply to Orpheus", () => {
  assert.match(blocked({ artist: "Michael Jackson", title: "Super Mix" }, ["orpheus"]), /Orpheus Do Not Upload list/);
  assert.equal(matches({ artist: "Michael Jackson", title: "Super Mix" }, ["redacted"]).length, 0);
  assert.match(blocked({ artist: "Various Artists", title: "The Ultimate 500 CD Jazz Collection" }, ["orpheus"]), /Ultimate 500 CD Jazz Collection/);
});

test("blacklisted labels and named spam releases are blocked", () => {
  assert.match(blocked({ artist: "Someone", title: "Album", label: "Sip It & Trip It Records" }, ["redacted", "orpheus"]), /label Sip It & Trip It Records/);
  assert.match(blocked({ artist: "Someone", title: "Album", remasterRecordLabel: "Sandero Classic Sound" }, ["orpheus"]), /Sandero Classic Sound/);
  assert.match(blocked({ artist: "Paul_DVR", title: "Album" }, ["redacted"]), /Zero Effort, Spam Releases/);
  assert.match(blocked({ artist: "BELLUM", title: "Album" }, ["redacted"]), /P2P\/Scene\/Seller Blacklist/);
  assert.match(blocked({ artist: "Armin van Buuren", title: "A State of Trance 1000" }, ["redacted"]), /A State of Trance/);
  assert.equal(matches({ artist: "Someone", title: "Bellum" }, ["redacted"]).length, 0);
});

test("category hints from titles are warnings", () => {
  assert.match(warned({ artist: "Someone", title: "Album (Stems)" }, ["redacted"]), /stems or multitracks/);
  assert.equal(blocked({ artist: "Someone", title: "Album (Stems)" }, ["redacted"]), "");
  assert.match(warned({ artist: "Someone", title: "Album (Fan Remaster)" }, ["orpheus"]), /fan remaster/);
  assert.match(warned({ artist: "Someone", title: "Album (Unmasters)" }, ["redacted"]), /Unmasters/);
  assert.match(warned({ artist: "Someone", title: "Weekly Podcast" }, ["redacted"]), /podcast or radio show/);
  assert.match(warned({ artist: "Phyllomedusa", title: "Album" }, ["redacted"]), /early releases/);
  assert.match(warned({ artist: "Various Artists", title: "Summer Playlist", releaseType: "Compilation" }, ["redacted"]), /streaming-only compilations/);
  assert.equal(matches({ artist: "Someone", title: "The Stems of Life" }, ["redacted"]).length, 0);
});

test("other upload-rule examples are warnings", () => {
  const examples = [
    [{ artist: "Various Artists", title: "Feel Good Music", releaseType: "Compilation" }, /generic streaming-only compilations/],
    [{ artist: "Various Artists", title: "Cleaning Motivation", releaseType: "Compilation" }, /generic streaming-only compilations/],
    [{ artist: "Various Artists", title: "Old Town Country Road", releaseType: "Compilation" }, /generic streaming-only compilations/],
    [{ artist: "Various Artists", title: "Hot Girl Summer", releaseType: "Compilation" }, /generic streaming-only compilations/],
    [{ artist: "Someone", title: "Album (Chapter 1)", releaseType: "EP" }, /service-only album excerpt/],
    [{ artist: "Pierre Deutschmann", title: "Album" }, /procedurally generated music/],
    [{ artist: "Various Artists", title: "Album", label: "K:lender Recordings" }, /procedurally generated music/],
    [{ artist: "Someone", title: "Energetic Awakening" }, /AI-generated music/],
    [{ artist: "Someone", title: "Album (Vocal Swap)" }, /vocal swap/],
    [{ artist: "Someone", title: "Album", label: "Corn-Fed" }, /unofficial CD-R label/],
    [{ artist: "Someone", title: "Album", label: "Creel Pone" }, /unofficial CD-R label/],
    [{ artist: "Someone", title: "Live Concert (AUD)" }, /audience recording/],
    [{ artist: "Someone", title: "Album", label: "Crystal Cat" }, /bootleg label/],
    [{ artist: "Someone", title: "Album", edition: "Unofficial Release" }, /marked Unofficial/],
    [{ artist: "Various Artists", title: "2019 Mix", releaseType: "Compilation" }, /generic streaming-only compilations/],
    [{ artist: "Someone", title: "Album Playlist", releaseType: "EP" }, /Playlist/],
    [{ artist: "Someone", title: "Album", label: "X5 Music Group" }, /problematic labels/],
    [{ artist: "Someone", title: "Album", label: "Legacy Recordings" }, /problematic labels/],
    [{ artist: "Someone", title: "Album", edition: "Unofficial" }, /marked Unofficial/],
    [{ artist: "Someone", title: "Live Show (Audience)" }, /audience recording/],
    [{ artist: "Someone", title: "Radio Broadcast (FM)" }, /FM recording/],
    [{ artist: "Someone", title: "YouTube Compilation" }, /YouTube/],
    [{ artist: "Someone", title: "Album (CD-R)" }, /CD-R/],
    [{ artist: "Someone", title: "Album", label: "CD-Maximum" }, /greymarket/],
    [{ artist: "Someone", title: "Album", edition: "Bootleg" }, /bootleg/],
    [{ artist: "Someone", title: "Album", edition: "Pirate Release" }, /Pirate Release/],
    [{ artist: "Various Artists", title: "Compilation", label: "X5" }, /label X5/],
    [{ artist: "Various Artists", title: "Compilation", label: "UMe Global Clearing House" }, /UME - Global Clearing House/],
  ];
  for (const [album, pattern] of examples) {
    for (const tracker of ["redacted", "orpheus"]) {
      assert.equal(blocked(album, [tracker]), "", `${album.title} should not be blocked on ${tracker}`);
      assert.match(warned(album, [tracker]), pattern, `${album.artist} - ${album.title} on ${tracker}`);
    }
  }
  assert.equal(matches({ artist: "Various Artists", title: "Feel Good Music", media: "CD" }, ["redacted"]).length, 0);
  assert.equal(matches({ artist: "Someone", title: "Audio Book" }, ["redacted"]).length, 0);
  assert.equal(matches({ artist: "Someone", title: "Album", label: "X50 Records" }, ["redacted"]).length, 0);
});

test("streaming-only blacklist entries skip other media", () => {
  assert.match(blocked({ artist: "Glen Porter", title: "Blessed by a Young Death" }, ["redacted"]), /Glen Porter/);
  assert.equal(matches({ artist: "Glen Porter", title: "Blessed by a Young Death", media: "CD" }, ["redacted"]).length, 0);
  const compare = comparisonRestriction({ artist: "Glen Porter", title: "Blessed by a Young Death", origin: "compare" }, "redacted");
  assert.equal(compare.blocked, false);
  assert.match(compare.warnings.join(" "), /media of this release is unknown/);
  assert.equal(comparisonRestriction({ artist: "Glen Porter", title: "Blessed by a Young Death", media: "WEB", torrentId: 1 }, "redacted").blocked, true);
});

test("Bandcamp descriptions that call the music generated are detected", () => {
  const html = '<div class="tralbumData tralbum-about">The sections of music, all generated using only the voice of an oscillator.</div>';
  assert.match(generatedWording(bandcampDescription(html)), /all generated using only the voice/);
  assert.match(generatedWording("This is a truly generative piece of music."), /generative/);
  assert.equal(generatedWording("The cover artwork was generated by a computer."), null);
  assert.equal(generatedWording("These songs were generated by fans."), null);
  assert.equal(generatedWording("Recorded live in Berlin."), null);
});

test("releases on the Do Not Upload list move from New releases to Excluded", () => {
  const listed = { artist: "Dr. Dre", title: "Detox", checks: [{ tracker: "redacted", status: "missing" }] };
  const allowed = { artist: "Daft Punk", title: "Discovery", checks: [{ tracker: "redacted", status: "missing" }] };
  const views = resultViews({ options: { trackers: ["redacted"] }, results: [listed, allowed], excluded: [] });
  assert.deepEqual(views.results.map((album) => album.title), ["Discovery"]);
  assert.deepEqual(views.excluded.map((album) => album.title), ["Detox"]);
  assert.match(views.excluded[0].uploadRestriction.join(" "), /Redacted release blacklist/);
});

test("releases whose Bandcamp description calls the music generated are hidden in Excluded", () => {
  const generated = {
    artist: "Example Artist",
    title: "Example Release",
    generatedContent: { checked: true, matched: true, quote: "all generated using only the voice" },
    checks: [{ tracker: "redacted", status: "missing" }],
  };
  const views = resultViews({ options: { trackers: ["redacted"] }, results: [generated], excluded: [] });
  assert.deepEqual(views.results.map((album) => album.title), []);
  assert.deepEqual(views.excluded.map((album) => album.title), ["Example Release"]);
  assert.match(views.excluded[0].uploadWarning.join(" "), /Bandcamp description describes this release as generated/);
  assert.match(views.excluded[0].uploadRestriction.join(" "), /describes this release as generated/);
  assert.equal(views.excluded[0].hidden, true);
});

test("a release blocked on only one of two destinations stays visible with a warning", () => {
  const album = {
    artist: "Michael Jackson",
    title: "Super Mix",
    checks: [
      { tracker: "redacted", status: "missing" },
      { tracker: "orpheus", status: "missing" },
    ],
  };
  const restriction = discoveryRestriction(album, ["redacted", "orpheus"]);
  assert.equal(restriction.excluded, false);
  const views = resultViews({ options: { trackers: ["redacted", "orpheus"] }, results: [album] });
  assert.equal(views.results.length, 1);
  assert.match(views.results[0].uploadWarning.join(" "), /Orpheus/);
});

test("releases that are on a tracker without FLAC are still checked", () => {
  const album = {
    artist: "Dr. Dre",
    title: "Detox",
    checks: [{ tracker: "redacted", status: "found", match: { formats: ["MP3"] } }],
  };
  assert.equal(discoveryRestriction(album, ["redacted"]).excluded, true);
});

test("Compare blocks listed releases and warns about possible matches", () => {
  assert.equal(comparisonRestriction({ artist: "Dr. Dre", title: "Detox" }, "redacted").blocked, true);
  const possible = comparisonRestriction({ artist: "Viper", title: "Album" }, "redacted");
  assert.equal(possible.blocked, false);
  assert.ok(possible.warnings.length);
  assert.equal(comparisonRestriction({ artist: "Dr. Dre", title: "Detox" }, "dic").blocked, false);
});

test("saved list items show upload rules for their destination", () => {
  const item = annotateListItem({ origin: "compare", compareTarget: "orpheus", artist: "Michael Jackson", title: "Super Mix" });
  assert.match(item.uploadRestriction.join(" "), /Orpheus/);
  const discovery = annotateListItem({ artist: "Viper", title: "Album", checks: [{ tracker: "redacted", status: "missing" }] });
  assert.match(discovery.uploadWarning.join(" "), /Viper/);
});

test("DIC-only searches do not apply Redacted or Orpheus lists", () => {
  assert.equal(matches({ artist: "Dr. Dre", title: "Detox" }, ["dic"]).length, 0);
});
