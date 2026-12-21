import fs from "node:fs/promises";
import path from "node:path";
import { albumKey } from "./match.js";
import { DATA_DIR } from "./paths.js";
import { resultViews } from "./results.js";

const MARKS_FILE = path.join(DATA_DIR, "album-marks.json");
export const MARK_VALUES = ["uploaded", "skipped"];

let marks = null;
let writeQueue = Promise.resolve();

export function markKey(album) {
  if (album.key) return String(album.key);
  return albumKey(album.artist || "", album.title || "");
}

async function loadMarks() {
  if (marks) return marks;
  try {
    const parsed = JSON.parse(await fs.readFile(MARKS_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid marks file.");
    marks = parsed;
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Error("album-marks.json could not be read. Fix or move that file in the data folder before changing marks.");
    }
    marks = {};
  }
  return marks;
}

async function writeMarks() {
  await fs.mkdir(path.dirname(MARKS_FILE), { recursive: true });
  const temporary = `${MARKS_FILE}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(marks, null, 2) + "\n");
  await fs.rename(temporary, MARKS_FILE);
}

export async function readMarks() {
  const stored = await loadMarks();
  return { ...stored };
}

export function setAlbumMark(album, mark) {
  const key = markKey(album);
  if (!key) return Promise.reject(new Error("This release cannot be marked."));
  const write = writeQueue.then(async () => {
    const stored = await loadMarks();
    if (MARK_VALUES.includes(mark)) stored[key] = mark;
    else delete stored[key];
    await writeMarks();
    return stored[key] || null;
  });
  writeQueue = write.catch(() => undefined);
  return write;
}

export async function applyMarks(job) {
  if (!job) return job;
  const stored = await loadMarks();
  const { readNotes } = await import("./lists.js");
  const notes = await readNotes();
  const copy = { ...job };
  const views = resultViews(job);
  for (const list of ["results", "differences", "excluded", "unverified", "missingFlac", "possibleDuplicates"]) {
    copy[list] = views[list];
  }
  copy.counts = {
    ...(job.counts || {}),
    new: views.results.length,
    differences: views.differences.length,
    excluded: views.excluded.length,
    missingFlac: views.missingFlac.length,
    unverified: views.unverified.length,
    possibleDuplicates: views.possibleDuplicates.length,
  };
  for (const list of ["results", "differences", "excluded", "unverified", "missingFlac", "possibleDuplicates"]) {
    if (!Array.isArray(copy[list])) continue;
    copy[list] = copy[list].map((album) => {
      const key = markKey(album);
      const mark = stored[key] || null;
      return { ...album, mark, note: notes[key] || "" };
    });
  }
  return copy;
}
