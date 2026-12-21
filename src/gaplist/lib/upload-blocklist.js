import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE } from "./paths.js";

export const BLOCKLIST_FILE = path.join(path.dirname(CONFIG_FILE), "upload-blocklist.json");

export const DEFAULT_BLOCKLIST = {
  artists: ["Green Sun Piano", "Imaginerial Arts", "Magical Holiday Orchestra"],
  labels: ["Milieu Music", "Imaginerial Arts"],
  problematicLabels: [
    "101 Dance Hits",
    "Avocado Mango Soup",
    "Be Yourself Music",
    "Berry Parfait",
    "City of Sea Recordings",
    "Clepsydra",
    "Club Sessions",
    "ClubLyfe",
    "Complex Textures",
    "Compulsiva Records",
    "Deepmode Records",
    "EDM Records",
    "Energy 4 Fitness Digital",
    "Fashion Music",
    "Feel The Vibe",
    "Fiesta Records",
    "Futurefunk Recordings",
    "G&S House Music",
    "Giverny Music",
    "Good Vibes Only",
    "HITMIX Music",
    "IBIZA PARTY SQUAD",
    "JB Production CH",
    "Kontrgerilla",
    "Legacy Recordings",
    "LW Recordings",
    "MORE Music",
    "Newlife",
    "Nidra Music",
    "Nothing But",
    "Paradise City",
    "Pink Revolver",
    "Re:vibe Music",
    "REAL MAGIC",
    "Recovery House",
    "Recovery Tech",
    "RH2",
    "RNM Bundles",
    "Shona Records",
    "Sony Music Catalog (Web-compilations)",
    "Sounds and Frequencies Recordings",
    "Stereoheaven",
    "Treasure Records",
    "UME - Global Clearing House",
    "Unique House Records",
    "Unworthy",
    "Urban GorillazY",
    "Variety Music",
    "Vested Recordings",
    "Voltaire Music",
    "Weekend Warriors",
    "Weekend Warriors Day",
    "Weekend Warriors Night",
    "WOK Records",
    "X5 Music Group",
    "XTR records",
    "YHV Records",
  ],
};

function normalize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function names(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry || "").trim()).filter(Boolean);
}

let cached = null;
let cachedStamp = "";

export function ensureBlocklistFile() {
  try {
    if (fs.existsSync(BLOCKLIST_FILE)) return;
    fs.mkdirSync(path.dirname(BLOCKLIST_FILE), { recursive: true });
    fs.writeFileSync(BLOCKLIST_FILE, `${JSON.stringify(DEFAULT_BLOCKLIST, null, 2)}\n`, { flag: "wx" });
  } catch {
    // The built-in list is used when the file cannot be created.
  }
}

export function readBlocklist() {
  ensureBlocklistFile();
  let stamp = "missing";
  try {
    const stat = fs.statSync(BLOCKLIST_FILE);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
  }
  if (cached && cachedStamp === stamp) return cached;
  let list = DEFAULT_BLOCKLIST;
  try {
    const parsed = JSON.parse(fs.readFileSync(BLOCKLIST_FILE, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      list = {
        artists: Array.isArray(parsed.artists) ? names(parsed.artists) : DEFAULT_BLOCKLIST.artists,
        labels: Array.isArray(parsed.labels) ? names(parsed.labels) : DEFAULT_BLOCKLIST.labels,
        problematicLabels: Array.isArray(parsed.problematicLabels) ? names(parsed.problematicLabels) : DEFAULT_BLOCKLIST.problematicLabels,
      };
    }
  } catch {
  }
  cached = list;
  cachedStamp = stamp;
  return list;
}

function containsName(value, entry) {
  const text = ` ${normalize(value)} `;
  const wanted = normalize(entry);
  return Boolean(wanted) && text.includes(` ${wanted} `);
}

function albumArtists(album) {
  const values = [
    album.artist,
    ...(Array.isArray(album.contributors) ? album.contributors : []),
    album.store?.artist,
    album.store?.siteName,
  ];
  const artists = values.map((value) => String(value || "")).filter(Boolean);
  // A swapped source entry can put the artist name in the title.
  const title = String(album.title || "").trim();
  if (title) artists.push(title);
  return artists;
}

function albumLabels(album) {
  return [
    album.label,
    album.remasterRecordLabel,
    ...(Array.isArray(album.labels) ? album.labels : []),
    album.store?.label,
    ...(Array.isArray(album.store?.labels) ? album.store.labels : []),
  ].map((value) => String(value || "")).filter(Boolean);
}

export function blocklistMatches(album, list = readBlocklist()) {
  const matches = [];
  for (const entry of list.artists || []) {
    const title = normalize(album.title);
    const credited = albumArtists(album).filter((value) => value !== String(album.title || "").trim());
    if (credited.some((value) => containsName(value, entry)) || (title && title === normalize(entry))) {
      matches.push(`${entry} is on the upload blocklist.`);
    }
  }
  for (const entry of list.labels || []) {
    if (albumLabels(album).some((value) => containsName(value, entry))) {
      matches.push(`The label ${entry} is on the upload blocklist.`);
    }
  }
  return [...new Set(matches)];
}

export function problematicLabelMatches(album, list = readBlocklist()) {
  const labels = albumLabels(album).map(normalize);
  return (list.problematicLabels || []).filter((entry) => labels.includes(normalize(entry)));
}
