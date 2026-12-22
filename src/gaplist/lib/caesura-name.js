import { parseTorrentFileList } from "./torrent-download.js";

const DIVIDERS = new Set(["/", "\\", "|", "–", "—"]);
const DROPPED = new Set([":", "<", ">", "\"", "?", "*", "\u00a0", "\u200b", "\ufeff"]);

function sanitizeName(value) {
  let output = "";
  for (const char of String(value || "").normalize("NFC")) {
    const code = char.codePointAt(0);
    if (DIVIDERS.has(char)) output += "-";
    else if (DROPPED.has(char) || code < 32 || code === 127) continue;
    else output += char;
  }
  return output.replace(/\s+/g, " ").trim();
}

function names(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => String(entry?.name || entry || "").trim())
    .filter(Boolean);
}

function joinArtists(list) {
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} & ${list[1]}`;
  return `${list.slice(0, -1).join(", ")} & ${list.at(-1)}`;
}

export function caesuraArtist(group) {
  const info = group?.musicInfo || {};
  const artists = names(info.artists);
  if (artists.length === 1 || artists.length === 2) return sanitizeName(joinArtists(artists));
  const dj = names(info.dj);
  if (dj.length === 1) return sanitizeName(dj[0]);
  const composers = names(info.composers);
  if (composers.length === 1) return sanitizeName(composers[0]);
  if (!artists.length) {
    const guests = names(info.with);
    if (guests.length === 1 || guests.length === 2) return sanitizeName(joinArtists(guests));
    if (guests.length > 2) return "Various Artists";
    return "Unknown Artist";
  }
  return "Various Artists";
}

function editionYear(group, torrent) {
  const remaster = Number(torrent?.remasterYear);
  if (Number.isFinite(remaster) && remaster > 0) return remaster;
  const year = Number(group?.year || group?.groupYear || 0);
  return Number.isFinite(year) && year > 0 ? year : 0;
}

export function caesuraFolder(group, torrent) {
  const artist = caesuraArtist(group);
  const album = sanitizeName(group?.name || group?.title || "Album");
  const remaster = sanitizeName(torrent?.remasterTitle || "");
  const year = editionYear(group, torrent);
  const media = sanitizeName(torrent?.media || "WEB") || "WEB";
  const title = remaster ? `${artist} - ${album} (${remaster})` : `${artist} - ${album}`;
  const dated = year ? `${title} [${year}]` : title;
  return sanitizeName(`${dated} [${media} FLAC]`);
}

function convertedRelative(file) {
  const relative = String(file || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!relative || !/\.(?:flac|jpe?g|png|gif)$/i.test(relative)) return "";
  const parts = relative.split("/");
  const base = parts.pop();
  const extension = (base.match(/\.([^.]+)$/) || [, "flac"])[1].toLowerCase();
  const stem = base.replace(/\.[^.]+$/, "") || base;
  const output = /\.flac$/i.test(base) ? `${stem}.flac` : `${stem}.${extension}`;
  return [...parts, output].filter(Boolean).join("/");
}

export function caesuraPaths(group, torrent) {
  const folder = caesuraFolder(group, torrent);
  const paths = [];
  let longest = folder;
  for (const file of parseTorrentFileList(torrent?.fileList)) {
    const relative = convertedRelative(file);
    if (!relative) continue;
    const full = `${folder}/${relative}`;
    paths.push(full);
    if ([...full].length > [...longest].length) longest = full;
  }
  return { folder, paths, longest, longestLength: [...longest].length };
}
