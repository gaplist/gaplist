import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./paths.js";
import { markKey, readMarks, setAlbumMark } from "./marks.js";
const LISTS_FILE = path.join(DATA_DIR, "lists.json");
export const LIST_STATUSES = ["planned", "uploaded", "skipped"];
const DEFAULT_LIST_NAME = "Upload list";
const MAX_NOTE = 100;

let state = null;
let writeQueue = Promise.resolve();

const ALBUM_FIELDS = [
  "id", "key", "title", "artist", "artistId", "recordType", "releaseType", "releaseDate", "year",
  "cover", "link", "tracks", "explicit", "streamingSource", "tidalUrl", "tidalQuality", "discogsUrl",
  "links", "directLinks", "directLinksVersion", "partialLinks", "partialLinksVersion", "checks", "contributors", "upc",
  "sourceTrackers", "label", "labels", "edition", "generatedContent",
  "store", "discography", "contributors", "catalogueNumber", "reported", "trumpable", "transcodeWarning",
  "creditWarnings", "traitWarnings", "blocklist", "hidden", "hiddenReasons", "riskSummary", "vinylNote", "sourceFlagWarnings",
  "catalogue", "catalogueWarning", "artistHistory", "artistHistoryNote", "sourceAgeNote", "openRequests", "trustSignals",
  "storeLinks", "snatches", "labels", "remasterRecordLabel", "dupeUncertain", "targetTitle", "editionYear",
  "origin", "comparisonId", "compareSource", "compareTarget", "sourceName", "targetName",
  "sourceUrl", "destination", "targetUrl", "targetFormats", "targetGroupId", "targetEditions", "media", "encoding", "uploadedAt",
  "groupId", "torrentId", "sourceLabel", "targetLabel",
];

function copyAlbum(album) {
  const copy = {};
  for (const field of ALBUM_FIELDS) {
    if (album[field] !== undefined) copy[field] = album[field];
  }
  copy.key = markKey(album);
  return copy;
}

export function isCompareItem(item) {
  return item?.origin === "compare";
}

const COMPARE_CHECK_FIELDS = [
  "store", "discography", "contributors", "catalogueNumber", "upc", "reported", "trumpable", "transcodeWarning",
  "creditWarnings", "traitWarnings", "blocklist", "hidden", "hiddenReasons", "riskSummary", "vinylNote", "sourceFlagWarnings",
  "catalogue", "catalogueWarning", "artistHistory", "artistHistoryNote", "sourceAgeNote", "openRequests", "trustSignals",
  "storeLinks", "snatches", "labels", "remasterRecordLabel", "dupeUncertain", "targetTitle", "editionYear",
];

export function compareListItem(item, comparison) {
  const checks = {};
  for (const field of COMPARE_CHECK_FIELDS) {
    if (item[field] !== undefined) checks[field] = item[field];
  }
  return {
    ...checks,
    origin: "compare",
    comparisonId: comparison.id,
    title: item.title,
    artist: item.artist,
    year: item.year ?? null,
    releaseType: item.releaseType ?? null,
    groupId: item.groupId ?? null,
    torrentId: item.torrentId ?? null,
    media: item.media || "",
    encoding: item.encoding || "",
    edition: item.edition || "",
    label: item.label || "",
    ...(item.generatedContent ? { generatedContent: item.generatedContent } : {}),
    uploadedAt: item.uploadedAt ?? null,
    sourceUrl: item.sourceUrl || "",
    destination: item.destination || "missing",
    targetUrl: item.targetUrl || null,
    targetFormats: Array.isArray(item.targetFormats) ? item.targetFormats : [],
    ...(item.targetGroupId !== undefined && item.targetGroupId !== null ? { targetGroupId: item.targetGroupId } : {}),
    ...(Array.isArray(item.targetEditions) ? { targetEditions: item.targetEditions } : {}),
    compareSource: comparison.source || comparison.options?.source,
    compareTarget: comparison.target || comparison.options?.target,
    sourceName: comparison.sourceName || "",
    targetName: comparison.targetName || "",
    sourceLabel: comparison.sourceLabel || comparison.options?.sourceLabel || "",
    targetLabel: comparison.targetLabel || comparison.options?.targetLabel || "",
  };
}

export function updateCompareListRecheck(id, entryId, recheck) {
  return change(() => {
    const list = state.lists.find((item) => item.id === id);
    for (const item of list?.items || []) {
      if (item.origin === "compare" && item.entryId === entryId) item.compareRecheck = recheck;
    }
  });
}

async function load() {
  if (state) return state;
  try {
    const parsed = JSON.parse(await fs.readFile(LISTS_FILE, "utf8"));
    state = {
      lists: Array.isArray(parsed?.lists) ? parsed.lists : [],
      notes: parsed?.notes && typeof parsed.notes === "object" && !Array.isArray(parsed.notes)
        ? Object.assign(Object.create(null), parsed.notes)
        : Object.create(null),
    };
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Error("lists.json could not be read. Fix or move that file in the data folder before changing lists or notes.");
    }
    state = { lists: [], notes: Object.create(null) };
  }
  if (!state.lists.length) {
    state.lists.push({ id: randomUUID(), name: DEFAULT_LIST_NAME, createdAt: Date.now(), items: [] });
  }
  for (const list of state.lists) {
    for (const item of list.items || []) {
      if (!item.entryId) item.entryId = randomUUID();
    }
  }
  return state;
}

async function write() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temporary = `${LISTS_FILE}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state, null, 2) + "\n");
  await fs.rename(temporary, LISTS_FILE);
}

function change(action) {
  const result = writeQueue.then(async () => {
    await load();
    const value = await action(state);
    await write();
    return value;
  });
  writeQueue = result.catch(() => undefined);
  return result;
}

function findList(id) {
  const list = state.lists.find((item) => item.id === id);
  if (!list) throw new Error("That list was not found.");
  return list;
}

function cleanName(name) {
  const value = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!value) throw new Error("Enter a name for the list.");
  if (value.length > 80) throw new Error("List names can be up to 80 characters.");
  return value;
}

export async function readLists() {
  await writeQueue;
  await load();
  const marks = await readMarks();
  return {
    lists: state.lists.map((list) => ({
      id: list.id,
      name: list.name,
      createdAt: list.createdAt,
      items: list.items.map((item) => ({
        ...item,
        mark: marks[item.key] || null,
        status: marks[item.key] === "uploaded" || marks[item.key] === "skipped" ? marks[item.key] : "planned",
        note: state.notes[item.key] || "",
      })),
    })),
  };
}

export async function readNotes() {
  await writeQueue;
  await load();
  return { ...state.notes };
}

function ensureUniqueName(current, name, exceptId = "") {
  const taken = current.lists.some((list) => list.id !== exceptId && list.name.toLowerCase() === name.toLowerCase());
  if (taken) throw new Error(`A list named “${name}” already exists. Choose a different name.`);
}

export function createList(name) {
  return change((current) => {
    const clean = cleanName(name);
    ensureUniqueName(current, clean);
    const list = { id: randomUUID(), name: clean, createdAt: Date.now(), items: [] };
    current.lists.push(list);
    return { id: list.id, name: list.name };
  });
}

export function renameList(id, name) {
  return change((current) => {
    const list = findList(id);
    const clean = cleanName(name);
    ensureUniqueName(current, clean, id);
    list.name = clean;
    return { id: list.id, name: list.name };
  });
}

export function deleteList(id) {
  return change((current) => {
    findList(id);
    if (current.lists.length === 1) throw new Error("Keep at least one list. You can rename it or remove its releases.");
    current.lists = current.lists.filter((list) => list.id !== id);
    return { deleted: true };
  });
}

export function addToList(id, albums, sourceTrackers = [], allowDuplicates = false, ignoreHiddenCompare = false) {
  return change(() => {
    const list = findList(id);
    let added = 0;
    let existing = 0;
    const duplicates = [];
    const seen = new Set(list.items
      .filter((item) => !(ignoreHiddenCompare && item.origin === "compare"))
      .map((item) => item.key));
    for (const album of Array.isArray(albums) ? albums : []) {
      if (!album || !album.title || !album.artist) continue;
      const copy = copyAlbum(album);
      if (sourceTrackers.length) copy.sourceTrackers = [...sourceTrackers];
      if (!allowDuplicates && seen.has(copy.key)) {
        existing += 1;
        duplicates.push(album);
        continue;
      }
      seen.add(copy.key);
      list.items.push({ ...copy, entryId: randomUUID(), status: "planned", addedAt: Date.now() });
      added += 1;
    }
    return { added, existing, duplicates, name: list.name };
  });
}

function matchesListEntry(item, selected) {
  return selected.has(item.entryId) || (!item.entryId && selected.has(item.key));
}

export function removeFromList(id, keys) {
  return change(() => {
    const list = findList(id);
    const remove = new Set(Array.isArray(keys) ? keys.map(String) : []);
    const before = list.items.length;
    list.items = list.items.filter((item) => !matchesListEntry(item, remove));
    return { removed: before - list.items.length };
  });
}

export async function setListItemStatus(id, keys, status) {
  if (!LIST_STATUSES.includes(status)) throw new Error("Choose planned, uploaded, or skipped.");
  const albums = [];
  await change(() => {
    const list = findList(id);
    const selected = new Set(Array.isArray(keys) ? keys.map(String) : []);
    for (const item of list.items) {
      if (!matchesListEntry(item, selected)) continue;
      item.status = status;
      albums.push(item);
    }
  });
  for (const album of albums) {
    await setAlbumMark(album, status === "planned" ? null : status);
  }
  return { updated: albums.length, status };
}

export function saveNote(album, note) {
  const key = markKey(album || {});
  if (!key) return Promise.reject(new Error("This release cannot have a note."));
  const text = String(note ?? "").trim();
  return change((current) => {
    // Notes saved before the 100-character limit stay as they are until they are edited.
    const unchanged = text === current.notes[key];
    if (text.length > MAX_NOTE && !unchanged) {
      throw new Error(`Notes can be up to ${MAX_NOTE} characters.`);
    }
    if (text) current.notes[key] = text;
    else delete current.notes[key];
    return { note: text };
  });
}

export async function setMarksForAlbums(albums, mark) {
  let updated = 0;
  for (const album of albums) {
    await setAlbumMark(album, mark);
    updated += 1;
  }
  return updated;
}

export function updateListRecheck(id, key, recheck) {
  return change(() => {
    const list = state.lists.find((item) => item.id === id);
    for (const item of list?.items || []) {
      if (item.key === key && item.origin !== "compare") item.recheck = recheck;
    }
  });
}

export async function getListItems(id) {
  await writeQueue;
  await load();
  return findList(id).items.map((item) => ({ ...item }));
}
