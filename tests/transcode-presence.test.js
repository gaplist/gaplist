import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-presence-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const presence = JSON.parse(await fs.readFile(new URL("./fixtures/transcode/presence.json", import.meta.url), "utf8"));
const infoDict = Buffer.from("d6:lengthi1e4:name4:test12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae");
const torrentBytes = Buffer.concat([Buffer.from("d4:info"), infoDict, Buffer.from("e")]);
const byteHash = createHash("sha1").update(infoDict).digest("hex");

const { assessTranscode, startTranscodeScan, waitForTranscodeScan, resetTranscodeState } = await import("../src/gaplist/lib/transcode.js");
const { caesuraFolder, caesuraPaths } = await import("../src/gaplist/lib/caesura-name.js");
const { infoHashFromTorrent } = await import("../src/gaplist/lib/torrent-hash.js");
const { classifyQbitTorrent, normalizeQbitUrl, qbitTorrents, testQbit } = await import("../src/gaplist/lib/qbit.js");

function flac(id, extra = {}) {
  return {
    id,
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2020,
    remasterTitle: "",
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: "SP-01",
    description: "24-bit 96 kHz",
    filePath: "Short",
    fileList: "01 First.flac{{{1000}}}",
    ...extra,
  };
}

test("the info hash is the SHA1 of the raw info dict", () => {
  assert.equal(infoHashFromTorrent(torrentBytes), byteHash);
  assert.equal(infoHashFromTorrent(Buffer.from("d4:spam4:teste")), "");
  const nested = Buffer.concat([
    Buffer.from("d4:metad4:info3:yes"),
    Buffer.from("e4:info"),
    infoDict,
    Buffer.from("e"),
  ]);
  assert.equal(infoHashFromTorrent(nested), byteHash);
});

test("qBittorrent states use the three labels, and only a complete healthy torrent is zero-download", () => {
  assert.deepEqual(classifyQbitTorrent(null), { status: "missing", label: "Not in client", zeroDownload: false });
  assert.deepEqual(classifyQbitTorrent({ progress: 1, state: "uploading" }), { status: "present", label: "Seeding, files present", zeroDownload: true });
  assert.deepEqual(classifyQbitTorrent({ progress: 1, state: "pausedUP" }), { status: "present", label: "Seeding, files present", zeroDownload: true });
  assert.equal(classifyQbitTorrent({ progress: 0.42, state: "downloading" }).label, "In client, incomplete");
  assert.equal(classifyQbitTorrent({ progress: 0.42, state: "downloading" }).zeroDownload, false);
  assert.equal(classifyQbitTorrent({ progress: 1, state: "error" }).label, "In client, incomplete");
  assert.equal(classifyQbitTorrent({ progress: 1, state: "missingFiles" }).zeroDownload, false);
});

test("qBittorrent errors never include the password, and a password in the address is rejected", async () => {
  const password = "s3cret-qbit-password";
  await assert.rejects(
    () => qbitTorrents({ qbitUrl: "http://127.0.0.1:9", qbitUser: "gaplist", qbitPassword: password }, async () => {
      throw new Error(`connect failed for ${password}`);
    }),
    (error) => {
      assert.equal(error.message, "Could not reach qBittorrent.");
      assert.equal(error.message.includes(password), false);
      return true;
    },
  );
  await assert.rejects(
    () => testQbit({ qbitUrl: "http://127.0.0.1:8080", qbitUser: "gaplist", qbitPassword: password }, async () => ({
      ok: true,
      text: async () => `Fails. ${password}`,
      headers: { getSetCookie: () => [`SID=${password}`] },
    })),
    (error) => {
      assert.equal(error.message, "qBittorrent rejected the login.");
      assert.equal(error.message.includes(password), false);
      return true;
    },
  );
  assert.throws(() => normalizeQbitUrl(`http://gaplist:${password}@127.0.0.1:8080`), (error) => {
    assert.match(error.message, /own fields/);
    assert.equal(error.message.includes(password), false);
    return true;
  });
  assert.equal(normalizeQbitUrl("http://127.0.0.1:8080/qbittorrent/"), "http://127.0.0.1:8080");
});

test("caesura folder and file names keep the edition, images, and nested audio", () => {
  const base = { media: "CD", remasterYear: 2020, remasterTitle: "" };
  assert.equal(caesuraFolder({ name: "Only Twenty Four", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, base), "Sample Artist - Only Twenty Four [2020] [CD FLAC]");
  assert.equal(caesuraFolder({ name: "Other Pressing", musicInfo: { artists: [{ name: "Sample Artist" }] } }, { ...base, remasterYear: 2011, remasterTitle: "Remaster" }), "Sample Artist - Other Pressing (Remaster) [2011] [CD FLAC]");
  assert.equal(caesuraFolder({ name: "Duo", year: 2020, musicInfo: { artists: [{ name: "Alpha" }, { name: "Beta" }] } }, base), "Alpha & Beta - Duo [2020] [CD FLAC]");
  assert.equal(caesuraFolder({ name: "Many", year: 2020, musicInfo: { artists: [{ name: "A" }, { name: "B" }, { name: "C" }] } }, base), "Various Artists - Many [2020] [CD FLAC]");
  assert.equal(caesuraFolder({ name: "Live/Loud", year: 2020, musicInfo: { artists: [{ name: "AC/DC" }] } }, base), "AC-DC - Live-Loud [2020] [CD FLAC]");
  const paths = caesuraPaths({ name: "Nested", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, {
    ...base,
    fileList: "cover.jpg{{{10}}}|||notes.cue{{{10}}}|||folder.log{{{10}}}|||CD1/01 Title.flac{{{10}}}",
  });
  assert.deepEqual(paths.paths, [
    "Sample Artist - Nested [2020] [CD FLAC]/cover.jpg",
    "Sample Artist - Nested [2020] [CD FLAC]/CD1/01 Title.flac",
  ]);
  assert.equal(paths.longest, "Sample Artist - Nested [2020] [CD FLAC]/CD1/01 Title.flac");
});

test("suspect text and unusual rates are warnings, and a clean rate still has a 16-bit target", () => {
  for (const flag of presence.flags) {
    const torrent = flac(1, flag.where === "description" ? { description: flag.text } : {});
    const source = {
      id: 1,
      name: "Flagged",
      year: 2020,
      musicInfo: { artists: [{ name: "Sample Artist" }] },
      wikiBody: flag.where === "wiki" ? flag.text : "",
      comments: flag.where === "comments" ? [{ body: flag.text }] : [],
    };
    const decision = assessTranscode(source, torrent, [torrent]);
    assert.equal(decision.show, true, flag.text);
    assert.match(decision.suspect.join(" "), new RegExp(flag.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  const unusual = assessTranscode(
    { id: 2, name: "Odd", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
    flac(2, { description: "24-bit 32 kHz transfer" }),
    [flac(2, { description: "24-bit 32 kHz transfer" })],
  );
  assert.equal(unusual.show, true);
  assert.match(unusual.suspect.join(" "), /Unusual sample rate: 32 kHz/);
  assert.equal(unusual.sampleRate.targetKhz, null);

  const web = flac(3, { media: "WEB", description: "24-bit 44.1 kHz from Qobuz." });
  const qobuz = assessTranscode({ id: 3, name: "Store", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, web, [web]);
  assert.match(qobuz.suspect.join(" "), /Qobuz is a WEB store known for upsampling/);
  assert.match(qobuz.suspect.join(" "), /Qobuz/);
  const cd = flac(4, { media: "CD", description: "24-bit 44.1 kHz from Qobuz." });
  const cdDecision = assessTranscode({ id: 4, name: "Disc", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, cd, [cd]);
  assert.equal(cdDecision.suspect.length, 0);
  assert.equal(cdDecision.sampleRate.targetKhz, 44.1);

  const tidal = flac(5, { media: "WEB", description: "24/44.1 from the word tidal alone, plus TIDAL." });
  const tidalDecision = assessTranscode({ id: 5, name: "Tide", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, tidal, [tidal]);
  assert.match(tidalDecision.suspect.join(" "), /TIDAL is a WEB store/);
  const link = flac(6, { media: "WEB", description: "24/44.1 https://tidal.com/album/1" });
  const linkDecision = assessTranscode({ id: 6, name: "Link", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, link, [link]);
  assert.match(linkDecision.suspect.join(" "), /TIDAL is a WEB store/);
  const hd = flac(7, { media: "WEB", description: "24/44.1 bought at HDTracks." });
  const hdDecision = assessTranscode({ id: 7, name: "HD", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, hd, [hd]);
  assert.match(hdDecision.suspect.join(" "), /HDTracks is a WEB store/);
  const lower = flac(9, { media: "WEB", description: "24/44.1 from tidal" });
  const lowerDecision = assessTranscode({ id: 9, name: "Lower", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } }, lower, [lower]);
  assert.equal(lowerDecision.suspect.some((note) => /WEB store/.test(note)), false);

  const high = assessTranscode(
    { id: 8, name: "High", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
    flac(8, { description: "176.4 kHz" }),
    [flac(8, { description: "176.4 kHz" })],
  );
  assert.equal(high.sampleRate.targetKhz, 44.1);
  assert.equal(high.suspect.length, 0);
});

function hooks(client, extra = {}) {
  return {
    clients: { redacted: client },
    generatedContent: async () => ({ matched: false }),
    lookupOfficialSixteenBit: async () => [],
    ...extra,
  };
}

class RedactedFixture {
  constructor(groups) {
    this.groups = groups;
    this.calls = [];
  }

  async request(params) {
    this.calls.push({ ...params });
    if (params.action === "index") return { id: 7 };
    if (params.action === "user_torrents") return {
      seeding: Object.values(this.groups).map((entry) => ({
        groupId: entry.group.id,
        torrentId: entry.torrents[0].id,
        format: "FLAC",
        encoding: "24bit Lossless",
      })),
    };
    if (params.action === "comments") return { comments: this.groups[String(params.id)]?.comments || [] };
    if (params.action === "requests") return { results: [] };
    return this.groups[String(params.id)];
  }
}

async function clearData() {
  resetTranscodeState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
}

async function filesNamed(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) names.push(...await filesNamed(full));
    else names.push(entry.name);
  }
  return names;
}

describe("transcode file presence", { concurrency: false }, () => {
  test("a seeding search labels each qBittorrent state and reads a missing hash from torrent bytes", async () => {
    await clearData();
    const originalFetch = global.fetch;
    let fetched = false;
    global.fetch = () => {
      fetched = true;
      throw new Error("network");
    };
    try {
      const groups = {};
      for (const state of presence.states) {
        const id = state.torrentId;
        groups[id] = {
          group: { id, name: `State ${id}`, year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
          torrents: [flac(id, { infoHash: state.infoHash, description: "96 kHz" })],
        };
      }
      groups[606] = {
        group: { id: 606, name: "From Bytes", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [flac(606, { description: "96 kHz", infoHash: "" })],
      };
      const client = new RedactedFixture(groups);
      const torrents = new Map(presence.states.filter((state) => state.state).map((state) => [state.infoHash, state]));
      torrents.set(byteHash, { progress: 1, state: "stalledUP" });
      const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 10 }, hooks(client, {
        qbitTorrents: async () => torrents,
        readTorrent: async () => torrentBytes,
      }));
      const done = await waitForTranscodeScan(started.id);
      assert.equal(done.status, "done");
      assert.equal(done.filesByHash, undefined);
      const byId = Object.fromEntries(done.opportunities.map((item) => [item.torrentId, item]));
      for (const state of presence.states) {
        assert.equal(byId[state.torrentId].filesLabel, state.label);
        assert.equal(byId[state.torrentId].zeroDownload, state.zeroDownload);
      }
      assert.equal(byId[606].filesLabel, "Seeding, files present");
      assert.equal(byId[606].zeroDownload, true);
      assert.equal(byId[606].folder, "Sample Artist - From Bytes [2020] [CD FLAC]");
      assert.equal(fetched, false);
      assert.equal((await filesNamed(process.env.GAPLIST_DATA)).some((name) => name.endsWith(".torrent")), false);
      assert.equal(client.calls.some((call) => call.action === "download"), false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test("a comment fetched for the group is shown, and a qBittorrent failure does not include its message", async () => {
    await clearData();
    const groups = {
      701: {
        group: { id: 701, name: "Commented", year: 2020, musicInfo: { artists: [{ name: "Sample Artist" }] } },
        torrents: [flac(701)],
        comments: [{ body: "Someone upsampled the quiet ending." }],
      },
    };
    const client = new RedactedFixture(groups);
    const started = await startTranscodeScan({ sources: ["seeding"], maxGroups: 5 }, hooks(client, {
      qbitTorrents: async () => {
        throw new Error("login failed for s3cret-qbit-password");
      },
    }));
    const done = await waitForTranscodeScan(started.id);
    assert.equal(done.status, "done");
    assert.match(done.opportunities[0].warnings.join(" "), /Comments mentions “Someone upsampled the quiet ending\.”/);
    assert.match(done.notes.join(" "), /qBittorrent could not be checked/);
    assert.equal(JSON.stringify(done).includes("s3cret-qbit-password"), false);
    assert.equal(done.opportunities[0].filesLabel, "");
    assert.equal(done.opportunities[0].zeroDownload, false);
  });
});
