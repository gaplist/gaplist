import { artistSimilarity, normalizeArtist, normalizeTitle } from "./match.js";
import { blocklistMatches } from "./upload-blocklist.js";
import { parseTorrentFileList } from "./torrent-download.js";
import { artistHistoryNote, catalogueWarning, cdRipNeedsEdition, sourceAgeNote, trustRisks, trustSignals, webStoreSoldAtRate } from "./trust-checks.js";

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
  if (Array.isArray(item.ruleWarnings) && item.ruleWarnings.length) risks.push("Upload rules");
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
  copy.trustSignals = trustSignals(copy);
  const vinyl = vinylNote(copy);
  if (vinyl) copy.vinylNote = vinyl;
  const rules = compareSourceRules(copy);
  if (rules.warn.length) copy.ruleWarnings = rules.warn;
  else if (!copy.fileList && !copy.description && Array.isArray(copy.ruleWarnings) && copy.ruleWarnings.length) {
    // Saved list items keep the warning after the source files and description are left out.
  } else {
    delete copy.ruleWarnings;
  }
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
  return copy;
}

const AUDIO_FILE = /\.(?:flac|wav|ape|wv|mp3|m4a|aiff?)$/i;
const SAMPLE_RATES = new Set([22.05, 32, 44.1, 48, 64, 88.2, 96, 176.4, 192]);

function tagText(value) {
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : item?.name || "")).filter(Boolean).join(" ");
  return String(value || "");
}

function rawFileEntries(item) {
  return String(item?.fileList || "")
    .split("|||")
    .map((entry) => entry.replace(/\{\{\{\d+\}\}\}\s*$/, ""))
    .filter((entry) => entry.trim());
}

function torrentPaths(item) {
  const folder = String(item?.filePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return parseTorrentFileList(item?.fileList).map((name) => {
    const file = String(name).replace(/\\/g, "/").replace(/^\/+/, "");
    return folder ? `${folder}/${file}` : file;
  });
}

function pathSegments(item) {
  const segments = [];
  const folder = String(item?.filePath || "").replace(/\\/g, "/");
  if (folder) segments.push(...folder.split("/"));
  for (const entry of rawFileEntries(item)) segments.push(...String(entry).replace(/\\/g, "/").split("/"));
  return segments;
}

function audioPaths(item) {
  return torrentPaths(item).filter((name) => AUDIO_FILE.test(name));
}

function ratesIn(text) {
  const found = new Set();
  const source = String(text || "");
  for (const match of source.matchAll(/(\d{2,3}(?:\.\d+)?)\s*k(?:hz)?\b/gi)) {
    const rate = Number(match[1]);
    if (SAMPLE_RATES.has(rate)) found.add(rate);
  }
  for (const match of source.matchAll(/\b24\s*[-/]\s*(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\b/gi)) found.add(Number(match[1]));
  for (const match of source.matchAll(/\b(22\.05|32|44\.1|48|64|88\.2|96|176\.4|192)\s*[-/]\s*24\b/gi)) found.add(Number(match[1]));
  for (const match of source.matchAll(/\b16\s*[-/]\s*(44\.1|48)\b/gi)) found.add(Number(match[1]));
  return found;
}

function depthsIn(text) {
  const found = new Set();
  const source = String(text || "");
  if (/\b16\s*-?\s*bit\b/i.test(source) || /^lossless$/i.test(source.trim())) found.add(16);
  if (/\b24\s*-?\s*bit\b/i.test(source) || /24\s*-?\s*bit/i.test(source)) found.add(24);
  return found;
}

export function releaseRateInfo(item) {
  const text = [item?.encoding, item?.description, item?.filePath, item?.fileList].map((value) => String(value || "")).join("\n");
  const rates = ratesIn(text);
  const depths = depthsIn(text);
  if (/24\s*-?\s*bit/i.test(String(item?.encoding || ""))) depths.add(24);
  else if (/^lossless$/i.test(String(item?.encoding || "").trim())) depths.add(16);
  const rate = rates.size === 1 ? [...rates][0] : (rates.size ? Math.max(...rates) : null);
  const depth = depths.size === 1 ? [...depths][0] : (depths.has(24) ? 24 : (depths.has(16) ? 16 : null));
  return { rate, depth, rates, depths };
}

function analogRip(item) {
  const media = String(item?.media || "").trim();
  if (/^(vinyl|cassette)$/i.test(media)) return true;
  return /soundboard|\bSBD\b|\banalog\b/i.test(`${media} ${item?.edition || ""} ${item?.description || ""}`);
}

function hasTrackNumber(name) {
  const base = String(name).split(/[/\\]/).pop() || "";
  return /(?:^|[\s._\-\[(])(?:\d{1,3}|[A-D]\d{1,2})(?:[\s._\-\])]|$)/i.test(base)
    || /(?:CD|DISC)\s*\d+/i.test(base);
}

function discFolder(name) {
  return /^(?:cd|disc)\s*\d+$/i.test(String(name || "").trim());
}

function mentionsMqa(item) {
  return /\bMQA\b/i.test([
    item?.edition,
    item?.remasterTitle,
    item?.title,
    item?.description,
    tagText(item?.tags),
    tagText(item?.torrentTags),
  ].map((value) => String(value || "")).join("\n"));
}

export const MQA_REVIEW = "Rule 2.13: MQA is allowed only under strict conditions (MQA CD, or WEB MQA with exclusive content or no other version on the site; never a transcode). Check before uploading.";

const BOOTLEG_TAGS = new Set(["aud", "audience", "iem", "matrix", "fm", "radio", "podcast", "broadcast"]);

function tagNames(value) {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item : item?.name || "")).map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value || "").split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
}

function bootlegTags(item) {
  return [...tagNames(item?.tags), ...tagNames(item?.torrentTags)].some((tag) => BOOTLEG_TAGS.has(tag.toLowerCase()));
}

function bootlegDescription(description) {
  const text = String(description || "");
  return /\bAUD\b/.test(text)
    || /\bIEM\b/.test(text)
    || /audience recording/i.test(text)
    || /matrix recording/i.test(text)
    || /\bFM\s+[Bb]roadcast\b/.test(text)
    || /radio broadcast/i.test(text)
    || /\bpodcast\b/i.test(text);
}

export function compareSourceRules(item) {
  const block = [];
  const warn = [];
  const paths = torrentPaths(item);
  const audio = audioPaths(item);
  const segments = pathSegments(item);
  if (segments.some((segment) => segment.startsWith(" "))) {
    block.push("Rule 2.3.20: a file or folder name starts with a space.");
  }
  if (segments.some((segment) => /www\.|https?:|\.com\b|\.net\b|\.org\b|\.info\b|\.ru\b/i.test(segment))) {
    block.push("Rule 1.1.5.1: a file or folder name contains a site name or URL.");
  }
  if (audio.length > 1 && audio.some((name) => !hasTrackNumber(name))) {
    block.push("Rule 2.3.13: an audio file has no track number in its name.");
  }
  const flac = paths.filter((name) => /\.flac$/i.test(name));
  const cues = paths.filter((name) => /\.cue$/i.test(name));
  if (flac.length === 1 && cues.length >= 1) {
    block.push("Rule 2.1.5.1: one FLAC plus a .cue is an unsplit image rip.");
  }
  if (bootlegTags(item) || bootlegDescription(item?.description)) {
    block.push("Rule 2.1.12 / 2.1.11: audience recordings, radio rips, and podcasts need a closer look.");
  }
  if (mentionsMqa(item)) {
    block.push(MQA_REVIEW);
  }

  const info = releaseRateInfo(item);
  if ((info.depth === 24) && (info.rate === 44.1 || info.rate === 48) && !analogRip(item)) {
    const web = /^web$/i.test(String(item?.media || "").trim());
    if (!web || !webStoreSoldAtRate(item, info.rate)) {
      warn.push(`Rule 2.11.2.6.3: 24-bit at ${info.rate} kHz is allowed for vinyl, cassette, and analog soundboard rips, and for WEB only when the store sells it that way.`);
    }
  }
  if (audio.length) {
    const folder = String(item?.filePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const nested = audio.some((name) => {
      const relative = folder && name.startsWith(`${folder}/`) ? name.slice(folder.length + 1) : name;
      const parts = relative.split("/");
      const depth = parts.length - 1;
      if (depth <= 0) return false;
      if (depth === 1 && discFolder(parts[0])) return false;
      return true;
    });
    if (nested) {
      warn.push("Rule 2.3.3: the audio files sit in an unnecessary nested folder.");
    }
  }
  if (!/^web$/i.test(String(item?.media || "").trim()) && (info.rates.size > 1 || info.depths.size > 1)) {
    warn.push("Rule 2.1.6.1: this non-WEB release mixes sample rates or bit depths.");
  }
  if (cdRipNeedsEdition(item)) {
    warn.push("Rule 2.1.22: a CD rip from before 1983 needs remaster year and label, or Unknown Release.");
  }
  return { block, warn };
}

export function torrentSlot(torrent) {
  const info = releaseRateInfo(torrent || {});
  if (info.depth === 16) return "16";
  if (info.depth !== 24 || !info.rate) return "";
  if (info.rate === 88.2 || info.rate === 96) return "24/96";
  if (info.rate === 176.4 || info.rate === 192) return "24/192";
  if (info.rate === 44.1) return "24/44.1";
  if (info.rate === 48) return "24/48";
  return `24/${info.rate}`;
}

function groupTorrents(group) {
  return Array.isArray(group?.torrents) ? group.torrents : [];
}

function destinationHasRelease(group) {
  if (groupTorrents(group).length) return true;
  if (Array.isArray(group?.formats) && group.formats.length) return true;
  if (Array.isArray(group?.editions) && group.editions.length) return true;
  return false;
}

export function slotsConflict(source, dest) {
  const sourceSlot = torrentSlot(source);
  const destSlot = torrentSlot(dest);
  if (!sourceSlot || !destSlot || sourceSlot !== destSlot) return false;
  if (sourceSlot === "24/96" && (analogRip(source) || analogRip(dest))) {
    const sourceRate = releaseRateInfo(source).rate;
    const destRate = releaseRateInfo(dest).rate;
    if (sourceRate === 96 && destRate === 88.2) return false;
  }
  return true;
}

export function destinationRuleBlock(candidate, group, placed) {
  const torrents = groupTorrents(group);
  if (!placed || placed.bucket === "present" || !destinationHasRelease(group)) return "";
  const media = String(candidate?.media || "").trim();
  if (/^cassette$/i.test(media)) {
    return "Rule 2.10.1.1: a cassette rip can't be uploaded when the destination already has this release in any other format or media.";
  }
  if (/^cd-?r$/i.test(media) && (torrents.some((torrent) => /^cd$/i.test(String(torrent?.media || "").trim())) || (Array.isArray(group?.editions) && group.editions.some((edition) => /^cd$/i.test(String(edition?.media || "").trim()))))) {
    return "Rule 2.12.1.1: a CD-R can't be uploaded when the destination already has the same tracks on CD.";
  }
  if (mentionsMqa(candidate)) {
    return /^web$/i.test(media)
      ? "Rule 2.13.5.1: WEB MQA needs exclusive content, and the destination already has this release in another format."
      : MQA_REVIEW;
  }
  if (placed.bucket === "add-format") {
    const sourceSlot = torrentSlot(candidate);
    if (!sourceSlot) return "";
    const analog = analogRip(candidate);
    const sourceInfo = releaseRateInfo(candidate);
    for (const torrent of torrents) {
      if (String(torrent?.format || "").trim().toUpperCase() !== "FLAC") continue;
      if (String(torrent?.media || "").trim().toLowerCase() !== String(candidate?.media || "").trim().toLowerCase()) continue;
      if (slotsConflict(candidate, torrent)) {
        return "Rule 2.11.2.6.1 / 2.11.2.6.4 / 2.11.2.6.5: this sample-rate tier is already filled, so the release is a dupe rather than Add Format.";
      }
    }
  }
  return "";
}

export function siteLogUrl(item, tracker = "redacted") {
  const query = [item.artist, item.title].map((value) => String(value || "").trim()).filter(Boolean).join(" ");
  const base = tracker === "orpheus" ? "https://orpheus.network" : "https://redacted.sh";
  return `${base}/log.php?search=${encodeURIComponent(query)}`;
}

export function redSiteLogUrl(item) {
  return siteLogUrl(item, "redacted");
}
