import { discoveryRestriction, ruleTrackers } from "./upload-rules.js";
import { annotateUploadChecks } from "./upload-checks.js";

export function isTrackerDifference(album) {
  const checks = album.checks || [];
  if (checks.length < 2) return false;
  if (checks.some((check) => check.status === "error" || check.status === "skipped")) return false;
  return checks.some((check) => check.status === "found") && checks.some((check) => check.status === "missing");
}

export function missingFlacChecks(album, threshold = 88) {
  return (album.checks || []).filter((check) => {
    if (check.status !== "found" || !Array.isArray(check.match?.formats) || !check.match.formats.length) return false;
    if (isUncertainCheck(check, album, threshold)) return false;
    return !check.match.formats.some((format) => String(format).toUpperCase() === "FLAC");
  });
}

export function isMissingFlac(album, threshold = 88) {
  return missingFlacChecks(album, threshold).length > 0;
}

const REQUIRED_ARTIST = 82;

export function requiredTitleScore(album, threshold) {
  const title = String(album?.title || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return title.length > 0 && title.length <= 4 ? Math.max(threshold, 96) : threshold;
}

// A match is uncertain when its title score sits within a few points of the cutoff
// and the artist is similar enough to be the same release.
// The same title by a different artist is not uncertain.
export function isUncertainCheck(check, album, threshold = 88) {
  if (!check || (check.status !== "found" && check.status !== "missing")) return false;
  const titleScore = Number(check.titleScore);
  const artistScore = Number(check.artistScore);
  if (check.titleScore == null || check.artistScore == null) return false;
  if (!Number.isFinite(titleScore) || !Number.isFinite(artistScore) || artistScore < REQUIRED_ARTIST) return false;
  const cutoff = requiredTitleScore(album, Number(threshold) || 88);
  if (check.status === "found") return titleScore >= cutoff && titleScore <= cutoff + 2;
  return titleScore >= cutoff - 4 && titleScore < cutoff;
}

function hasConfidentMatch(album, threshold = 88) {
  return (album.checks || []).some((check) => check.status === "found" && !isUncertainCheck(check, album, threshold));
}

function confidentMatch(checks, album, threshold) {
  return hasConfidentMatch({ ...album, checks }, threshold);
}

export function openReview(check) {
  return check?.status === "review" && !check.notDuplicate;
}

export function classifyChecks(checks, album = {}, threshold = 88) {
  if (confidentMatch(checks, album, threshold)) {
    if ((checks || []).some((check) => check.status === "missing" && isUncertainCheck(check, album, threshold))) return "unverified";
    return "excluded";
  }
  if (checks.some((check) => check.status === "error")) return "unverified";
  if ((checks || []).some((check) => isUncertainCheck(check, album, threshold))) return "unverified";
  if (checks.some((check) => check.status === "found")) return "unverified";
  if ((checks || []).some(openReview)) return "possibleDuplicate";
  return "new";
}

function allAlbums(run) {
  const seen = new Set();
  const albums = [];
  for (const list of ["results", "differences", "excluded", "unverified", "missingFlac", "possibleDuplicates"]) {
    for (const album of run[list] || []) {
      const key = album.key || (album.id != null ? `${album.streamingSource || ""}:${album.id}` : `${album.artist || ""}\u0000${album.title || ""}`);
      if (seen.has(album) || seen.has(key)) continue;
      seen.add(album);
      seen.add(key);
      albums.push(album);
    }
  }
  return albums;
}

export function resultViews(run) {
  const albums = allAlbums(run);
  const results = [];
  const differences = [];
  const excluded = [];
  const missingFlac = [];
  const unverified = [];
  const possibleDuplicates = [];

  const threshold = Number(run.threshold ?? run.options?.threshold) || 88;
  const trackers = run.options?.trackers || run.trackers || [];
  for (const album of albums) {
    const checks = album.checks || [];
    const category = checks.length ? classifyChecks(checks, album, threshold) : album.category || null;
    const storedIn = (name) => (run[name] || []).includes(album);
    const bucket = category || (storedIn("possibleDuplicates") ? "possibleDuplicate" : storedIn("unverified") ? "unverified" : storedIn("excluded") ? "excluded" : "new");

    const restriction = discoveryRestriction(album, trackers);
    const checked = annotateUploadChecks(album);
    for (const field of ["creditWarnings", "traitWarnings", "blocklist", "hidden", "hiddenReasons", "riskSummary"]) {
      if (checked[field] !== undefined) album[field] = checked[field];
    }
    delete album.uploadRestriction;
    delete album.uploadWarning;
    if (album.hidden && ruleTrackers(trackers).length) {
      album.uploadRestriction = album.hiddenReasons;
      if (restriction?.warnings?.length) album.uploadWarning = restriction.warnings;
      excluded.push(album);
      continue;
    }
    if (restriction?.warnings?.length) album.uploadWarning = restriction.warnings;
    if (restriction?.excluded) {
      album.uploadRestriction = restriction.reasons;
      excluded.push(album);
      continue;
    }

    if (bucket === "possibleDuplicate") {
      possibleDuplicates.push(album);
      continue;
    }
    if (bucket === "unverified") {
      unverified.push(album);
      continue;
    }
    if (bucket === "new") {
      results.push(album);
      continue;
    }
    if (isTrackerDifference(album)) {
      differences.push(album);
    } else {
      excluded.push(album);
    }
    if (isMissingFlac(album, threshold)) missingFlac.push(album);
  }

  return { results, differences, excluded, missingFlac, unverified, possibleDuplicates };
}

export function applyResultViews(run) {
  const views = resultViews(run);
  run.results = views.results;
  run.differences = views.differences;
  run.excluded = views.excluded;
  run.missingFlac = views.missingFlac;
  run.unverified = views.unverified;
  run.possibleDuplicates = views.possibleDuplicates;
  run.counts = {
    ...(run.counts || {}),
    new: views.results.length,
    differences: views.differences.length,
    excluded: views.excluded.length,
    missingFlac: views.missingFlac.length,
    unverified: views.unverified.length,
    possibleDuplicates: views.possibleDuplicates.length,
  };
  return run;
}

export function rowsForList(run, listName) {
  const views = resultViews(run);
  if (listName === "differences") return views.differences;
  if (listName === "missing-flac") return views.missingFlac;
  if (listName === "excluded") return views.excluded;
  if (listName === "unverified") return views.unverified;
  if (listName === "possible-duplicates") return views.possibleDuplicates;
  if (listName === "all") return allAlbums(run);
  return views.results;
}
