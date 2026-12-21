import { artistSimilarity, normalizeArtist, normalizeTitle } from "./match.js";
import { blocklistMatches } from "./upload-blocklist.js";
import { artistHistoryNote, catalogueWarning, sourceAgeNote, trustRisks, trustSignals } from "./trust-checks.js";

function plain(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const COMPANY = /\b(llc|l\.l\.c\.|inc|incorporated|entertainment group|media group|productions ltd)\b/i;
const GENERIC_PROJECT = /\b(orchestra|project|ensemble|collective|music group|sound studio)\b/i;
const SEASONAL = /\b(christmas|xmas|holiday|holidays|carols?|santa|halloween|valentine'?s|easter|thanksgiving)\b/i;
const MOTIVATIONAL = /\b(motivation|motivational|workout|fitness|focus|relax|relaxation|sleep|study|concentration|meditation|good vibes|feel good)\b/i;

export function userTranscodeWarning(description, encoding = "") {
  const text = String(description || "").replace(/<[^>]*>/g, " ");
  if (!text.trim()) return null;
  if (/24\s*-?\s*bit/i.test(String(encoding || ""))) return null;
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !/\b(?:not|never|no|without)\b[^.]{0,30}\b(?:transcod\w*|down(?:-|\s)?conver\w*)\b/i.test(sentence))
    .join("\n");
  const transcode = /\btranscod(?:e|ed|ing)\b[^\n]{0,80}\b(sox|ffmpeg|flac)\b/i.test(sentences)
    || /\b(sox|ffmpeg)\b[^\n]{0,120}\b(rate|resample|dither)\b/i.test(sentences)
    || /\bdown(?:-|\s)?conver(?:t|ted|sion)\b/i.test(sentences)
    || /\b(?:24\s*(?:bit)?\s*\/\s*96|24[- ]bit)\b[^\n]{0,80}\b(?:to|into|->|→)\b[^\n]{0,40}\b(?:16\s*(?:bit)?\s*\/\s*(?:44(?:\.1)?|48)|16[- ]bit)\b/i.test(sentences);
  if (!transcode) return null;
  return "16-bit made by the uploader from the 24-bit files. Check RED's rules, and prefer the store's 16-bit release if one exists.";
}

export function creditWarnings(item) {
  const warnings = [];
  const artist = String(item.artist || "").trim();
  const title = String(item.title || "").trim();
  if (artist && title && normalizeArtist(artist) === normalizeTitle(title)) {
    warnings.push(`Self-titled release: the artist and the title are both “${artist}”. Check the artist credit.`);
  }
  const store = item.store;
  const storeArtist = String(store?.artist || "").trim();
  const storeName = store?.source || "the store";
  if (storeArtist) {
    const sourceVarious = /^various(?: artists)?$/i.test(artist) || normalizeArtist(artist) === "va";
    const storeVarious = /^various(?: artists)?$/i.test(storeArtist);
    if (sourceVarious && !storeVarious) {
      warnings.push(`Source lists Various Artists, ${storeName} lists ${storeArtist}.`);
    } else if (artist && artistSimilarity(artist, storeArtist) < 82 && normalizeArtist(artist) !== normalizeArtist(storeArtist)) {
      const swapped = normalizeArtist(artist) === normalizeTitle(store?.title) && normalizeTitle(title) === normalizeArtist(storeArtist);
      if (!swapped) warnings.push(`Source lists ${artist}, ${storeName} lists ${storeArtist}.`);
      else warnings.push(`Source lists ${artist} as the artist and ${title} as the title, ${storeName} lists ${storeArtist} – ${store?.title}.`);
    }
  }
  const sourceYear = Number(item.year);
  const storeYear = Number(store?.year);
  if (sourceYear && storeYear && sourceYear !== storeYear) {
    warnings.push(`Source lists the year ${sourceYear}, ${storeName} lists ${store?.date && /\d{4}-\d{2}-\d{2}/.test(store.date) ? store.date.slice(0, 10) : storeYear}.`);
  }
  return warnings;
}

export function generatedTraitWarnings(item) {
  const warnings = [];
  const artist = String(item.artist || "").trim();
  const names = [artist, item.store?.artist, item.store?.siteName].map((value) => String(value || "").trim()).filter(Boolean);
  const company = names.find((name) => COMPANY.test(name));
  if (company) {
    warnings.push(`The artist name “${company}” is a company name, which is common for generated music.`);
  }
  const discography = item.discography;
  const project = names.find((name) => GENERIC_PROJECT.test(name));
  if (project && discography && discography.count === 1) {
    warnings.push(`“${project}” is a generic orchestra or project name with a single release on its store page.`);
  }
  if (discography && discography.firstYear >= 2023 && discography.count >= 10 && Array.isArray(discography.genres) && discography.genres.length >= 3) {
    warnings.push(`The store page's first release is from ${discography.firstYear}, and it has ${discography.count} releases across unrelated genres.`);
  }
  const store = item.store;
  if (store?.source === "Bandcamp" && Array.isArray(store.credits) && store.credits.length === 0 && store.hasSupporters === false) {
    warnings.push("The Bandcamp page has no credits and no supporters.");
  }
  const title = plain(item.title);
  if (title && (SEASONAL.test(title) || MOTIVATIONAL.test(title))) {
    warnings.push("The title is generic, motivational, or seasonal, which is common for generated and streaming-only music.");
  }
  return warnings;
}

export function sourceFlagWarnings(item, sourceName = "The source tracker") {
  const warnings = [];
  if (item.reported) warnings.push(`${sourceName} marks this source torrent as reported.`);
  if (item.trumpable) warnings.push(`${sourceName} marks this source torrent as trumpable.`);
  return warnings;
}

export function vinylNote(item) {
  return /^vinyl$/i.test(String(item.media || "").trim()) ? "Vinyl rip: check for skips and channel problems." : "";
}

export function riskSummary(item) {
  const risks = [];
  if (item.dupeUncertain || item.destination === "unverified" || (item.reason && item.targetUrl && !item.uploadBlocked)) risks.push("Possible duplicate");
  if (item.generatedContent?.matched) risks.push("Generated content");
  if (Array.isArray(item.blocklist) && item.blocklist.length) risks.push("Blocklist");
  if (Array.isArray(item.creditWarnings) && item.creditWarnings.length) risks.push("Credits");
  if (vinylNote(item)) risks.push("Vinyl");
  if (item.transcodeWarning) risks.push("User transcode");
  if (item.reported) risks.push("Reported source");
  if (item.trumpable) risks.push("Trumpable source");
  if (Array.isArray(item.traitWarnings) && item.traitWarnings.length) risks.push("Generated-music traits");
  if (Array.isArray(item.uploadWarning) && item.uploadWarning.length) risks.push("Upload rules");
  if (item.uploadBlocked) risks.push("Do Not Upload");
  risks.push(...trustRisks(item));
  return [...new Set(risks)];
}

export function annotateUploadChecks(item, sourceName) {
  const copy = { ...item };
  copy.creditWarnings = creditWarnings(copy);
  copy.traitWarnings = generatedTraitWarnings(copy);
  copy.blocklist = blocklistMatches(copy);
  const transcode = userTranscodeWarning(copy.description, copy.encoding);
  if (transcode) copy.transcodeWarning = transcode;
  else if (!copy.description && copy.transcodeWarning) {
    // Saved list items keep the warning after the source description is left out.
  } else {
    delete copy.transcodeWarning;
  }
  copy.sourceFlagWarnings = sourceFlagWarnings(copy, sourceName);
  const catalogue = catalogueWarning(copy);
  copy.catalogueWarning = catalogue;
  const artistNote = artistHistoryNote(copy, copy.compareTarget === "orpheus" ? "Orpheus" : "Redacted");
  if (artistNote) copy.artistHistoryNote = artistNote;
  else delete copy.artistHistoryNote;
  const ageNote = sourceAgeNote(copy, sourceName);
  if (ageNote) copy.sourceAgeNote = ageNote;
  else delete copy.sourceAgeNote;
  copy.trustSignals = trustSignals(copy).filter((signal) => copy.compareTarget !== "orpheus" || !["Artist known on RED", "Open RED request"].includes(signal));
  const vinyl = vinylNote(copy);
  if (vinyl) copy.vinylNote = vinyl;
  copy.hidden = Boolean(copy.blocklist.length || copy.generatedContent?.matched);
  if (copy.hidden) {
    copy.hiddenReasons = [
      ...copy.blocklist,
      ...(copy.generatedContent?.matched
        ? [`The Bandcamp description describes this release as generated.${copy.generatedContent.quote ? ` It says: “${copy.generatedContent.quote}”` : ""}`]
        : []),
    ];
  } else {
    delete copy.hiddenReasons;
  }
  copy.riskSummary = riskSummary(copy);
  if (copy.compareTarget === "orpheus") {
    copy.riskSummary = copy.riskSummary.filter((risk) => risk !== "Artist new to RED");
  }
  return copy;
}

export function siteLogUrl(item, tracker = "redacted") {
  const query = [item.artist, item.title].map((value) => String(value || "").trim()).filter(Boolean).join(" ");
  const base = tracker === "orpheus" ? "https://orpheus.network" : "https://redacted.sh";
  return `${base}/log.php?search=${encodeURIComponent(query)}`;
}

export function redSiteLogUrl(item) {
  return siteLogUrl(item, "redacted");
}
