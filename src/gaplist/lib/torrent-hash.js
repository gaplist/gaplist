import { createHash } from "node:crypto";

function decodeString(buffer, offset) {
  const colon = buffer.indexOf(0x3a, offset);
  if (colon < 0) throw new Error("The torrent file could not be read.");
  const length = Number(buffer.toString("ascii", offset, colon));
  if (!Number.isInteger(length) || length < 0) throw new Error("The torrent file could not be read.");
  const start = colon + 1;
  return { end: start + length, value: buffer.subarray(start, start + length) };
}

function decode(buffer, offset) {
  const type = buffer[offset];
  if (type === 0x69) {
    const end = buffer.indexOf(0x65, offset);
    if (end < 0) throw new Error("The torrent file could not be read.");
    return { end: end + 1 };
  }
  if (type >= 0x30 && type <= 0x39) return decodeString(buffer, offset);
  if (type === 0x6c || type === 0x64) {
    let cursor = offset + 1;
    let info = null;
    while (buffer[cursor] !== 0x65) {
      if (cursor >= buffer.length) throw new Error("The torrent file could not be read.");
      if (type === 0x64) {
        const key = decodeString(buffer, cursor);
        cursor = key.end;
        const valueStart = cursor;
        const value = decode(buffer, cursor);
        if (offset === 0 && key.value.toString("utf8") === "info") info = buffer.subarray(valueStart, value.end);
        cursor = value.end;
      } else {
        cursor = decode(buffer, cursor).end;
      }
    }
    return { end: cursor + 1, info };
  }
  throw new Error("The torrent file could not be read.");
}

export function infoHashFromTorrent(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length || buffer[0] !== 0x64) return "";
  const parsed = decode(buffer, 0);
  if (!parsed.info?.length) return "";
  return createHash("sha1").update(parsed.info).digest("hex");
}
