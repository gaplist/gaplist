import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { createZip, safeFileName } from "../src/gaplist/lib/torrent-download.js";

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
