import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { createZip, distinctiveTrackNames, parseTorrentFileList, safeFileName } from "../src/gaplist/lib/torrent-download.js";

test("torrent file lists yield long track names and skip cover, log, and cue files", () => {
  const fileList = "01.flac{{{100}}}|||cover.jpg{{{20}}}|||rip.log{{{10}}}|||album.cue{{{10}}}|||03 - A-Trak - Piss Test (feat Juicy J & a very long credit that the tracker truncated...).flac{{{40}}}|||02 - Danny Brown - Molly Ringwald.flac{{{25}}}|||04 - Freeway - Dedicated.flac{{{22}}}";
  assert.deepEqual(parseTorrentFileList(fileList), [
    "01.flac",
    "cover.jpg",
    "rip.log",
    "album.cue",
    "03 - A-Trak - Piss Test (feat Juicy J & a very long credit that the tracker truncated...).flac",
    "02 - Danny Brown - Molly Ringwald.flac",
    "04 - Freeway - Dedicated.flac",
  ]);
  assert.deepEqual(distinctiveTrackNames(fileList), [
    "02 - Danny Brown - Molly Ringwald.flac",
    "04 - Freeway - Dedicated.flac",
  ]);
});

test("ZIP files keep each torrent and its contents", () => {
  const files = [
    { name: "Artist - Release.torrent", data: Buffer.from("d4:infod4:name5:firstee") },
    { name: "Café.torrent", data: Buffer.from("d4:infod4:name6:secondee") },
  ];
  const zip = createZip(files);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), 2);

  let offset = 0;
  for (const file of files) {
    assert.equal(zip.readUInt32LE(offset), 0x04034b50);
    const nameLength = zip.readUInt16LE(offset + 26);
    const size = zip.readUInt32LE(offset + 18);
    const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const data = zip.subarray(offset + 30 + nameLength, offset + 30 + nameLength + size);
    assert.equal(name, file.name);
    assert.deepEqual(data, file.data);
    assert.equal(zip.readUInt32LE(offset + 14), crc32(file.data));
    offset += 30 + nameLength + size;
  }
  assert.equal(zip.readUInt32LE(offset), 0x02014b50);
});

test("torrent file names drop characters that cannot be saved", () => {
  assert.equal(safeFileName('Artist: Album / Live?'), "Artist Album Live");
  assert.equal(safeFileName("...", "fallback"), "fallback");
});
