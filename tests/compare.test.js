import test from "node:test";
import assert from "node:assert/strict";
import { chooseFlacTorrent, redcurryCommand, parseUploadTime } from "../src/gaplist/lib/compare.js";

const day = 24 * 60 * 60 * 1000;
const now = Date.now();
const stamp = (time) => new Date(time).toISOString().slice(0, 19).replace("T", " ");

test("recent FLAC uploads are left out when an older FLAC copy is unavailable", () => {
  const item = {
    torrents: [
      { torrentId: 1, format: "FLAC", media: "CD", time: stamp(now - 2 * day) },
      { torrentId: 2, format: "MP3", media: "WEB", time: stamp(now - 90 * day) },
    ],
  };
  const choice = chooseFlacTorrent(item, { cutoff: now - 7 * day });
  assert.equal(choice.torrent, null);
  assert.equal(choice.recent, true);
});

test("an older FLAC copy is used when another FLAC copy is recent", () => {
  const item = {
    torrents: [
      { torrentId: 1, format: "FLAC", media: "WEB", time: stamp(now - 2 * day) },
      { torrentId: 2, format: "FLAC", media: "CD", time: stamp(now - 40 * day) },
    ],
  };
  assert.equal(chooseFlacTorrent(item, { cutoff: now - 7 * day }).torrent.torrentId, 2);
  assert.equal(chooseFlacTorrent(item, { media: "WEB", cutoff: now - 7 * day }).recent, true);
});

test("FLAC torrents without an upload date are left out while recent uploads are excluded", () => {
  const choice = chooseFlacTorrent({ torrents: [{ torrentId: 4, format: "FLAC", media: "WEB" }] }, { cutoff: now - 7 * day });
  assert.equal(choice.torrent, null);
  assert.equal(choice.unknownTime, true);
});

test("16-bit and 24-bit FLAC torrents both count as FLAC", () => {
  for (const encoding of ["Lossless", "24bit Lossless"]) {
    const choice = chooseFlacTorrent({ torrents: [{ torrentId: 8, format: "FLAC", media: "WEB", encoding }] });
    assert.equal(choice.torrent.torrentId, 8);
  }
  const lossy = chooseFlacTorrent({ torrents: [{ torrentId: 9, format: "MP3", media: "WEB", encoding: "320" }] });
  assert.equal(lossy.torrent, null);
});

test("RedCurry commands use the source torrent permalink and tracker names", () => {
  assert.equal(
    redcurryCommand("https://orpheus.network/torrents.php?torrentid=959473", "OPS", "RED"),
    './redcurry.rb "https://orpheus.network/torrents.php?torrentid=959473" OPS RED',
  );
  assert.equal(parseUploadTime("2009-06-06 19:04:22"), Date.parse("2009-06-06T19:04:22Z"));
});
