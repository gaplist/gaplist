import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lookupAlbum } from "../src/gaplist/lib/jobs.js";
import {
  FixtureClient,
  parseExplainArgs,
  replayLookup,
  stripSecrets,
  verdictFor,
} from "../src/gaplist/lib/explain.js";

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "lookup");

const cases = [
  {
    name: "Ravel: The Flute Album is already on Redacted as The Flute Album",
    fixture: "ravel-flute-album.json",
    album: {
      artist: "Maurice Ravel performed by Julien Beaudiment",
      title: "Ravel: The Flute Album",
      year: 2025,
      label: "Aparté",
      media: "WEB",
      contributors: ["Maurice Ravel", "Julien Beaudiment"],
    },
    group: {
      groupId: 2634590,
      title: "The Flute Album",
      artist: "Julien Beaudiment",
      artists: ["Maurice Ravel", "Célia Oneto Bensaid", "Julien Beaudiment"],
      year: 2025,
      formats: ["FLAC"],
      editions: [{ label: "Aparté", media: "WEB", catalogueNumber: "", year: 2025 }],
    },
  },
  {
    name: "Franz Schubert: Symphonies № 2-6, 8 is already on Redacted as Symphonies Nos. 2, 3, 4, 5, 6 & 8",
    fixture: "schubert-symphonies.json",
    album: {
      artist: "Franz Schubert performed by Berliner Philharmoniker under Lorin Maazel",
      title: "Franz Schubert: Symphonies № 2-6, 8",
      year: 1998,
      label: "Deutsche Grammophon",
      media: "CD",
      catalogueNumber: "457 964-2",
      contributors: ["Franz Schubert", "Berliner Philharmoniker", "Lorin Maazel"],
    },
    group: {
      groupId: 1508652,
      title: "Symphonies Nos. 2, 3, 4, 5, 6 & 8",
      artist: "Berliner Philharmoniker",
      artists: ["Franz Schubert", "Berliner Philharmoniker"],
      year: 1998,
      formats: ["FLAC"],
      editions: [{ label: "Deutsche Grammophon", media: "CD", catalogueNumber: "457 964-2", year: 1998 }],
    },
  },
  {
    name: "Amen Hayr Surb with the Scred typo is already on Redacted as Sacred Music",
    fixture: "amen-hayr-surb.json",
    album: {
      artist: "Johann Sebastian Bach performed by Davit Melkonyan and Lilit Tonoyan",
      title: "Amen Hayr Surb: Armenian Scred Music, Johann Sebastian Bach",
      year: 2018,
      label: "Kaleidos",
      media: "WEB",
      contributors: ["Johann Sebastian Bach", "Davit Melkonyan", "Lilit Tonoyan"],
    },
    group: {
      groupId: 882245,
      title: "Amen Hayr Surb: Armenian Sacred Music, Johann Sebastian Bach",
      artist: "Davit Melkonyan",
      artists: ["Johann Sebastian Bach", "Davit Melkonyan", "Lilit Tonoyan"],
      year: 2018,
      formats: ["FLAC"],
      editions: [{ label: "Kaleidos", media: "WEB", catalogueNumber: "", year: 2018 }],
    },
  },
  {
    name: "Fool's Gold Presents: Loosies is already on Redacted as Loosies",
    fixture: "fools-gold-loosies.json",
    album: {
      artist: "Various Artists",
      title: "Fool's Gold Presents: Loosies",
      year: 2012,
      label: "Fool's Gold Records",
      media: "WEB",
      catalogueNumber: "FGR078",
      contributors: ["A-Trak", "Nick Catchdubs"],
    },
    group: {
      groupId: 358711,
      title: "Loosies",
      artist: "A-Trak",
      artists: ["A-Trak", "Nick Catchdubs"],
      year: 2012,
      formats: ["FLAC"],
      editions: [{ label: "Fool's Gold Records", media: "WEB", catalogueNumber: "FGR078", year: 2012 }],
    },
  },
  {
    name: "Dead & Company at the Kia Forum is already on Redacted as Live At Kia Forum",
    fixture: "dead-and-company-kia-forum.json",
    album: {
      artist: "Dead & Company",
      title: "2023-05-19: Kia Forum, Inglewood, CA",
      year: 2023,
      label: "Rhino",
      media: "WEB",
    },
    group: {
      groupId: 2386856,
      title: "Live At Kia Forum, Inglewood, CA 51923",
      artist: "Dead & Company",
      artists: ["Dead & Company"],
      year: 2023,
      formats: ["FLAC"],
      editions: [{ label: "Rhino", media: "WEB", catalogueNumber: "", year: 2024 }],
    },
  },
  {
    name: "Romeo and Juliet - Complete ballet is already on Redacted as Romeo & Juliet, Op. 64",
    fixture: "romeo-and-juliet-ballet.json",
    album: {
      artist: "Sergei Prokofiev performed by Baltimore Symphony Orchestra under Marin Alsop",
      title: "Romeo and Juliet - Complete ballet",
      year: 2018,
      label: "Naxos",
      media: "WEB",
      contributors: ["Sergei Prokofiev", "Baltimore Symphony Orchestra", "Marin Alsop"],
    },
    group: {
      groupId: 783186,
      title: "Romeo & Juliet, Op. 64",
      artist: "Baltimore Symphony Orchestra",
      artists: ["Sergei Prokofiev", "Baltimore Symphony Orchestra", "Marin Alsop"],
      year: 2018,
      formats: ["FLAC"],
      editions: [{ label: "Naxos", media: "WEB", catalogueNumber: "", year: 2018 }],
    },
  },
  {
    name: "The long Prokofiev piano title is already on Redacted as Prokofiev: Piano Sonatas Nos. 1-9",
    fixture: "prokofiev-piano-sonatas.json",
    album: {
      artist: "Sergei Prokofiev performed by Matti Raekallio",
      title: "Piano Sonatas Nos. 1-9, Romeo and Juliet, Visions fugitives, other piano works",
      year: 2011,
      label: "Ondine",
      media: "WEB",
      catalogueNumber: "ODE 1103-2Q",
      contributors: ["Sergei Prokofiev", "Matti Raekallio"],
    },
    group: {
      groupId: 883367,
      title: "Prokofiev: Piano Sonatas Nos. 1-9",
      artist: "Matti Raekallio",
      artists: ["Sergei Prokofiev", "Matti Raekallio"],
      year: 2011,
      formats: ["FLAC"],
      editions: [{ label: "Ondine Oy, Helsinki", media: "CD", catalogueNumber: "ODE 1103-2Q", year: 2011 }],
    },
  },
  {
    name: "A Way of Making Ghosts is already on Redacted under the same title",
    fixture: "a-way-of-making-ghosts.json",
    album: {
      artist: "Aaron Cassidy performed by MusikFabrik",
      title: "A Way of Making Ghosts",
      year: 2022,
      label: "Kairos",
      media: "WEB",
      contributors: ["Aaron Cassidy", "MusikFabrik"],
    },
    group: {
      groupId: 1843155,
      title: "A Way of Making Ghosts",
      artist: "musikFabrik",
      artists: ["Aaron Cassidy", "musikFabrik"],
      year: 2022,
      formats: ["FLAC"],
      editions: [{ label: "Kairos", media: "WEB", catalogueNumber: "", year: 2022 }],
    },
  },
];

function fixturePath(name) {
  return path.join(fixtureDir, name);
}

function handwrittenClient(group) {
  return {
    tracker: { id: "redacted", name: "Redacted" },
    async artistReleases() {
      return { found: true, name: group.artist, groups: [group] };
    },
    async browse() {
      return [group];
    },
  };
}

async function replayFixture(file) {
  const fixture = JSON.parse(fs.readFileSync(fixturePath(file), "utf8"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Lookup tests must not use the network.");
  };
  try {
    const sourceClient = new FixtureClient(fixture.source, fixture.responses);
    const targetClient = new FixtureClient(fixture.target, fixture.responses);
    sourceClient.cache.clear();
    targetClient.cache.clear();
    return await replayLookup({
      sourceClient,
      targetClient,
      torrent: fixture.torrent,
      group: fixture.group,
      threshold: fixture.threshold || 88,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function verdictFromFixture(file) {
  return (await replayFixture(file)).verdict;
}

async function verdictFromGroup(album, group) {
  const match = await lookupAlbum(handwrittenClient(group), album, 88, new AbortController().signal);
  return verdictFor(match, album, 88);
}

for (const entry of cases) {
  test(entry.name, { todo: entry.todo || false }, async () => {
    const verdict = fs.existsSync(fixturePath(entry.fixture))
      ? await verdictFromFixture(entry.fixture)
      : await verdictFromGroup(entry.album, entry.group);
    assert.ok(verdict === "matched" || verdict === "review", verdict);
  });
}

test("the Bach typo and Loosies lookups retrieve their Redacted groups", async () => {
  const amen = await replayFixture("amen-hayr-surb.json");
  const loosies = await replayFixture("fools-gold-loosies.json");
  assert.equal(amen.seen.some((group) => Number(group.groupId) === 882245), true);
  assert.equal(loosies.seen.some((group) => Number(group.groupId) === 358711), true);
});

test("a definite artist match stops before catalogue and file-name searches", async () => {
  const result = await replayFixture("amen-hayr-surb.json");
  const later = result.searches.filter((search) => (
    search.tracker === "redacted"
    && (search.params.cataloguenumber || search.params.remastercataloguenumber || search.params.filelist || search.params.recordlabel)
  ));
  assert.equal(result.verdict, "matched");
  assert.equal(later.length, 0);
});

test("the Schubert symphony set matches on the artist search", async () => {
  const result = await replayFixture("schubert-symphonies.json");
  const later = result.searches.filter((search) => (
    search.tracker === "redacted"
    && (search.params.cataloguenumber || search.params.remastercataloguenumber || search.params.filelist || search.params.recordlabel)
  ));
  assert.equal(result.verdict, "matched");
  assert.equal(result.seen.some((group) => Number(group.groupId) === 1508652), true);
  assert.equal(later.length, 0);
});

test("replay arguments accept a torrent or a group", () => {
  assert.deepEqual(
    parseExplainArgs(["--source", "orpheus", "--target", "redacted", "--torrent", "3329484"]),
    { source: "orpheus", target: "redacted", torrent: "3329484", group: "", threshold: 88, saveFixtures: "" },
  );
  assert.equal(
    parseExplainArgs(["--source", "orpheus", "--target", "redacted", "--group", "1493225"]).group,
    "1493225",
  );
});

test("saved fixtures drop keys, passkeys, announce URLs, and user IDs", () => {
  const cleaned = stripSecrets({
    userId: 42,
    apiKey: "secret",
    torrent: {
      id: 7,
      announce: "https://flacsfor.me/announce",
      info: "https://tracker.example/announce?passkey=abc123",
    },
    link: "https://tracker.example/x?authkey=abcd&torrent_pass=efgh",
  });
  assert.equal(cleaned.userId, undefined);
  assert.equal(cleaned.apiKey, undefined);
  assert.equal(cleaned.torrent.announce, undefined);
  assert.equal(cleaned.torrent.id, 7);
  assert.match(cleaned.torrent.info, /removed announce URL/);
  assert.doesNotMatch(cleaned.link, /abcd|efgh/);
});
