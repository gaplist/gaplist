import test from "node:test";
import assert from "node:assert/strict";
import {
  artistHistoryNote,
  catalogueWarning,
  checkCatalogue,
  formatBounty,
  matchingRequests,
  needsCatalogueCheck,
  sourceAgeNote,
  summarizeArtistHistory,
} from "../src/gaplist/lib/trust-checks.js";
import { annotateUploadChecks, siteLogUrl } from "../src/gaplist/lib/upload-checks.js";
import { sourceGroup } from "../src/gaplist/lib/compare.js";
import { compareListItem } from "../src/gaplist/lib/lists.js";
import { annotateListItem } from "../src/gaplist/lib/upload-rules.js";

test("site log links use the destination tracker", () => {
  const item = { artist: "Éliane Radigue", title: "In Memoriam-Ostinato / Danse des Dakinis" };
  assert.equal(siteLogUrl(item, "redacted"), `https://redacted.sh/log.php?search=${encodeURIComponent("Éliane Radigue In Memoriam-Ostinato / Danse des Dakinis")}`);
  assert.equal(siteLogUrl({ artist: "test", title: "" }, "orpheus"), "https://orpheus.network/log.php?search=test");
});

test("WEB releases from 2023 on need a catalogue entry or a physical release", () => {
  assert.equal(needsCatalogueCheck({ media: "WEB", year: 2023 }), true);
  assert.equal(needsCatalogueCheck({ media: "WEB", year: 2022 }), false);
  assert.equal(needsCatalogueCheck({ media: "CD", year: 2025 }), false);

  const missing = annotateUploadChecks({
    artist: "Imaginerial Arts & Entertainment Group LLC",
    title: "Carols Of A New Christmas",
    year: 2025,
    media: "WEB",
    catalogue: { checked: true, discogs: "", musicbrainz: "", physical: false, discogsChecked: true, musicbrainzChecked: true },
  });
  assert.match(missing.catalogueWarning, /no Discogs or MusicBrainz entry and no physical release/);
  assert.ok(missing.riskSummary.includes("No catalogue entry"));
});

test("catalogue lookup accepts MusicBrainz, Discogs, source links, and physical media", async () => {
  const item = { artist: "Example Artist", title: "Example Album", year: 2024, media: "WEB" };
  const musicbrainz = await checkCatalogue(item, {
    musicBrainzLookup: async () => ({ found: true, physical: true, url: "https://musicbrainz.org/release/abc" }),
    discogsLookup: async () => ({ checked: true, found: false }),
  });
  assert.equal(musicbrainz.musicbrainz, "https://musicbrainz.org/release/abc");
  assert.equal(catalogueWarning({ ...item, catalogue: musicbrainz }), "");

  const discogs = await checkCatalogue(item, {
    discogsToken: "token",
    musicBrainzLookup: async () => ({ found: false, physical: false, url: "" }),
    discogsLookup: async () => ({ checked: true, found: true, physical: false, url: "https://www.discogs.com/release/1" }),
  });
  assert.equal(discogs.discogs, "https://www.discogs.com/release/1");
  assert.equal(catalogueWarning({ ...item, catalogue: discogs }), "");

  const linked = await checkCatalogue({
    ...item,
    storeLinks: ["https://www.discogs.com/release/456", "https://musicbrainz.org/release/9e22e4f0-9613-4777-92c7-2b69e1001464"],
  }, {
    musicBrainzLookup: async () => { throw new Error("lookup should be skipped"); },
  });
  assert.equal(linked.discogs, "https://www.discogs.com/release/456");
  assert.match(linked.musicbrainz, /musicbrainz\.org/);

  const failed = await checkCatalogue(item, {
    musicBrainzLookup: async () => { throw new Error("MusicBrainz is busy."); },
  });
  assert.equal(catalogueWarning({ ...item, catalogue: failed }), "");
});

test("an artist with older RED releases is low risk", () => {
  const item = { artist: "Roxane Genot", title: "Tavern Tales From The West", year: 2023, media: "WEB", destination: "missing-flac", groupId: 44, targetUrl: "https://redacted.sh/torrents.php?id=1" };
  const history = summarizeArtistHistory([
    { groupId: 1, title: "Tavern Tales From The West", year: 2023 },
    { groupId: 2, title: "Earlier Album", year: 2019 },
    { groupId: 3, title: "Another Album", year: 2021 },
  ], item, true);
  assert.equal(history.older, 2);
  assert.equal(history.earliestYear, 2019);
  const note = artistHistoryNote({ ...item, artistHistory: history });
  assert.equal(note.level, "low");
  assert.match(note.text, /already has 2 older releases on Redacted, going back to 2019/);
  assert.ok(annotateUploadChecks({ ...item, artistHistory: history }).trustSignals.includes("Artist known on RED"));
});

test("the same release already on RED is not counted as another release by the artist", () => {
  const item = {
    artist: "New Artist",
    title: "Only Release",
    year: 2025,
    media: "WEB",
    destination: "missing-flac",
    groupId: 77,
    targetUrl: "https://redacted.sh/torrents.php?id=900",
  };
  const history = summarizeArtistHistory([{ groupId: 900, title: "Only Release", year: 2025 }], item, true);
  assert.equal(history.releases, 0);
  assert.equal(artistHistoryNote({ ...item, artistHistory: history }).level, "high");
});

test("a Discogs artist link does not count as a release entry", async () => {
  const catalogue = await checkCatalogue({
    artist: "Example Artist",
    title: "Example Album",
    year: 2025,
    media: "WEB",
    storeLinks: ["https://www.discogs.com/artist/123-Example"],
    discogsUrl: "https://www.discogs.com/artist/123-Example",
  }, {
    musicBrainzLookup: async () => ({ found: false, physical: false, url: "" }),
  });
  assert.equal(catalogue.discogs, "");
  assert.match(catalogueWarning({ artist: "Example Artist", title: "Example Album", year: 2025, media: "WEB", catalogue }), /no Discogs or MusicBrainz entry/);
});

test("compare releases added to a list keep their upload warnings", () => {
  const saved = compareListItem({
    artist: "Violent Purple",
    title: "Violent Purple",
    year: 2017,
    groupId: 1,
    torrentId: 1006,
    media: "WEB",
    store: { source: "Bandcamp", artist: "meganeko", title: "Violent Purple", year: 2022, date: "2022-04-29" },
    transcodeWarning: "16-bit made by the uploader from the 24-bit files. Check RED's rules, and prefer the store's 16-bit release if one exists.",
    reported: true,
    catalogue: { checked: true, discogs: "", musicbrainz: "", physical: false, discogsChecked: true },
  }, { id: "comparison", source: "orpheus", target: "redacted", sourceName: "Orpheus", targetName: "Redacted" });
  const item = annotateListItem(saved);
  assert.ok(item.creditWarnings.some((warning) => /Bandcamp lists meganeko/.test(warning)));
  assert.match(item.transcodeWarning, /16-bit made by the uploader/);
  assert.ok(item.sourceFlagWarnings.some((warning) => /reported/.test(warning)));
  assert.ok(item.riskSummary.includes("User transcode"));
  assert.ok(item.riskSummary.includes("Credits"));
});

test("a failed Discogs lookup is not described as a missing token", async () => {
  const item = { artist: "Example Artist", title: "Example Album", year: 2025, media: "WEB" };
  const catalogue = await checkCatalogue(item, {
    discogsToken: "token",
    musicBrainzLookup: async () => ({ found: false, physical: false, url: "" }),
    discogsLookup: async () => { throw new Error("Discogs returned HTTP 503."); },
  });
  const warning = catalogueWarning({ ...item, catalogue });
  assert.match(warning, /Discogs could not be checked/);
  assert.doesNotMatch(warning, /no Discogs token/);
});

test("source releases keep their UPC for duplicate review", () => {
  const group = sourceGroup(
    { groupId: 1, groupName: "Release", artist: "Artist" },
    { torrentId: 2, format: "FLAC", upc: "0123456789012" },
    "orpheus",
  );
  assert.equal(group.upc, "0123456789012");
});

test("an artist RED has never seen with a WEB release from 2023 is high risk", () => {
  const item = {
    artist: "Green Sun Piano",
    title: "Milieu",
    year: 2025,
    media: "WEB",
    artistHistory: summarizeArtistHistory([], {}, false),
  };
  const note = artistHistoryNote(item);
  assert.equal(note.level, "high");
  assert.match(note.text, /new to Redacted/);
  assert.ok(annotateUploadChecks(item).riskSummary.includes("Artist new to RED"));
});

test("source torrent age and snatches are shown", () => {
  const now = Date.parse("2026-12-21T00:00:00Z");
  const old = sourceAgeNote({ uploadedAt: now - 3 * 365 * 24 * 60 * 60 * 1000, snatches: 42 }, "Orpheus", now);
  assert.equal(old.level, "low");
  assert.match(old.text, /on Orpheus for 3 years, 42 snatches/);

  const recent = sourceAgeNote({ uploadedAt: now - 3 * 24 * 60 * 60 * 1000, snatches: 1 }, "Orpheus", now);
  assert.equal(recent.level, "recent");
  assert.match(recent.text, /uploaded recently/);

  const group = sourceGroup(
    { groupId: 1, groupName: "Release", artist: "Artist" },
    { torrentId: 2, format: "FLAC", snatched: 17, time: "2023-01-02 03:04:05" },
    "orpheus",
  );
  assert.equal(group.snatches, 17);
  assert.ok(group.uploadedAt);
});

test("open RED requests that match the release are listed with their bounty", () => {
  const item = { artist: "Logistics", title: "Fear Not", year: 2012 };
  const requests = matchingRequests(item, [
    {
      requestId: 185971,
      title: "Fear Not",
      year: 2012,
      bounty: 245366784,
      isFilled: false,
      artists: [[{ id: 1460, name: "Logistics" }]],
    },
    {
      requestId: 2,
      title: "Fear Not",
      year: 2012,
      isFilled: true,
      artists: [[{ name: "Logistics" }]],
    },
    {
      requestId: 3,
      title: "Fear Not",
      year: 2012,
      isFilled: false,
      artists: [[{ name: "Someone Else" }]],
    },
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://redacted.sh/requests.php?action=view&id=185971");
  assert.equal(formatBounty(requests[0].bounty), "234.00 MiB");
  assert.ok(annotateUploadChecks({ ...item, openRequests: requests }).trustSignals.includes("Open RED request"));
});
