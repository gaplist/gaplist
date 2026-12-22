import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { findBestMatch, stripCreditedPrefix, titleSimilarity } from "../src/gaplist/lib/match.js";
import { albumForLookup, contributorNames, loadSourceDetails, sourceGroup } from "../src/gaplist/lib/compare.js";
import { bandcampDescription, bandcampPageInfo, generatedWording, pageMatches, sourceStoreLinks } from "../src/gaplist/lib/generated-content.js";
import {
  annotateUploadChecks,
  creditWarnings,
  generatedTraitWarnings,
  redSiteLogUrl,
  userTranscodeWarning,
} from "../src/gaplist/lib/upload-checks.js";
import { BLOCKLIST_FILE, DEFAULT_BLOCKLIST, blocklistMatches, readBlocklist } from "../src/gaplist/lib/upload-blocklist.js";
import { GazelleClient } from "../src/gaplist/lib/gazelle.js";

const ravelGroup = {
  groupId: 2634590,
  title: "The Flute Album",
  artist: "Célia Oneto Bensaid & Julien Beaudiment",
  artists: ["Maurice Ravel", "Célia Oneto Bensaid", "Julien Beaudiment", "Karine Deshayes"],
  year: 2025,
  formats: ["FLAC"],
  editions: [{ label: "Aparté", media: "WEB", year: 2025 }],
};

test("Ravel: The Flute Album matches the RED group titled The Flute Album", () => {
  assert.ok(titleSimilarity("Ravel: The Flute Album", "The Flute Album") < 76);
  const match = findBestMatch(
    { artist: "Maurice Ravel", title: "Ravel: The Flute Album", year: 2025, label: "Aparté", media: "WEB" },
    [ravelGroup],
    88,
  );
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 2634590);
});

test("composer prefixes are ignored for other classical titles", () => {
  const bach = findBestMatch(
    { artist: "Johann Sebastian Bach", title: "Bach: Goldberg Variations" },
    [{ title: "Goldberg Variations", artist: "Glenn Gould", artists: ["Johann Sebastian Bach", "Glenn Gould"] }],
    88,
  );
  assert.equal(bach?.matched, true);

  const schubert = findBestMatch(
    { artist: "Franz Schubert", title: "Schubert: Symphonies Nos. 2-6, 8" },
    [{ title: "Symphonies Nos. 2-6, 8", artist: "Franz Schubert", artists: ["Franz Schubert"] }],
    88,
  );
  assert.equal(schubert?.matched, true);

  const dashed = findBestMatch(
    { artist: "Johann Sebastian Bach", title: "Bach - Goldberg Variations" },
    [{ title: "Goldberg Variations", artist: "Johann Sebastian Bach" }],
    88,
  );
  assert.equal(dashed?.matched, true);

  const pair = findBestMatch(
    { artist: "Sergei Prokofiev", title: "Prokofiev / Ravel: Piano Concertos", contributors: ["Maurice Ravel"] },
    [{ title: "Piano Concertos", artist: "Sergei Prokofiev", artists: ["Sergei Prokofiev", "Maurice Ravel"] }],
    88,
  );
  assert.equal(pair?.matched, true);
});

test("unrelated albums by the same composer do not match", () => {
  const match = findBestMatch(
    { artist: "Maurice Ravel", title: "Ravel: Boléro", year: 2019, label: "Other Label", media: "CD" },
    [ravelGroup],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  assert.equal(stripCreditedPrefix("Live: At Home", ["Maurice Ravel"]), "Live: At Home");
});

test("the source release passes its composers, performers, and conductor as contributors", () => {
  const item = {
    groupId: 10,
    groupName: "Ravel: The Flute Album",
    artist: "Julien Beaudiment",
    groupYear: 2025,
    musicInfo: {
      composers: [{ id: 1, name: "Maurice Ravel" }],
      artists: [{ id: 2, name: "Julien Beaudiment" }, { id: 3, name: "Célia Oneto Bensaid" }],
      conductor: [{ id: 4, name: "Example Conductor" }],
      with: [{ id: 5, name: "Karine Deshayes" }],
    },
  };
  const torrent = { torrentId: 20, format: "FLAC", media: "WEB", remasterRecordLabel: "Aparté", remasterCatalogueNumber: "AP123" };
  const group = sourceGroup(item, torrent, "orpheus");
  assert.ok(group.contributors.includes("Maurice Ravel"));
  assert.ok(group.contributors.includes("Célia Oneto Bensaid"));
  assert.ok(group.contributors.includes("Example Conductor"));
  assert.ok(group.contributors.includes("Karine Deshayes"));
  assert.equal(group.catalogueNumber, "AP123");
  assert.ok(contributorNames(item, torrent).includes("Maurice Ravel"));

  const match = findBestMatch(
    { artist: group.artist, title: group.title, contributors: group.contributors, year: group.year, label: group.label, media: group.media },
    [ravelGroup],
    88,
  );
  assert.equal(match?.matched, true);
});

test("same artist, year, label, and media with a different title is sent for review", () => {
  const match = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "Example Records", media: "WEB" },
    [{
      groupId: 5,
      title: "Original Title",
      artist: "Example Artist",
      year: 2021,
      editions: [{ label: "Example Records", media: "WEB", year: 2021, catalogueNumber: "ER-1" }],
    }],
    88,
  );
  assert.equal(match?.matched, false);
  assert.equal(match?.review, true);
  assert.equal(match.group.groupId, 5);
});

test("a different catalogue number keeps releases with the same label apart", () => {
  const match = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "Example Records", media: "WEB", catalogueNumber: "ER-1002" },
    [{
      title: "Original Title",
      artist: "Example Artist",
      year: 2021,
      editions: [{ label: "Example Records", media: "WEB", year: 2021, catalogueNumber: "ER-1001" }],
    }],
    88,
  );
  assert.notEqual(match?.review, true);
});

test("target groups keep label, media, and catalogue number from their torrents", () => {
  const client = new GazelleClient("redacted", "test");
  const [group] = client.parseBrowse({
    results: [{
      groupId: 2634590,
      groupName: "The Flute Album",
      artist: "Célia Oneto Bensaid & Julien Beaudiment",
      groupYear: 2025,
      torrents: [{ format: "FLAC", media: "WEB", remasterRecordLabel: "Aparté", remasterCatalogueNumber: "AP123", remasterYear: 2025 }],
    }],
  });
  assert.deepEqual(group.editions, [{ label: "Aparté", media: "WEB", catalogueNumber: "AP123", upc: "", year: 2025 }]);
  const [shaped] = client.parseBrowse({
    results: [{
      groupId: 17,
      groupName: "סמר",
      artist: "Yair Dalal (יאיר דלאל)",
      groupYear: 1997,
      torrents: [{ format: "FLAC", media: "CD", fileCount: 8, size: 250000000, remasterYear: 1997 }],
    }],
  });
  assert.deepEqual(shaped.editions, [{ label: "", media: "CD", catalogueNumber: "", upc: "", year: 1997, fileCount: 8, size: 250000000 }]);
});

test("the RED site log link searches for the artist and title", () => {
  assert.equal(
    redSiteLogUrl({ artist: "Éliane Radigue", title: "In Memoriam-Ostinato / Danse des Dakinis" }),
    `https://redacted.sh/log.php?search=${encodeURIComponent("Éliane Radigue In Memoriam-Ostinato / Danse des Dakinis")}`,
  );
});

test("the Éliane Radigue vinyl source gets a vinyl note", () => {
  const item = annotateUploadChecks({
    artist: "Éliane Radigue",
    title: "In Memoriam-Ostinato / Danse des Dakinis",
    year: 2022,
    label: "Alga Marghen",
    media: "Vinyl",
  });
  assert.equal(item.vinylNote, "Vinyl rip: check for skips and channel problems.");
  assert.equal(item.hidden, false);
  assert.ok(item.riskSummary.includes("Vinyl"));
});

test("an Orpheus EP reaches the matcher with its type, track count, and size", async () => {
  const client = {
    tracker: { id: "orpheus" },
    async request() {
      return {
        group: { releaseType: 5 },
        torrents: [{ id: 9, media: "WEB", format: "FLAC", fileCount: 4, size: 80_000_000 }],
      };
    },
  };
  const listed = sourceGroup(
    { groupId: 3, groupName: "Thirst", artist: "Reid Willis", groupYear: 2018 },
    { torrentId: 9, media: "WEB", format: "FLAC", fileCount: 4, size: 80_000_000 },
    "orpheus",
  );
  const loaded = await loadSourceDetails(client, { ...listed, releaseType: null }, undefined);
  const album = albumForLookup(loaded);
  assert.equal(album.releaseType, 5);
  assert.equal(album.fileCount, 4);
  assert.equal(album.size, 80_000_000);
  assert.equal(album.title, "Thirst");
  const match = findBestMatch(album, [{
    groupId: 44,
    artist: "Reid Willis",
    title: "Thirst - EP",
    year: 2018,
    releaseType: 5,
    editions: [{ label: "", media: "WEB", year: 2018, catalogueNumber: "", fileCount: 4, size: 82_000_000 }],
  }], 88);
  assert.equal(match?.matched, true);
  assert.equal(match.group.title, "Thirst - EP");

  const shapeOnly = findBestMatch(
    { ...album, title: "Another Record", releaseType: 1 },
    [{
      artist: "Reid Willis",
      title: "Different Name",
      year: 2018,
      editions: [{ label: "", media: "WEB", year: 2018, fileCount: 4, size: 83_000_000 }],
    }],
    88,
  );
  assert.equal(shapeOnly?.review, true);
  assert.notEqual(shapeOnly?.matched, true);
  assert.ok(shapeOnly.evidence.includes("same track count and size"));
});

test("reported and trumpable source torrents are flagged", () => {
  const group = sourceGroup(
    { groupId: 1, groupName: "Release", artist: "Artist" },
    { torrentId: 2, format: "FLAC", reported: true, canBeTrumped: true },
    "orpheus",
  );
  assert.equal(group.reported, true);
  assert.equal(group.trumpable, true);
  const item = annotateUploadChecks(group, "Orpheus");
  assert.deepEqual(item.sourceFlagWarnings, [
    "Orpheus marks this source torrent as reported.",
    "Orpheus marks this source torrent as trumpable.",
  ]);
  assert.ok(item.riskSummary.includes("Reported source"));
  assert.ok(item.riskSummary.includes("Trumpable source"));
});

const milieuAbout = `<div class="tralbumData tralbum-about">The 39th Sleepbuilding broadcast consists of three different and independently lengthy sections of music, all generated using only the voice of the VCZIII A monophonic analog oscillator - a modern remake of the first oscillator section in the EMS VCS3 synthesizer from 1969 by Feedback Modules.<br><br>All of the chords and overlaid melodic interplay were derived from a single monophonic note, making this a truly generative piece of music.</div>`;

const milieuPage = `
  <meta property="og:site_name" content="Milieu">
  <h2 class="trackTitle">Green Sun Piano</h2>
  <script>{"byArtist":{"@type":"MusicGroup","name":"Milieu"},"datePublished":"31 Jul 2025 00:00:00 GMT"}</script>
  ${milieuAbout}
  <div class="tralbumData tralbum-credits">released July 31, 2025</div>
`;

test("Milieu's Green Sun Piano Bandcamp description is detected as generated", () => {
  assert.match(generatedWording(bandcampDescription(milieuAbout)), /generated|generative/);
  assert.match(generatedWording("The sections of music, all generated using only the voice of an oscillator."), /all generated using only the voice/);
  const item = annotateUploadChecks({
    artist: "Milieu",
    title: "Green Sun Piano",
    year: 2025,
    label: "Milieu Music Digital",
    catalogueNumber: "MMD127",
    media: "WEB",
    generatedContent: { checked: true, matched: true, quote: generatedWording(bandcampDescription(milieuAbout)) },
  });
  assert.equal(item.hidden, true);
  assert.ok(item.blocklist.some((reason) => /Milieu Music/.test(reason)));
});

test("a source entry that swaps the Milieu artist and title still matches the Bandcamp page", () => {
  assert.equal(pageMatches(milieuPage, { artist: "Green Sun Piano", title: "Milieu" }), true);
  assert.equal(pageMatches(milieuPage, { artist: "Milieu", title: "Green Sun Piano" }), true);
  assert.equal(pageMatches(milieuPage, { artist: "Someone Else", title: "Another Album" }), false);
  const item = annotateUploadChecks({ artist: "Green Sun Piano", title: "Milieu", label: "Milieu Music Digital" });
  assert.equal(item.hidden, true);
});

test("the upload blocklist is a JSON file in the config directory with the seeded names", () => {
  assert.match(BLOCKLIST_FILE, /upload-blocklist\.json$/);
  const list = readBlocklist();
  const saved = JSON.parse(fs.readFileSync(BLOCKLIST_FILE, "utf8"));
  for (const name of ["Green Sun Piano", "Imaginerial Arts", "Magical Holiday Orchestra"]) {
    assert.ok(DEFAULT_BLOCKLIST.artists.includes(name));
    assert.ok(saved.artists.includes(name));
  }
  assert.ok(saved.labels.includes("Milieu Music"));
  assert.ok(list.problematicLabels.includes("X5 Music Group"));
  assert.ok(blocklistMatches({ artist: "Milieu", title: "Green Sun Piano", label: "Milieu Music Digital" }).length > 0);
  assert.ok(blocklistMatches({ artist: "Other", title: "Other", store: { label: "Milieu Music" } }).length > 0);
  assert.deepEqual(blocklistMatches({ artist: "Radiohead", title: "OK Computer", label: "Parlophone" }), []);
  assert.deepEqual(blocklistMatches({ artist: "Someone", title: "A Tribute to Green Sun Piano" }), []);
  assert.deepEqual(generatedTraitWarnings({ artist: "Entertainment Tonight Band", title: "Album" }), []);
});

const carolsPage = `
  <meta property="og:site_name" content="Magical Holiday Orchestra">
  <h2 class="trackTitle">Carols Of A New Christmas</h2>
  <script>{"byArtist":{"@type":"MusicGroup","name":"Imaginerial Arts &amp; Entertainment Group LLC"},"publisher":{"name":"Imaginerial Arts &amp; Entertainment Group LLC"},"datePublished":"17 Nov 2025 00:00:00 GMT"}</script>
  <div class="tralbumData tralbum-credits">
    released November 17, 2025
  </div>
`;

test("Carols Of A New Christmas gets generated-music trait warnings and a blocklist match", () => {
  const info = bandcampPageInfo(carolsPage);
  assert.equal(info.artist, "Imaginerial Arts & Entertainment Group LLC");
  assert.equal(info.year, 2025);
  assert.deepEqual(info.credits, []);
  assert.equal(info.hasSupporters, false);
  const item = annotateUploadChecks({
    artist: "Imaginerial Arts & Entertainment Group LLC",
    title: "Carols Of A New Christmas",
    year: 2025,
    media: "WEB",
    store: info,
    discography: { count: 1, firstYear: 2025, genres: [] },
  });
  const traits = item.traitWarnings.join(" ");
  assert.match(traits, /company name/);
  assert.match(traits, /generic orchestra or project name with a single release/);
  assert.match(traits, /no credits and no supporters/);
  assert.match(traits, /seasonal/);
  assert.equal(item.hidden, true);
  assert.ok(item.riskSummary.includes("Generated-music traits"));
});

test("trait warnings stay visible and do not hide a release by themselves", () => {
  const item = annotateUploadChecks({ artist: "Example Band", title: "Christmas Songs", year: 2010 });
  assert.ok(item.traitWarnings.length > 0);
  assert.equal(item.hidden, false);
  assert.deepEqual(generatedTraitWarnings({ artist: "Radiohead", title: "Kid A" }), []);
});

const tavernPage = `
  <meta property="og:site_name" content="Roxane Genot">
  <h2 class="trackTitle">Tavern Tales From The West</h2>
  <script>{"byArtist":{"@type":"MusicGroup","name":"Roxane Genot"},"datePublished":"30 Jun 2023 00:00:00 GMT"}</script>
  <div class="tralbumData tralbum-credits">released June 30, 2023</div>
`;

test("Tavern Tales From The West warns that the source lists Various Artists", () => {
  const store = { ...bandcampPageInfo(tavernPage), source: "Bandcamp" };
  const warnings = creditWarnings({ artist: "Various Artists", title: "Tavern Tales From The West", year: 2023, store });
  assert.ok(warnings.includes("Source lists Various Artists, Bandcamp lists Roxane Genot."));
});

const violentPurplePage = `
  <meta property="og:site_name" content="meganeko">
  <h2 class="trackTitle">Violent Purple</h2>
  <script>{"byArtist":{"@type":"MusicGroup","name":"meganeko"},"datePublished":"29 Apr 2022 00:00:00 GMT"}</script>
  <div class="tralbumData tralbum-credits">released April 29, 2022</div>
`;

test("Violent Purple warns about the artist, the year, and the self-titled credit", () => {
  const store = { ...bandcampPageInfo(violentPurplePage), source: "Bandcamp" };
  const item = annotateUploadChecks({ artist: "Violent Purple", title: "Violent Purple", year: 2017, store });
  const warnings = item.creditWarnings.join(" ");
  assert.match(warnings, /Self-titled release/);
  assert.match(warnings, /Source lists Violent Purple, Bandcamp lists meganeko/);
  assert.match(warnings, /Source lists the year 2017, Bandcamp lists 2022/);
  assert.ok(item.riskSummary.includes("Credits"));
  assert.equal(item.hidden, false);
});

test("matching store credits do not produce a warning", () => {
  assert.deepEqual(creditWarnings({
    artist: "Roxane Genot",
    title: "Tavern Tales From The West",
    year: 2023,
    store: { source: "Bandcamp", artist: "Roxane Genot", year: 2023 },
  }), []);
});

test("store links in the source description are found", () => {
  const links = sourceStoreLinks(`
    [url=https://roxanegenot.bandcamp.com/album/tavern-tales-from-the-west]Bandcamp[/url]
    https://www.qobuz.com/us-en/album/tavern-tales/abc
    https://www.deezer.com/album/123
    https://www.discogs.com/release/456
    https://musicbrainz.org/release/9e22e4f0-9613-4777-92c7-2b69e1001464
  `);
  assert.equal(links.length, 5);
});

test("the Ravel uploader downconversion in the source description is flagged", () => {
  const warning = userTranscodeWarning("Source: WEB\nTranscode process: sox input.flac -b 16 output.flac rate -v -L 48000 dither");
  assert.equal(warning, "16-bit made by the uploader from the 24-bit files. Check RED's rules, and prefer the store's 16-bit release if one exists.");
  assert.equal(userTranscodeWarning("Ripped from CD with Exact Audio Copy."), null);
  assert.equal(userTranscodeWarning("This release was not transcoded. Original FLAC from the store."), null);
  assert.equal(userTranscodeWarning("Transcode process: sox input.flac output.flac rate -v -L 96000 dither", "24bit Lossless"), null);
  const item = annotateUploadChecks({
    artist: "Maurice Ravel",
    title: "Ravel: The Flute Album",
    encoding: "Lossless",
    description: "Transcode process: sox input.flac -b 16 output.flac rate -v -L 48000 dither",
  });
  assert.ok(item.riskSummary.includes("User transcode"));
});

test("a result with no problems has an empty risk summary", () => {
  const item = annotateUploadChecks({ artist: "Radiohead", title: "OK Computer", year: 1997, media: "CD", label: "Parlophone" });
  assert.deepEqual(item.riskSummary, []);
});
