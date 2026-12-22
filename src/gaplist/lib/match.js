import { consonantSkeletons, differentScript, hasAbjad, hasNonLatinScript, latinReadings, transliterate } from "./script.js";

const EDITION_WORDS = new Set([
  "deluxe",
  "edition",
  "editions",
  "remaster",
  "remastered",
  "remastering",
  "anniversary",
  "expanded",
  "expansion",
  "special",
  "bonus",
  "track",
  "tracks",
  "version",
  "versions",
  "explicit",
  "clean",
  "reissue",
  "reissued",
  "re release",
  "mono",
  "stereo",
  "super",
  "legacy",
  "digital",
  "master",
  "masters",
  "hd",
  "hi",
  "res",
  "collector",
  "collectors",
  "limited",
  "original",
  "complete",
  "international",
  "japanese",
  "uk",
  "us",
  "mix",
  "mixes",
  "20th",
  "25th",
  "30th",
  "40th",
  "50th",
  "10th",
  "15th",
  "platinum",
  "anthology",
]);

const EDITION_HINT =
  /\b(deluxe|remaster(?:ed|ing)?|anniversary|expanded|special|bonus|explicit|clean|reissue[d]?|mono|stereo|super deluxe|legacy|collector'?s|limited|edition|version|mix|platinum)\b/i;

const NAMED_ENTITIES = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
};

export function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    const name = body.toLowerCase();
    if (name.startsWith("#x")) return decodeCodePoint(entity, parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return decodeCodePoint(entity, Number(name.slice(1)));
    return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : entity;
  });
}

function decodeCodePoint(entity, code) {
  return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
}

export function basicNormalize(value) {
  return decodeEntities(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[’'`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripFeaturing(value) {
  return value.replace(/\s+(feat|ft|featuring)\.?\s+.*$/i, "");
}

function stripBracketedEditions(value) {
  return value.replace(/[\(\[\{]([^\)\]\}]*)[\)\]\}]/g, (full, inner) => {
    if (/\btaylor'?s version\b/i.test(inner)) return full;
    if (EDITION_HINT.test(inner) || /^\s*\d{4}\s*$/.test(inner) || /^\s*(19|20)\d{2}\s*[-–—]\s*(19|20)\d{2}\s*$/.test(inner)) return " ";
    return full;
  });
}

function stripTrailingEdition(value) {
  let text = value;
  const parts = text.split(/\s[-–—:]\s/);
  if (parts.length > 1) {
    const tail = parts[parts.length - 1];
    const words = basicNormalize(tail).split(" ").filter(Boolean);
    const before = parts.slice(0, -1).join(" - ");
    if (/^\d{4}$/.test(words.join(" ")) && /(19|20)\d{2}\s*$/.test(before)) return text;
    if (words.length && words.every((word) => EDITION_WORDS.has(word) || /^\d{4}$/.test(word))) {
      text = parts.slice(0, -1).join(" - ");
    }
  }
  return text;
}

function spellSymbols(value) {
  return value
    .replace(/\+/g, " plus ")
    .replace(/\s*=\s*/g, " equals ")
    .replace(/(\d)\s+equals\s+(\d)/g, "$1 is $2")
    .replace(/(\d)equals(\d)/g, "$1is$2");
}

const WORK_WORD =
  "symphon(?:y|ies)|sonatas?|concertos?|concerti|quartets?|quintets?|trios?|suites?|overtures?|partitas?|preludes?|[eé]tudes?|nocturnes?|impromptus?|rhapsod(?:y|ies)|cantatas?|oratorios?|mass(?:es)?|requiems?|waltzes|waltz|variations?|volumes?|vol|discs?|disks?";
const NUMBER_LIST = String.raw`(?:\d+\s*[-–—]\s*\d+|\d+)(?:\s*(?:,|&|and)\s*(?:\d+\s*[-–—]\s*\d+|\d+))*`;
const WORK_NUMBERS = new RegExp(String.raw`\b(${WORK_WORD})\s+(?:no\.\s*)?(${NUMBER_LIST})`, "i");
const MARKED_NUMBERS = new RegExp(String.raw`\bno\.\s*(${NUMBER_LIST})`, "i");
export function normalizeNumberMarkers(value) {
  return String(value ?? "").replace(/№|N[º°]|\bNos?\.|\bNr\./giu, " No. ");
}

function singularWorkWord(word) {
  const text = String(word || "").toLowerCase();
  if (text === "vol" || text === "volume" || text === "volumes") return "volume";
  if (text === "disc" || text === "discs" || text === "disk" || text === "disks") return "disc";
  if (text === "concerti") return "concerto";
  if (text === "masses") return "mass";
  if (text.endsWith("ies")) return `${text.slice(0, -3)}y`;
  if (text.endsWith("s") && !text.endsWith("ss")) return text.slice(0, -1);
  return text;
}

function expandNumberList(listText) {
  const numbers = new Set();
  for (const part of String(listText || "").split(/\s*(?:,|&|and)\s*/i)) {
    const piece = part.trim();
    if (!piece) continue;
    const range = piece.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || end - start > 40) return null;
      for (let number = start; number <= end; number += 1) numbers.add(number);
      continue;
    }
    if (!/^\d+$/.test(piece)) return null;
    numbers.add(Number(piece));
  }
  return numbers.size ? numbers : null;
}

function workNumberSet(value) {
  const text = normalizeNumberMarkers(decodeEntities(String(value ?? "")));
  const marked = text.match(WORK_NUMBERS) || text.match(MARKED_NUMBERS);
  if (!marked) return null;
  const numbers = expandNumberList(marked[2] || marked[1]);
  if (!numbers) return null;
  const work = marked[2] ? singularWorkWord(marked[1]) : "";
  const remainder = normalizeTitle(text.replace(marked[0], " "));
  return {
    work,
    numbers: [...numbers].sort((left, right) => left - right).join(","),
    remainder,
  };
}

function sameNumberSet(left, right) {
  return left.numbers === right.numbers && left.work === right.work;
}

function descriptorKind(value) {
  const text = decodeEntities(String(value ?? "")).toLowerCase();
  if (/\bhighlights\b/.test(text)) return "highlights";
  if (/\bselections\b/.test(text)) return "selections";
  if (/\bcomplete(?:\s+ballet)?\b/.test(text)) return "complete";
  return "";
}

function classicalCore(value) {
  return normalizeNumberMarkers(decodeEntities(String(value ?? "")))
    .replace(/\b(?:op|bwv|hob|kv|woo|rv|[dkms])\.?\s*\d+[a-z]?\b/gi, " ")
    .replace(/\b(?:complete\s+ballet|complete|highlights|selections)\b/gi, " ");
}

export function normalizeTitle(value) {
  let text = stripFeaturing(spellSymbols(normalizeNumberMarkers(decodeEntities(String(value ?? "")))));
  text = text.replace(/\s*[-–—:]?\s*\(?\bmusic from (?:and|&) inspired by\b.*$/i, "");
  text = text.replace(/\s*\(\s*from the [^)]*\bspecial\s*\)/gi, " ");
  text = text.replace(/\s+[-–—]\s+[^-–—]*\b(?:soundtrack|original score)\b\s*$/i, "");
  text = text.replace(/\s+(?:original\s+)?(?:motion picture\s+|television\s+|series\s+)?(?:soundtrack|score)(?:\s+score)?\s*$/i, (match, offset) =>
    offset > 0 ? "" : match,
  );
  if (basicNormalize(text.replace(/\bgreatest hits\b/gi, " ")).replace(/\b(volume|vol)\s*\w+/g, "").trim()) {
    text = text.replace(/\s*[-–—:]?\s*\bgreatest hits\b/gi, " ");
  }
  text = text.replace(/[†✝‡]/g, " cross ");
  text = stripBracketedEditions(text);
  text = stripTrailingEdition(text);
  text = basicNormalize(text);
  text = text.replace(/^(the|a|an) /, "");
  if (!text) {
    text = decodeEntities(String(value ?? ""))
      .replace(/[\(\[][^\)\]]*[\)\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }
  if (text === "cross cross") text = "cross";
  const words = text.split(" ").filter(Boolean);
  while (words.length > 1) {
    const last = words[words.length - 1];
    if (EDITION_WORDS.has(last) && !["mix", "master", "original", "complete", "digital"].includes(last)) {
      words.pop();
      continue;
    }
    break;
  }
  const numberWords = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
    eighteen: 18, nineteen: 19, twenty: 20,
  };
  const wordPattern = Object.keys(numberWords).join("|");
  return words
    .join(" ")
    .replace(/\b(disc|disk|cd)\s*(\d+)\b/g, "disc $2")
    .replace(/\b(vol|volume)\s*(\d+)\b/g, "volume $2")
    .replace(/\b(part|pt)\s*(\d+)\b/g, "part $2")
    .replace(new RegExp(`\\b(disc|disk|cd|vol|volume|part|pt) (${wordPattern})\\b`, "g"), (_, label, word) => {
      const kind = ["disc", "disk", "cd"].includes(label) ? "disc" : ["vol", "volume"].includes(label) ? "volume" : "part";
      return `${kind} ${numberWords[word]}`;
    });
}

const OTHER_SCRIPT = /[^\u0000-\u024F\s\p{P}\p{N}]/u;

function bracketedScriptTitles(value) {
  const titles = [];
  for (const match of decodeEntities(String(value ?? "")).matchAll(/[\(\[]([^\)\]]*)[\)\]]/g)) {
    if (OTHER_SCRIPT.test(match[1])) titles.push(match[1]);
  }
  return titles;
}

function stripSoundtrackBrackets(value) {
  return decodeEntities(String(value ?? "")).replace(/[\(\[][^\)\]]*\b(soundtrack|original score|original motion picture)\b[^\)\]]*[\)\]]/gi, " ");
}

function rerecordingMarker(value) {
  return /\btaylor'?s version\b/i.test(decodeEntities(String(value ?? ""))) ? "taylors version" : "";
}

function yearRangeTitle(value) {
  return /\b(19|20)\d{2}\s*[-–—]\s*(19|20)\d{2}\b/.test(decodeEntities(String(value ?? "")));
}

const RELEASE_MARKER = /\b(disc|volume|part) (\d+)\b|\b(live|unplugged|acoustic|instrumental|remix|remixes|karaoke|tribute|demo|demos)\b/g;

const FORMAT_AFFIXES = [
  { format: "ep", pattern: /(?:\s+[-–—]\s*|\s+)e\.?\s*p\.?\s*$/i },
  { format: "ep", pattern: /\s*[\[(]\s*e\.?\s*p\.?\s*[\])]\s*$/i },
  { format: "single", pattern: /(?:\s+[-–—]\s*|\s+)single\s*$/i },
  { format: "single", pattern: /\s*[\[(]\s*single\s*[\])]\s*$/i },
];

const EDITION_AFFIXES = [
  { edition: "deluxe", pattern: /\s*[\[(]\s*deluxe(?:\s+edition)?\s*[\])]\s*$/i },
  { edition: "expanded", pattern: /\s*[\[(]\s*expanded\s+edition\s*[\])]\s*$/i },
  { edition: "remastered", pattern: /\s*[\[(]\s*remastered(?:\s+(?:19|20)\d{2})?\s*[\])]\s*$/i },
  { edition: "bonus", pattern: /\s*[\[(]\s*bonus\s+track\s+version\s*[\])]\s*$/i },
];

function splitReleaseAffixes(title) {
  let text = decodeEntities(String(title ?? "")).trim();
  let format = "";
  let edition = "";
  let changed = true;
  while (changed && text) {
    changed = false;
    for (const affix of EDITION_AFFIXES) {
      if (!affix.pattern.test(text)) continue;
      edition = edition || affix.edition;
      text = text.replace(affix.pattern, "").trim();
      changed = true;
      break;
    }
    if (changed) continue;
    for (const affix of FORMAT_AFFIXES) {
      if (!affix.pattern.test(text)) continue;
      format = format || affix.format;
      text = text.replace(affix.pattern, "").trim();
      changed = true;
      break;
    }
  }
  return { core: text, format, edition };
}

function explicitReleaseFormat(entity) {
  const text = String(entity?.releaseType ?? entity?.recordType ?? "").trim().toLowerCase();
  if (!text) return "";
  if (text === "5" || text === "ep" || text === "e.p" || text === "e.p.") return "ep";
  if (text === "9" || text === "single") return "single";
  if (text === "1" || text === "album") return "album";
  return text;
}

function sideReleaseFormat(entity, parts) {
  const explicit = explicitReleaseFormat(entity);
  if (explicit) return explicit;
  return parts.format || "";
}

function releaseAffixDecision(candidate, group, candidateTitle, groupTitle) {
  const left = splitReleaseAffixes(candidateTitle);
  const right = splitReleaseAffixes(groupTitle);
  const leftCore = normalizeTitle(left.core);
  const rightCore = normalizeTitle(right.core);
  if (!leftCore || leftCore !== rightCore) return { sameFormat: false, differentEdition: false };
  const leftFormat = sideReleaseFormat(candidate, left);
  const rightFormat = sideReleaseFormat(group, right);
  const sameFormat = (leftFormat === "ep" || leftFormat === "single") && leftFormat === rightFormat;
  const editionMatters = left.edition === "deluxe" || left.edition === "bonus" || right.edition === "deluxe" || right.edition === "bonus";
  const differentEdition = editionMatters && left.edition !== right.edition;
  return { sameFormat: sameFormat && !differentEdition, differentEdition };
}

function releaseMarkers(title, other = "") {
  const markers = [...title.matchAll(RELEASE_MARKER)].map((match) => {
    if (match[1] === "volume") {
      const number = match[2];
      const otherHasVolume = new RegExp(`\\bvolume ${number}\\b`).test(other);
      const otherHasNumber = new RegExp(`(^|\\s)${number}(\\s|$)`).test(other);
      if (!otherHasVolume && otherHasNumber) return `number ${number}`;
    }
    return match[0];
  });
  const volumeNumbers = new Set([...title.matchAll(/\bvolume (\d+)\b/g)].map((match) => match[1]));
  for (const match of other.matchAll(/\bvolume (\d+)\b/g)) {
    if (!volumeNumbers.has(match[1]) && new RegExp(`(^|\\s)${match[1]}(\\s|$)`).test(title)) markers.push(`number ${match[1]}`);
  }
  const format = title.match(/\b(ep|e p|single)$/);
  if (format) markers.push(format[1] === "e p" ? "ep" : format[1]);
  return markers.sort().join("|");
}

export function normalizeArtist(value) {
  let text = stripFeaturing(String(value ?? ""));
  text = text.replace(/\s*[\(\[]\s*(feat|ft|featuring)\.?[^\)\]]*[\)\]]/gi, " ");
  text = basicNormalize(text);
  text = text.replace(/^(the) /, "");
  text = text.replace(/\b(and|&)\b/g, " ");
  return text.replace(/\s+/g, " ").trim();
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

export function ratio(a, b) {
  if (!a && !b) return 100;
  if (!a || !b) return 0;
  if (a === b) return 100;
  const distance = levenshtein(a, b);
  return (1 - distance / Math.max(a.length, b.length)) * 100;
}

function sortedTokens(value) {
  return value.split(" ").filter(Boolean).sort().join(" ");
}

function tokenSetRatio(a, b) {
  const setA = new Set(a.split(" ").filter(Boolean));
  const setB = new Set(b.split(" ").filter(Boolean));
  if (!setA.size || !setB.size) return 0;
  const intersection = [...setA].filter((token) => setB.has(token)).sort();
  const onlyA = [...setA].filter((token) => !setB.has(token)).sort();
  const onlyB = [...setB].filter((token) => !setA.has(token)).sort();
  const base = intersection.join(" ");
  const left = [...intersection, ...onlyA].join(" ");
  const right = [...intersection, ...onlyB].join(" ");
  if (!base) return ratio(left, right);
  return Math.max(ratio(base, left), ratio(base, right), ratio(left, right));
}

function partialRatio(a, b) {
  if (!a || !b) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.includes(short)) return 100;
  if (short.length < 4) return ratio(short, long);
  let best = 0;
  for (let i = 0; i <= long.length - short.length; i++) {
    best = Math.max(best, ratio(short, long.slice(i, i + short.length)));
  }
  return best;
}

function longerTitleIfPrefix(left, right) {
  const longer = left.length >= right.length ? left : right;
  const shorter = left.length >= right.length ? right : left;
  return longer.startsWith(shorter + " ");
}

function scoreTitlePair(a, b) {
  const left = normalizeTitle(stripSoundtrackBrackets(a));
  const right = normalizeTitle(stripSoundtrackBrackets(b));
  if (!left || !right) return 0;

  if (rerecordingMarker(a) !== rerecordingMarker(b)) return 50;

  if (yearRangeTitle(a) !== yearRangeTitle(b)) {
    const withRange = yearRangeTitle(a) ? a : b;
    const withoutRange = yearRangeTitle(a) ? b : a;
    const rangeStart = decodeEntities(withRange).search(/\b(19|20)\d{2}\s*[-–—]\s*(19|20)\d{2}\b/);
    const beforeRange = normalizeTitle(decodeEntities(withRange).slice(0, rangeStart));
    if (beforeRange && beforeRange === normalizeTitle(withoutRange)) return 60;
  }

  if (left === right) return 100;

  const leftSet = workNumberSet(a);
  const rightSet = workNumberSet(b);
  if (leftSet && rightSet && leftSet.work === rightSet.work) {
    if (!sameNumberSet(leftSet, rightSet)) return 40;
    if (leftSet.remainder === rightSet.remainder) return 100;
  }

  const leftKind = descriptorKind(a);
  const rightKind = descriptorKind(b);
  if (leftKind && rightKind && leftKind !== rightKind) return Math.min(ratio(left, right), 60);

  const leftCore = normalizeTitle(classicalCore(a));
  const rightCore = normalizeTitle(classicalCore(b));
  if (leftCore && leftCore === rightCore && (leftCore !== left || rightCore !== right)) return 100;
  const leftCoreSet = workNumberSet(classicalCore(a));
  const rightCoreSet = workNumberSet(classicalCore(b));
  if (
    leftCoreSet &&
    rightCoreSet &&
    leftCoreSet.work === rightCoreSet.work &&
    sameNumberSet(leftCoreSet, rightCoreSet) &&
    leftCoreSet.remainder === rightCoreSet.remainder
  ) {
    return 100;
  }

  const withoutArticles = (value) => value.split(" ").filter((word) => !["the", "a", "an"].includes(word)).join(" ");
  if (withoutArticles(left) && withoutArticles(left) === withoutArticles(right)) return 100;

  const withoutOtherScript = (value) =>
    decodeEntities(String(value)).replace(/[\(\[][^\)\]]*[\)\]]/g, (part) => (/[^\u0000-\u024F\s\p{P}\p{N}]/u.test(part) ? " " : part));
  const leftTranslated = normalizeTitle(withoutOtherScript(a));
  const rightTranslated = normalizeTitle(withoutOtherScript(b));
  if (leftTranslated && leftTranslated === rightTranslated && (withoutOtherScript(a) !== String(a) || withoutOtherScript(b) !== String(b))) return 100;

  const withoutAlternateTitle = (value) =>
    decodeEntities(String(value)).replace(/[\(\[]([^\)\]]*)[\)\]]/g, (full, inner) => {
      if (/\b(live|unplugged|acoustic|instrumentals?|remix|remixes|karaoke|tribute|demo|demos|taylor'?s version|ep|single|disc|disk|vol|volume|part|alternate|alternative|binaural|extended|edit|sessions?)\b/i.test(inner)) {
        return full;
      }
      if (/\d/.test(inner) && !/^\s*\d{4}\s*$/.test(inner)) return full;
      return " ";
    });
  const leftAlternate = normalizeTitle(stripSoundtrackBrackets(withoutAlternateTitle(a)));
  const rightAlternate = normalizeTitle(stripSoundtrackBrackets(withoutAlternateTitle(b)));
  if (
    leftAlternate &&
    leftAlternate === rightAlternate &&
    leftAlternate.split(" ").length >= 2 &&
    releaseMarkers(normalizeTitle(a), normalizeTitle(b)) === releaseMarkers(normalizeTitle(b), normalizeTitle(a))
  ) {
    return 100;
  }

  for (const [source, other] of [
    [a, b],
    [b, a],
  ]) {
    const otherTitle = normalizeTitle(stripSoundtrackBrackets(other));
    if (!otherTitle) continue;
    if (bracketedScriptTitles(source).some((title) => normalizeTitle(title) === otherTitle)) return 100;
  }

  const direct = ratio(left, right);
  const sorted = ratio(sortedTokens(left), sortedTokens(right));
  const tokenSet = tokenSetRatio(left, right);
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);

  let score = Math.max(direct, sorted);

  if (releaseMarkers(left, right) !== releaseMarkers(right, left)) {
    return Math.min(score, 60);
  }

  const leftTokens = left.split(" ");
  const rightTokens = right.split(" ");
  const [small, big] = leftTokens.length <= rightTokens.length ? [leftTokens, rightTokens] : [rightTokens, leftTokens];
  const bigSet = new Set(big);
  const contained = small.every((token) => bigSet.has(token));
  const extraTokens = big.filter((token) => !small.includes(token));
  const editionTokens = extraTokens.filter((token) => !["the", "a", "an"].includes(token));
  const extraAreEdition = editionTokens.every((token) => EDITION_WORDS.has(token) || /^\d{4}$/.test(token));

  const longerRaw = left.length >= right.length ? String(a) : String(b);
  const namedEdition =
    longerTitleIfPrefix(left, right) &&
    /\bedition\b/i.test(longerRaw) &&
    !/\b(sessions?|live|concert|tour)\b/i.test(longerRaw) &&
    releaseMarkers(left, right) === releaseMarkers(right, left);

  if (shorter / longer >= 0.6 && (!contained || extraAreEdition || extraTokens.length === 0)) {
    score = Math.max(score, tokenSet);
  }
  const longerTitle = left.length >= right.length ? left : right;
  const shorterTitle = left.length >= right.length ? right : left;
  if (
    shorterTitle.length >= 5 &&
    longerTitle.startsWith(shorterTitle + " ") &&
    /\b(19|20)\d{2}\b/.test(longerTitle.slice(shorterTitle.length)) &&
    !/\b(sessions?|live|concert|tour)\b/i.test(longerRaw)
  ) {
    score = Math.max(score, 94);
  }

  if (namedEdition && shorterTitle.length >= 5 && !/\b(19|20)\d{2}\s+(19|20)\d{2}\b/.test(longerTitle.slice(shorterTitle.length))) {
    score = Math.max(score, 94);
  }

  const leftRemix = /\b(remixes|mixes)\b/.test(basicNormalize(a));
  const rightRemix = /\b(remixes|mixes)\b/.test(basicNormalize(b));
  if (leftRemix && rightRemix) {
    const core = (value) =>
      basicNormalize(value)
        .split(" ")
        .filter((word) => !["single", "and", "remixes", "mixes", "remix", "the", "dance", "video", "collection"].includes(word))
        .join(" ");
    const leftCore = core(a);
    const rightCore = core(b);
    if (leftCore && rightCore && (leftCore === rightCore || leftCore.startsWith(rightCore + " ") || rightCore.startsWith(leftCore + " "))) {
      score = Math.max(score, 92);
    }
  }

  if (contained && small.join(" ").length >= 5) {
    if (extraAreEdition) score = Math.max(score, 96);
    else if (small.join(" ").length / big.join(" ").length >= 0.72) {
      score = Math.max(score, partialRatio(left, right) * 0.95);
    }
  }

  if (shorter <= 3 && left !== right) score = Math.min(score, 70);

  const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  const compact = (value) => value.replace(/\s+/g, "").replace(/\d/g, (digit) => numberWords[Number(digit)]);
  const compactLeft = compact(left);
  const compactRight = compact(right);
  if (compactLeft === compactRight) score = 100;
  else if (/\d/.test(compactLeft) && Math.min(compactLeft.length, compactRight.length) >= 8 && score < 100) {
    score = Math.max(score, ratio(compactLeft, compactRight));
  }
  return score;
}

function scriptTitleScore(a, b) {
  if (!hasNonLatinScript(a) && !hasNonLatinScript(b)) return 0;
  let best = 0;
  for (const left of latinReadings(a)) {
    for (const right of latinReadings(b)) {
      if (left === String(a ?? "") && right === String(b ?? "")) continue;
      best = Math.max(best, scoreTitlePair(left, right));
    }
  }
  if (hasAbjad(a) || hasAbjad(b)) {
    const right = consonantSkeletons(b);
    for (const skeleton of consonantSkeletons(a)) {
      if (right.has(skeleton)) best = Math.max(best, 100);
    }
  }
  return best;
}

export function titleSimilarity(a, b) {
  return Math.max(scoreTitlePair(a, b), scriptTitleScore(a, b));
}

function artistNameVariants(value) {
  const raw = decodeEntities(String(value ?? ""));
  const variants = new Set([normalizeArtist(raw)]);
  const brackets = [...raw.matchAll(/[\(\[]([^\)\]]*)[\)\]]/g)].filter((match) => OTHER_SCRIPT.test(match[1]) || OTHER_SCRIPT.test(raw.replace(match[0], "")));
  if (brackets.length) {
    const outside = normalizeArtist(raw.replace(/[\(\[][^\)\]]*[\)\]]/g, " "));
    if (outside) variants.add(outside);
    for (const match of brackets) {
      const inside = normalizeArtist(match[1]);
      if (inside) variants.add(inside);
    }
  }
  if (hasNonLatinScript(raw)) {
    const transliterated = normalizeArtist(transliterate(raw));
    if (transliterated) variants.add(transliterated);
  }
  return [...variants].filter(Boolean);
}

function baseArtistSimilarity(left, right) {
  if (!left || !right) return 0;
  if (left === right) return 100;

  const various = new Set(["various artists", "various", "va", "compilation"]);
  if (various.has(left) || various.has(right)) {
    return various.has(left) && various.has(right) ? 100 : 40;
  }

  const direct = ratio(left, right);
  const sorted = ratio(sortedTokens(left), sortedTokens(right));
  let score = Math.max(direct, sorted);

  const leftTokens = new Set(left.split(" "));
  const rightTokens = new Set(right.split(" "));
  const [small, big] = leftTokens.size <= rightTokens.size ? [leftTokens, rightTokens] : [rightTokens, leftTokens];
  if ([...small].every((token) => big.has(token)) && [...small].join("").length >= 4) {
    const extra = [...big].filter((token) => !small.has(token));
    const collaboration = extra.some((token) =>
      ["the", "his", "her", "their", "band", "orchestra", "quintet", "quartet", "trio", "ensemble", "feat", "featuring", "with"].includes(token),
    );
    if (collaboration || extra.length === 0) score = Math.max(score, 92);
  }
  return score;
}

export function artistSimilarity(a, b) {
  let score = 0;
  for (const left of artistNameVariants(a)) {
    for (const right of artistNameVariants(b)) {
      score = Math.max(score, baseArtistSimilarity(left, right));
    }
  }
  return score;
}

export function splitArtists(value) {
  const raw = String(value ?? "");
  const parts = raw
    .split(/\s*(?:,|;|\/|\s&\s|\s+and\s+|\s+x\s+|\s+vs\.?\s+)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set([raw, ...parts])];
}

function numberedAlbum(title, artistNames) {
  let text = basicNormalize(decodeEntities(String(title ?? ""))).replace(/\s+/g, "");
  if (!text || !/\d/.test(text)) return null;
  const names = [...new Set(artistNames.flatMap((name) => artistNameVariants(name).map((variant) => variant.replace(/\s+/g, ""))))]
    .filter((name) => name.length >= 2)
    .sort((a, b) => b.length - a.length);
  let named = false;
  for (const name of names) {
    if (text.includes(name)) {
      text = text.split(name).join("");
      named = true;
    }
  }
  for (const name of names) {
    if (!OTHER_SCRIPT.test(name)) continue;
    for (let length = name.length - 1; length >= 1; length--) {
      const prefix = name.slice(0, length);
      if (text.startsWith(prefix) && /^\d/.test(text.slice(length))) {
        text = text.slice(length);
        named = true;
        break;
      }
      if (text.endsWith(prefix) && /\d$/.test(text.slice(0, text.length - length))) {
        text = text.slice(0, text.length - length);
        named = true;
        break;
      }
    }
  }
  const albumWord = "집".normalize("NFKD");
  const marked = text.includes(albumWord) || text.includes("album") || /\d(st|nd|rd|th)/.test(text);
  text = text.replace(/(st|nd|rd|th)/g, "").split(albumWord).join("").replace(/album/g, "");
  if (!/^\d{1,2}$/.test(text)) return null;
  if (!named && !marked) return null;
  const number = Number(text);
  if (number < 1 || number > 30) return null;
  return number;
}

function creditedNameKeys(names) {
  const keys = new Set();
  for (const name of names) {
    for (const part of splitArtists(name)) {
      const normalized = normalizeArtist(part);
      if (!normalized || ["various artists", "various", "va"].includes(normalized)) continue;
      if (normalized.length >= 2) keys.add(normalized);
      const words = normalized.split(" ").filter(Boolean);
      // A surname identifies a composer prefix such as "Ravel:".
      if (words.length > 1 && words[words.length - 1].length >= 3) keys.add(words[words.length - 1]);
    }
  }
  return keys;
}

// Removes a leading composer or artist prefix, such as "Ravel: " or "Prokofiev / Ravel: ",
// when every name in the prefix belongs to a credited artist.
export function stripCreditedPrefix(title, creditedNames) {
  const text = decodeEntities(String(title ?? ""));
  const match = text.match(/^\s*(.+?)\s*(?::|\s[-–—]\s)\s*(\S.*)$/);
  if (!match) return text;
  const keys = creditedNameKeys(creditedNames);
  if (!keys.size) return text;
  const parts = match[1]
    .split(/\s*(?:\/|,|;|&|\s+and\s+)\s*/i)
    .map((part) => normalizeArtist(part))
    .filter(Boolean);
  if (!parts.length || parts.length > 4) return text;
  if (!parts.every((part) => keys.has(part))) return text;
  return match[2].trim();
}

function groupArtistNames(group) {
  return [
    ...splitArtists(group.artist),
    ...(Array.isArray(group.artists) ? group.artists.flatMap((name) => splitArtists(name)) : []),
  ].filter(Boolean);
}

function labelOrCreditMatches(prefix, candidate, group) {
  const needle = normalizeArtist(prefix);
  if (!needle) return false;
  const names = [
    candidate.label,
    candidate.artist,
    ...(Array.isArray(candidate.contributors) ? candidate.contributors : []),
    group?.label,
    group?.artist,
    ...(Array.isArray(group?.artists) ? group.artists : []),
    ...(Array.isArray(group?.editions) ? group.editions.map((edition) => edition?.label) : []),
  ];
  return names.some((name) => {
    const key = normalizeArtist(name);
    return key && (key === needle || key.startsWith(`${needle} `) || needle.startsWith(`${key} `));
  });
}

export function stripPresentsPrefix(title, candidate, group) {
  const text = decodeEntities(String(title ?? ""));
  const match = text.match(/^\s*(.+?)\s+presents\s*:?\s+(\S.*)$/i);
  if (!match) return text;
  if (!labelOrCreditMatches(match[1], candidate, group)) return text;
  return match[2].trim();
}

const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function fullYear(value) {
  const year = Number(value);
  if (!Number.isInteger(year)) return null;
  if (year >= 1000) return year;
  if (year >= 0 && year <= 99) return year >= 70 ? 1900 + year : 2000 + year;
  return null;
}

function validDate(year, month, day) {
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseTitleDates(title) {
  const text = decodeEntities(String(title ?? ""));
  const found = new Set();
  const add = (year, month, day) => {
    const date = validDate(fullYear(year), Number(month), Number(day));
    if (date) found.add(date);
  };

  for (const match of text.matchAll(/\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/g)) add(match[1], match[2], match[3]);
  for (const match of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/g)) add(match[3], match[1], match[2]);
  for (const match of text.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})\b/g)) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12) add(match[3], second, first);
    else add(match[3], first, second);
  }
  const compactAllowed = /\blive\b/i.test(text);
  if (compactAllowed) {
    for (const match of text.matchAll(/\b(\d{5}|\d{6})\b/g)) {
      const before = text.slice(Math.max(0, match.index - 16), match.index);
      if (/(?:cat(?:alogue|alog)?\.?|no\.?|op\.?|#)\s*$/i.test(before)) continue;
      const digits = match[1];
      if (digits.length === 6) add(digits.slice(4), digits.slice(0, 2), digits.slice(2, 4));
      else add(digits.slice(3), digits.slice(0, 1), digits.slice(1, 3));
    }
  }
  const monthNames = Object.keys(MONTHS).join("|");
  for (const match of text.matchAll(new RegExp(`\\b(${monthNames})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d{2})\\b`, "gi"))) {
    add(match[3], MONTHS[match[1].toLowerCase()], match[2]);
  }
  return [...found];
}

function titleWords(value) {
  return normalizeTitle(value).split(" ").filter(Boolean);
}

function containedTitle(left, right) {
  const leftWords = titleWords(left);
  const rightWords = titleWords(right);
  if (!leftWords.length || !rightWords.length) return false;
  const [shorter, longer] = leftWords.length <= rightWords.length ? [leftWords, rightWords] : [rightWords, leftWords];
  if (shorter.length < 2 || shorter.length === longer.length) return false;
  const needle = ` ${shorter.join(" ")} `;
  if (!` ${longer.join(" ")} `.includes(needle)) return false;
  // A short generic phrase inside a much longer compilation is a different album.
  return shorter.length >= 4 || shorter.length / longer.length >= 0.5;
}

function venueWords(title) {
  return new Set(
    basicNormalize(decodeEntities(String(title ?? "")))
      .split(" ")
      .filter((word) => word.length >= 3 && !["live", "the", "and", "at"].includes(word) && !/^\d+$/.test(word)),
  );
}

function sharedVenue(left, right) {
  const leftWords = venueWords(left);
  return [...venueWords(right)].some((word) => leftWords.has(word));
}

function artistMatchScore(candidateArtists, group) {
  let artistScore = 0;
  for (const left of candidateArtists) {
    for (const right of groupArtistNames(group)) {
      artistScore = Math.max(artistScore, artistSimilarity(left, right));
    }
  }
  return artistScore;
}

function editionKey(value) {
  return basicNormalize(value);
}

const LABEL_SUFFIX = /^(records|recordings|music|ltd|limited|inc|incorporated|gmbh|oy|sa|llc)$/;

export function normalizeLabel(value) {
  const beforeComma = String(value ?? "").split(",")[0];
  let words = basicNormalize(beforeComma).replace(/\bs a\b/g, " ").split(" ").filter(Boolean);
  if (words[0] === "the") words = words.slice(1);
  while (words.length && LABEL_SUFFIX.test(words[words.length - 1])) words.pop();
  return words.join(" ");
}

export function labelsMatch(left, right) {
  const a = normalizeLabel(left);
  const b = normalizeLabel(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function positiveYears(...values) {
  return [...new Set(values.map(Number).filter((year) => Number.isInteger(year) && year > 0))];
}

function sourceYears(candidate) {
  return positiveYears(candidate?.year, candidate?.originalYear, candidate?.editionYear);
}

function targetYears(group, edition) {
  return positiveYears(group?.year, group?.originalYear, group?.editionYear, edition?.year);
}

function yearsOverlap(left, right) {
  return left.some((year) => right.includes(year));
}

function groupEditions(group) {
  const editions = Array.isArray(group.editions) ? group.editions.filter(Boolean) : [];
  if (editions.length) return editions;
  if (group.label || group.media || group.catalogueNumber || group.upc) {
    return [{
      label: group.label,
      media: group.media,
      catalogueNumber: group.catalogueNumber,
      upc: group.upc,
      year: group.editionYear ?? group.remasterYear,
      fileCount: group.fileCount,
      size: group.size,
    }];
  }
  return [];
}

function sameIdentifier(left, right) {
  const a = String(left ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const b = String(right ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  if (!a || !b) return null;
  return a === b;
}

const GENERIC_CATALOGUE = new Set(["cd", "lp", "none", "na", "digital", "web", "self"]);

function catalogueKey(value) {
  return String(value ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

function isRomanNumeral(value) {
  return value.length > 0 && /^(m{0,4})(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/.test(value);
}

// A catalogue number identifies a release only when the normalized value is specific.
export function distinctiveCatalogue(value) {
  const normalized = catalogueKey(value);
  if (normalized.length < 4 || !/\d/.test(normalized)) return false;
  if (GENERIC_CATALOGUE.has(normalized)) return false;
  if (/^\d{1,3}$/.test(normalized)) return false;
  if (isRomanNumeral(normalized)) return false;
  return true;
}

export function sameCatalogue(left, right) {
  if (!distinctiveCatalogue(left) || !distinctiveCatalogue(right)) return null;
  return catalogueKey(left) === catalogueKey(right);
}

function catalogueIdentifies(candidate, group, titleScore, artistScore) {
  const editions = groupEditions(group);
  const matched = editions.some((edition) => sameCatalogue(candidate?.catalogueNumber, edition.catalogueNumber || group?.catalogueNumber) === true);
  if (!matched) return false;
  if (titleScore >= 50 || artistScore >= 50) return true;
  const sameLabel = editions.some((edition) => labelsMatch(candidate?.label, edition.label || group?.label));
  const sameUpc = editions.some((edition) => sameIdentifier(candidate?.upc, edition.upc || group?.upc) === true);
  return sameLabel || sameUpc;
}

function identifierEvidence(candidate, group, titleScore = 100, artistScore = 100) {
  const years = sourceYears(candidate);
  const allowCatalogue = catalogueIdentifies(candidate, group, titleScore, artistScore);
  let sawIdentifier = false;
  for (const edition of groupEditions(group)) {
    const catalogue = allowCatalogue && sameCatalogue(candidate.catalogueNumber, edition.catalogueNumber || group.catalogueNumber) === true;
    const upc = sameIdentifier(candidate.upc, edition.upc || group.upc) === true;
    if (!catalogue && !upc) continue;
    sawIdentifier = true;
    if (yearsOverlap(years, targetYears(group, edition))) return "matched";
  }
  return sawIdentifier && years.length ? "review" : null;
}

function identifierConflict(candidate, group) {
  const editions = groupEditions(group);
  const groupCatalogues = [...editions.map((edition) => edition.catalogueNumber), group?.catalogueNumber].filter((value) => distinctiveCatalogue(value));
  const groupUpcs = [...editions.map((edition) => edition.upc), group?.upc].filter(Boolean);
  const catalogueMatch = groupCatalogues.some((value) => sameCatalogue(candidate?.catalogueNumber, value) === true);
  const upcMatch = groupUpcs.some((value) => sameIdentifier(candidate?.upc, value) === true);
  if (catalogueMatch || upcMatch) return false;
  const catalogueConflict = distinctiveCatalogue(candidate?.catalogueNumber) && groupCatalogues.length > 0;
  const upcConflict = Boolean(candidate?.upc) && groupUpcs.length > 0;
  return catalogueConflict || upcConflict;
}

const PREFILTER_SKIP = new Set(["a", "an", "the", "and", "of", "in", "on", "to", "for"]);

function significantTokens(value) {
  return new Set(
    normalizeTitle(value)
      .split(" ")
      .filter((word) => word.length >= 3 && !PREFILTER_SKIP.has(word)),
  );
}

const AUDIO_FILE = /\.(?:flac|wav|ape|wv|mp3|m4a|aiff?)$/i;
const SMALL_CATALOGUE = 50;

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function statsFromFileList(fileList) {
  const entries = Array.isArray(fileList) ? fileList.map(String) : String(fileList || "").split("|||");
  let count = 0;
  let size = 0;
  let sized = 0;
  for (const entry of entries) {
    const text = String(entry || "").trim();
    if (!text) continue;
    const marked = text.match(/\{\{\{(\d+)\}\}\}\s*$/);
    const name = (marked ? text.slice(0, marked.index) : text).split(/[/\\]/).pop();
    if (!AUDIO_FILE.test(name || "")) continue;
    count += 1;
    if (marked) {
      size += Number(marked[1]);
      sized += 1;
    }
  }
  if (count > 0 && sized === count && size > 0) return { count, size };
  return null;
}

export function releaseStats(entity) {
  const count = positiveNumber(entity?.fileCount);
  const size = positiveNumber(entity?.size);
  if (count && size) return { count, size };
  return statsFromFileList(entity?.fileList);
}

function sameYearAndMedia(candidate, group) {
  const years = sourceYears(candidate);
  const media = editionKey(candidate?.media);
  if (!years.length || !media) return false;
  const editions = groupEditions(group);
  const pools = editions.length ? editions : [group];
  return pools.some((edition) => {
    const editionMedia = editionKey(edition.media || group.media);
    return editionMedia === media && yearsOverlap(years, targetYears(group, edition));
  });
}

function sameReleaseShape(candidate, group) {
  const candidateStats = releaseStats(candidate);
  if (!candidateStats || !sameYearAndMedia(candidate, group)) return false;
  const years = sourceYears(candidate);
  const media = editionKey(candidate.media);
  const editions = groupEditions(group);
  const pools = editions.length ? editions : [group];
  return pools.some((edition) => {
    const editionMedia = editionKey(edition.media || group.media);
    if (editionMedia !== media || !yearsOverlap(years, targetYears(group, edition))) return false;
    const stats = releaseStats(edition) || releaseStats(group);
    if (!stats || stats.count !== candidateStats.count) return false;
    const largest = Math.max(stats.size, candidateStats.size);
    return largest > 0 && Math.abs(stats.size - candidateStats.size) / largest <= 0.05;
  });
}

function differentScriptRelease(candidate, group, catalogueSize) {
  return catalogueSize < SMALL_CATALOGUE
    && sameYearAndMedia(candidate, group)
    && differentScript(candidate?.title, group?.title);
}

function scriptTitlesRelated(left, right) {
  if (!hasNonLatinScript(left) && !hasNonLatinScript(right)) return false;
  if (hasAbjad(left) || hasAbjad(right)) {
    const rightSkeletons = consonantSkeletons(right);
    for (const skeleton of consonantSkeletons(left)) {
      if (rightSkeletons.has(skeleton)) return true;
    }
  }
  const compact = (value) => transliterate(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const leftCompact = compact(left);
  const rightCompact = compact(right);
  if (leftCompact.length >= 3 && leftCompact === rightCompact) return true;
  const leftTokens = significantTokens(transliterate(left));
  const rightTokens = significantTokens(transliterate(right));
  return [...leftTokens].some((word) => rightTokens.has(word));
}

function creditIsPrefix(leftNames, rightNames) {
  for (const left of leftNames) {
    for (const right of rightNames) {
      const a = normalizeArtist(left);
      const b = normalizeArtist(right);
      if (!a || !b || a === b) continue;
      const shorter = a.length < b.length ? a : b;
      const longer = a.length < b.length ? b : a;
      if (!shorter.includes(" ") || !longer.startsWith(`${shorter} `)) continue;
      return true;
    }
  }
  return false;
}

function prefixEvidenceAgrees(candidate, group) {
  const years = sourceYears(candidate);
  const editions = groupEditions(group);
  const pools = editions.length ? editions : [group];
  if (years.length) {
    const groupYears = new Set(positiveYears(group?.year, group?.originalYear, group?.editionYear));
    for (const edition of pools) {
      for (const year of targetYears(group, edition)) groupYears.add(year);
    }
    if (years.some((year) => groupYears.has(year))) return true;
  }
  const label = normalizeLabel(candidate?.label);
  if (label) {
    const labels = [group?.label, ...pools.map((edition) => edition?.label)];
    if (labels.some((item) => normalizeLabel(item) === label)) return true;
  }
  for (const edition of pools) {
    if (sameCatalogue(candidate?.catalogueNumber, edition?.catalogueNumber || group?.catalogueNumber) === true) return true;
    if (sameIdentifier(candidate?.upc, edition?.upc || group?.upc) === true) return true;
  }
  const candidateCount = releaseStats(candidate)?.count;
  if (candidateCount) {
    const counts = [
      releaseStats(group)?.count,
      ...pools.map((edition) => releaseStats(edition)?.count),
    ].filter(Boolean);
    if (counts.includes(candidateCount)) return true;
  }
  return false;
}

function titleEndsWithEp(title) {
  const text = String(title ?? "").trim();
  return /\s+-\s*EP\s*$/i.test(text) || /\(\s*EP\s*\)\s*$/i.test(text);
}

function epAlbumTypeMismatch(candidate, group) {
  const leftCore = normalizeTitle(splitReleaseAffixes(candidate?.title).core);
  const rightCore = normalizeTitle(splitReleaseAffixes(group?.title).core);
  if (!leftCore || leftCore !== rightCore) return false;
  const leftType = explicitReleaseFormat(candidate);
  const rightType = explicitReleaseFormat(group);
  if (titleEndsWithEp(candidate?.title) && rightType === "album") return true;
  if (titleEndsWithEp(group?.title) && leftType === "album") return true;
  return false;
}

function worthScoring(candidate, group) {
  if (identifierEvidence(candidate, group)) return true;
  const details = sameReleaseDetails(candidate, group);
  if (details === true || details?.differentMedia) return true;
  if (scriptTitlesRelated(candidate?.title, group?.title)) return true;
  const candidateTitle = normalizeTitle(candidate?.title);
  const groupTitle = normalizeTitle(group?.title);
  if (candidateTitle && candidateTitle === groupTitle) return true;
  if (containedTitle(candidate?.title, group?.title)) return true;
  const candidateDates = parseTitleDates(candidate?.title);
  const groupDates = parseTitleDates(group?.title);
  if (candidateDates.length && groupDates.some((date) => candidateDates.includes(date))) return true;
  for (const title of bracketedScriptTitles(candidate?.title)) {
    if (normalizeTitle(title) && normalizeTitle(title) === groupTitle) return true;
  }
  for (const title of bracketedScriptTitles(group?.title)) {
    if (normalizeTitle(title) && normalizeTitle(title) === candidateTitle) return true;
  }
  const left = significantTokens(candidate?.title);
  const right = significantTokens(group?.title);
  if (!left.size || !right.size) return true;
  if ([...left].some((word) => right.has(word))) return true;
  const leftCore = significantTokens(classicalCore(candidate?.title));
  const rightCore = significantTokens(classicalCore(group?.title));
  if (!leftCore.size || !rightCore.size) return true;
  return [...leftCore].some((word) => rightCore.has(word));
}

function fileNameKey(value) {
  return String(value ?? "")
    .split(/[/\\]/)
    .pop()
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function sameFileName(candidate, group) {
  if (group?.matchedFileName) return true;
  const left = (Array.isArray(candidate?.fileNames) ? candidate.fileNames : []).map(fileNameKey).filter(Boolean);
  const right = [
    ...(Array.isArray(group?.fileNames) ? group.fileNames : []),
    ...(Array.isArray(group?.fileList) ? group.fileList : []),
  ].map(fileNameKey).filter(Boolean);
  return left.some((name) => right.includes(name));
}

export function reviewEvidence(candidate, group, scores) {
  const evidence = [];
  const editions = groupEditions(group);
  const titleScore = Number.isFinite(scores?.titleScore) ? scores.titleScore : titleSimilarity(candidate?.title, group?.title);
  const artistScore = Number.isFinite(scores?.artistScore)
    ? scores.artistScore
    : artistMatchScore([
      ...splitArtists(candidate?.artist),
      ...(Array.isArray(candidate?.contributors) ? candidate.contributors.flatMap((name) => splitArtists(name)) : []),
    ], group);
  const catalogue = catalogueIdentifies(candidate, group, titleScore, artistScore);
  const upc = editions.some((edition) => sameIdentifier(candidate?.upc, edition.upc || group?.upc) === true);
  if (catalogue) evidence.push("same catalogue number");
  if (upc) evidence.push("same UPC");
  if (sameFileName(candidate, group)) evidence.push("same file name");
  const years = sourceYears(candidate);
  const sameLabelYear = editions.some((edition) => (
    labelsMatch(candidate?.label, edition.label || group?.label)
    && yearsOverlap(years, targetYears(group, edition))
  ));
  if (sameLabelYear) evidence.push("same label and year");
  if (containedTitle(candidate?.title, group?.title)) evidence.push("title contained");
  const candidateDates = parseTitleDates(candidate?.title);
  const groupDates = parseTitleDates(group?.title);
  if (candidateDates.some((date) => groupDates.includes(date))) evidence.push("same live date");
  if (sameReleaseShape(candidate, group)) evidence.push("same track count and size");
  if (releaseAffixDecision(candidate, group, candidate?.title, group?.title).differentEdition) evidence.push("different edition");
  if (differentScriptRelease(candidate, group, scores?.catalogueSize ?? Number.POSITIVE_INFINITY)) evidence.push("different script");
  return evidence;
}

// Same year, label, and media suggest the same release even when titles differ.
// A different media with the same artist and the same year or label is a separate signal.
export function sameReleaseDetails(candidate, group) {
  const years = sourceYears(candidate);
  const label = candidate.label;
  const hasLabel = Boolean(normalizeLabel(label));
  const media = editionKey(candidate.media);
  const artistOk = artistMatchScore([
    ...splitArtists(candidate?.artist),
    ...(Array.isArray(candidate?.contributors) ? candidate.contributors.flatMap((name) => splitArtists(name)) : []),
  ], group) >= 82;
  let same = false;
  const otherMedia = [];
  for (const edition of groupEditions(group)) {
    const editionLabel = edition.label || group.label;
    const labelOk = hasLabel && labelsMatch(label, editionLabel);
    const yearOk = years.length > 0 && yearsOverlap(years, targetYears(group, edition));
    const catalogue = sameCatalogue(candidate.catalogueNumber, edition.catalogueNumber);
    if (catalogue === false) continue;
    const upc = sameIdentifier(candidate.upc, edition.upc);
    if (upc === false) continue;
    const editionMedia = editionKey(edition.media);
    if (media && editionMedia && media !== editionMedia) {
      if (artistOk && (yearOk || labelOk)) {
        const shown = String(edition.media || "").trim();
        if (shown && !otherMedia.includes(shown)) otherMedia.push(shown);
      }
      continue;
    }
    if (labelOk && yearOk) same = true;
  }
  if (same) return true;
  if (otherMedia.length) return { differentMedia: otherMedia.join(" and ") };
  return false;
}

export function findBestMatch(candidate, groups, threshold = 88) {
  let best = null;
  let review = null;
  let differentMediaHit = null;
  const noteMedia = (mediaName, group, artistScore, titleScore) => {
    if (!mediaName) return;
    const combined = titleScore * 0.65 + artistScore * 0.35;
    if (!differentMediaHit || combined > differentMediaHit.combined) {
      differentMediaHit = { differentMedia: mediaName, group, artistScore, titleScore, combined };
    }
  };
  const candidateArtists = [
    ...new Set([
      ...splitArtists(candidate.artist),
      ...(Array.isArray(candidate.contributors) ? candidate.contributors.flatMap((name) => splitArtists(name)) : []),
    ]),
  ];

  for (const group of groups) {
    if (groups.length > 250 && !worthScoring(candidate, group)) continue;
    const conflict = identifierConflict(candidate, group);
    const releaseDetails = sameReleaseDetails(candidate, group);
    const sameDetails = releaseDetails === true;
    const otherMedia = !conflict && releaseDetails?.differentMedia ? releaseDetails.differentMedia : "";
    const presentedCandidate = stripPresentsPrefix(candidate.title, candidate, group);
    const presentedGroup = stripPresentsPrefix(group.title, candidate, group);
    let titleScore = titleSimilarity(presentedCandidate, presentedGroup);

    const credited = [...candidateArtists, ...groupArtistNames(group)];
    const candidateTitle = stripCreditedPrefix(presentedCandidate, credited);
    const groupTitle = stripCreditedPrefix(presentedGroup, credited);
    if (candidateTitle !== decodeEntities(String(presentedCandidate ?? "")) || groupTitle !== decodeEntities(String(presentedGroup ?? ""))) {
      titleScore = Math.max(titleScore, titleSimilarity(candidateTitle, groupTitle));
    }

    const candidateDates = parseTitleDates(candidate.title);
    const groupDates = parseTitleDates(group.title);
    if (candidateDates.length && groupDates.length) {
      const sameDate = candidateDates.some((date) => groupDates.includes(date));
      if (!sameDate) titleScore = Math.min(titleScore, 50);
      else if (
        artistMatchScore(candidateArtists, group) >= 82 &&
        (/\blive\b/i.test(`${candidate.title} ${group.title}`) || sharedVenue(candidateTitle, groupTitle))
      ) {
        titleScore = Math.max(titleScore, 96);
      }
    }

    if (titleScore < threshold) {
      const candidateNorm = normalizeTitle(candidate.title);
      const rawGroup = decodeEntities(String(group.title));
      const liveSuffix = rawGroup.match(/^(.+?)\s+[-–—]\s+live\b.*\b(19|20)\d{2}\b/i);
      if (liveSuffix && candidateNorm.split(" ").length >= 2 && !/\blive\b/i.test(candidate.title)) {
        if (normalizeTitle(liveSuffix[1]) === candidateNorm) titleScore = Math.max(titleScore, 94);
      }
    }

    const artistNorm = normalizeArtist(candidate.artist);
    const groupNorm = basicNormalize(group.title);
    const artistNamesForTitle = candidateArtists.map((name) => normalizeArtist(name)).filter((name) => name.length >= 3);
    for (const name of artistNamesForTitle) {
      if (titleScore >= threshold || name === artistNorm || !groupNorm.endsWith(" " + name)) continue;
      const withoutName = groupNorm.slice(0, groupNorm.length - name.length).replace(/\s+(of|by)$/, "").trim();
      for (const alternative of [withoutName, ...String(group.title).split(/\s+\/\s+/)]) {
        const cleaned = basicNormalize(alternative)
          .replace(new RegExp(`\\s+(of|by)?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "")
          .trim();
        if (cleaned) titleScore = Math.max(titleScore, titleSimilarity(candidate.title, cleaned));
      }
    }
    if (titleScore < threshold && artistNorm.length >= 3 && groupNorm.endsWith(" " + artistNorm)) {
      const withoutArtist = groupNorm.slice(0, groupNorm.length - artistNorm.length).replace(/\s+(of|by)$/, "").trim();
      const alternatives = [withoutArtist, ...withoutArtist.split(/\s+\/\s+|\s+-\s+/)];
      const rawAlternatives = String(group.title).split(/\s+\/\s+/);
      for (const alternative of [...alternatives, ...rawAlternatives]) {
        const cleaned = basicNormalize(alternative).replace(new RegExp(`\\s+(of|by)?\\s*${artistNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "").trim();
        if (cleaned) titleScore = Math.max(titleScore, titleSimilarity(candidate.title, cleaned));
      }
    }
    if (titleScore < threshold && artistNorm.length >= 3) {
      const candidateTitleNorm = basicNormalize(candidate.title);
      if (candidateTitleNorm.startsWith(artistNorm + " ")) {
        titleScore = Math.max(titleScore, titleSimilarity(candidateTitleNorm.slice(artistNorm.length + 1), group.title));
      }
      const groupTitleNorm = basicNormalize(group.title);
      const groupArtistNorm = normalizeArtist(group.artist);
      if (groupArtistNorm.length >= 3 && groupTitleNorm.startsWith(groupArtistNorm + " ")) {
        titleScore = Math.max(titleScore, titleSimilarity(candidate.title, groupTitleNorm.slice(groupArtistNorm.length + 1)));
      }
    }

    if (artistNorm.length >= 3 && groupNorm.startsWith(artistNorm + " ") && /^\d{4} \d{4}$/.test(normalizeTitle(candidate.title))) {
      titleScore = Math.max(titleScore, titleSimilarity(candidate.title, groupNorm.slice(artistNorm.length + 1)));
    }
    const candidatePlain = normalizeTitle(candidate.title);
    if (artistNorm.length >= 3 && basicNormalize(group.title).startsWith(artistNorm + " ") && /^\d{4} \d{4}$/.test(candidatePlain)) {
      const groupRange = basicNormalize(group.title).slice(artistNorm.length + 1).trim();
      if (groupRange === candidatePlain) titleScore = 100;
    }
    if (artistNorm.length >= 3 && /^\d{4} \d{4}$/.test(normalizeTitle(group.title)) && candidatePlain.startsWith(artistNorm + " ")) {
      const candidateRange = candidatePlain
        .slice(artistNorm.length + 1)
        .replace(/\s+(remastered|remaster)\s+\d{4}$/, "")
        .trim();
      if (candidateRange === normalizeTitle(group.title)) titleScore = 100;
    }

    const groupArtistsForNumber = [
      group.artist,
      ...(Array.isArray(group.artists) ? group.artists : []),
    ].filter(Boolean);
    const candidateNumber = numberedAlbum(candidate.title, [...candidateArtists, ...groupArtistsForNumber]);
    const groupNumber = numberedAlbum(group.title, [...candidateArtists, ...groupArtistsForNumber]);
    if (candidateNumber !== null && groupNumber !== null) {
      titleScore = candidateNumber === groupNumber ? 100 : Math.min(titleScore, 50);
    }

    const affix = releaseAffixDecision(candidate, group, presentedCandidate, presentedGroup);
    if (affix.differentEdition) titleScore = Math.min(titleScore, threshold - 1);
    else if (affix.sameFormat) titleScore = Math.max(titleScore, 100);

    const typeMismatch = epAlbumTypeMismatch(candidate, group);
    if (typeMismatch) titleScore = Math.min(titleScore, threshold - 1);

    const titleBeforeIdentifier = titleScore;
    const artistPreview = artistMatchScore(candidateArtists, group);
    const scoreContext = { titleScore: titleBeforeIdentifier, artistScore: artistPreview, catalogueSize: groups.length };
    const evidence = identifierEvidence(candidate, group, titleBeforeIdentifier, artistPreview);
    if (evidence === "matched") titleScore = Math.max(titleScore, 100);
    if (evidence === "review" || conflict) titleScore = Math.min(titleScore, threshold - 1);

    if (!conflict && typeMismatch && artistPreview >= 82) {
      const combined = titleScore * 0.65 + artistPreview * 0.35;
      if (!review || combined > review.combined || !review.releaseTypeReview) {
        review = {
          matched: false,
          review: true,
          releaseTypeReview: true,
          combined,
          titleScore: Math.round(titleScore),
          artistScore: Math.round(artistPreview),
          evidence: reviewEvidence(candidate, group, scoreContext),
          group,
        };
      }
    }

    if (titleScore < threshold - 12) {
      const skippedArtistScore = artistMatchScore(candidateArtists, group);
      noteMedia(otherMedia, group, skippedArtistScore, titleScore);
      if (skippedArtistScore >= 82 && containedTitle(candidateTitle, groupTitle)) {
        const combined = titleScore * 0.65 + skippedArtistScore * 0.35;
        if (!review?.releaseTypeReview && (!review || combined > review.combined)) {
          review = {
            matched: false,
            review: true,
            combined,
            titleScore: Math.round(titleScore),
            artistScore: Math.round(skippedArtistScore),
            evidence: reviewEvidence(candidate, group, scoreContext),
            group,
          };
        }
      }
      if (!conflict && (evidence === "review" || (skippedArtistScore >= 82 && (sameDetails || sameReleaseShape(candidate, group) || affix.differentEdition || differentScriptRelease(candidate, group, groups.length))))) {
        const combined = titleScore * 0.65 + skippedArtistScore * 0.35;
        if (!review?.releaseTypeReview && (!review || combined > review.combined)) {
          review = {
            matched: false,
            review: true,
            combined,
            titleScore: Math.round(titleScore),
            artistScore: Math.round(skippedArtistScore),
            evidence: reviewEvidence(candidate, group, scoreContext),
            group,
          };
        }
      }
      continue;
    }

    const groupArtists = groupArtistNames(group);
    let artistScore = 0;
    for (const left of candidateArtists) {
      for (const right of groupArtists) {
        artistScore = Math.max(artistScore, artistSimilarity(left, right));
      }
    }

    const groupTitleNorm = basicNormalize(group.title);
    const candidateArtistNorm = normalizeArtist(candidate.artist);
    if (
      artistScore < 80 &&
      candidateArtistNorm.length >= 3 &&
      groupTitleNorm.startsWith(candidateArtistNorm + " ")
    ) {
      const withoutArtist = group.title.slice(group.title.toLowerCase().indexOf(candidate.artist.toLowerCase()) + candidate.artist.length);
      const adjusted = titleSimilarity(candidate.title, withoutArtist.replace(/^[\s\-–—:]+/, ""));
      if (adjusted >= threshold) artistScore = 100;
    }

    const creditPrefix = normalizeTitle(candidate.title) === normalizeTitle(group.title) && creditIsPrefix(candidateArtists, groupArtists);
    const prefixAllowed = !creditPrefix || prefixEvidenceAgrees(candidate, group);
    if (creditPrefix && prefixAllowed) {
      artistScore = Math.max(artistScore, 100);
    }

    const requiredTitle = candidate.title && normalizeTitle(candidate.title).length <= 4 ? Math.max(threshold, 96) : threshold;
    const requiredArtist = 82;
    const matched = !conflict && evidence !== "review" && prefixAllowed && !typeMismatch && (evidence === "matched" || (titleScore >= requiredTitle && artistScore >= requiredArtist));
    if (!matched) noteMedia(otherMedia, group, artistScore, titleScore);
    if (!conflict && !matched && creditPrefix && !prefixAllowed) {
      const reviewArtist = Math.max(artistScore, requiredArtist);
      const reviewCombined = titleScore * 0.65 + reviewArtist * 0.35;
      if (!review || reviewCombined > review.combined) {
        review = {
          matched: false,
          review: true,
          creditPrefix: true,
          combined: reviewCombined,
          titleScore: Math.round(titleScore),
          artistScore: Math.round(reviewArtist),
          evidence: reviewEvidence(candidate, group, scoreContext),
          group,
        };
      }
    }
    if (!conflict && !matched && artistScore >= requiredArtist && containedTitle(candidateTitle, groupTitle)) {
      const reviewCombined = titleScore * 0.65 + artistScore * 0.35;
      if (!review?.releaseTypeReview && (!review || reviewCombined > review.combined)) {
        review = {
          matched: false,
          review: true,
          combined: reviewCombined,
          titleScore: Math.round(titleScore),
          artistScore: Math.round(artistScore),
          evidence: reviewEvidence(candidate, group, scoreContext),
          group,
        };
      }
    }
    if (!conflict && !matched && (evidence === "review" || (titleScore < requiredTitle && artistScore >= requiredArtist && sameDetails) || (artistScore >= requiredArtist && (sameReleaseShape(candidate, group) || affix.differentEdition || differentScriptRelease(candidate, group, groups.length))))) {
      const reviewCombined = titleScore * 0.65 + artistScore * 0.35;
      if (!review?.releaseTypeReview && (!review || reviewCombined > review.combined)) {
        review = {
          matched: false,
          review: true,
          combined: reviewCombined,
          titleScore: Math.round(titleScore),
          artistScore: Math.round(artistScore),
          evidence: reviewEvidence(candidate, group, scoreContext),
          group,
        };
      }
    }
    const combined = titleScore * 0.65 + artistScore * 0.35;

    const exactTitle = normalizeTitle(candidate.title) === normalizeTitle(group.title);
    const plainTitle = basicNormalize(decodeEntities(candidate.title)).replace(/[^\p{L}\p{N}]/gu, "");
    const plainGroup = basicNormalize(group.title).replace(/[^\p{L}\p{N}]/gu, "");
    const groupWords = basicNormalize(group.title).split(" ").filter(Boolean);
    const literalDistance = exactTitle
      ? groupWords.length
      : Math.abs(plainTitle.length - plainGroup.length) + (plainTitle === plainGroup ? 0 : 1);
    const betterTie =
      combined === best?.combined &&
      ((exactTitle && !best.exactTitle) || (exactTitle === best.exactTitle && literalDistance < best.literalDistance));
    if (!best || (matched && !best.matched) || (matched === best.matched && (combined > best.combined || betterTie))) {
      best = {
        matched,
        combined,
        exactTitle,
        literalDistance,
        titleScore: Math.round(titleScore),
        artistScore: Math.round(artistScore),
        group,
      };
    }
  }
  if (review && !best?.matched) {
    const identifierReview = Array.isArray(review.evidence) && review.evidence.some((entry) => entry === "same catalogue number" || entry === "same UPC");
    if (!best || review.artistScore >= 82 || identifierReview || review.creditPrefix || review.releaseTypeReview) return { ...review, closest: best };
  }
  if (differentMediaHit && !best?.matched) {
    return {
      matched: false,
      differentMedia: differentMediaHit.differentMedia,
      group: differentMediaHit.group,
      titleScore: Math.round(differentMediaHit.titleScore),
      artistScore: Math.round(differentMediaHit.artistScore),
      combined: differentMediaHit.combined,
      closest: best,
    };
  }
  return best;
}

function decodeForSearch(value) {
  return decodeEntities(String(value ?? ""));
}

function stripAccents(value) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "");
}

function stripSearchPunctuation(value) {
  let text = value.toLowerCase().replace(/[/\-\\,]/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  return stripAccents(text);
}

function splitTypeMarker(title) {
  const text = String(title || "");
  const match = text.match(/(?:\s+[-–—]\s*|\s*[\(\[]\s*|\s+)(EP|E\.P\.|Single)\s*[\)\]]?\s*$/i);
  if (!match || !text.slice(0, match.index).trim()) return text;
  return text.slice(0, match.index).trim();
}

function sanitizeAlbumForDupeCheck(album) {
  if (!album) return "";
  let text = decodeForSearch(album);
  text = text.replace(/\s*[\(\[]?\s*(?:f(?:ea)?t(?:uring)?\.?)\s+[^\)\]]*[\)\]]?/gi, "");
  text = text.replace(/[\(\[][^\)\]]*\b(Edition|Version|Deluxe|Original|Reissue|Remaster|Vol|Mix|Edit)[^\)\]]*[\)\]]/gi, "");
  text = text.replace(/[\(\[][^\)\]]*Remixes[^\)\]]*[\)\]]/gi, "remixes");
  text = text.replace(/[\(\[][^\)\]]*Remix[^\)\]]*[\)\]]/gi, "remix");
  return text;
}

function filterUnnecessarySearchStrings(strings) {
  const kept = [];
  const keptSets = [];
  for (const value of [...strings].sort((a, b) => a.length - b.length)) {
    const words = new Set(value.split(/\s+/).filter(Boolean));
    if (keptSets.some((previous) => [...previous].every((word) => words.has(word)))) continue;
    kept.push(value);
    keptSets.push(words);
  }
  return kept;
}

export function dupeCheckSearchStrings(album) {
  const artist = decodeForSearch(album.artist).trim();
  const contributors = (Array.isArray(album.contributors) ? album.contributors : [])
    .map((name) => decodeForSearch(name).trim())
    .filter(Boolean);
  const mainArtists = [...new Set([artist, ...contributors].filter(Boolean))];
  let title = sanitizeAlbumForDupeCheck(album.title);
  title = splitTypeMarker(title);
  title = title.replace(/\(?[Ff]eat(\.|uring)? [^\)]+\)?/g, "");

  const make = (name) => {
    const various = mainArtists.length > 3 || mainArtists.some((item) => item.includes("Various")) || mainArtists.length === 0;
    if (various) return [stripSearchPunctuation(name)];
    const artists = mainArtists.slice(0, 3);
    return artists.map((item) => stripSearchPunctuation(`${item} ${name}`));
  };

  let strings = make(title);
  if (/vol[^u]/i.test(title)) {
    strings.push(...make(title.replace(/vol[^ ]+/gi, "volume")));
  }
  if (title.includes("/")) {
    strings.push(...make(title.split("/")[0]));
  }
  if (/untitled/i.test(title) && album.upc) {
    strings.push(...make(String(album.upc)));
  }
  return filterUnnecessarySearchStrings(strings.filter((value) => value.split(/\s+/).filter(Boolean).length));
}

export function albumKey(artist, title) {
  return `${normalizeArtist(artist)}::${normalizeTitle(title)}`;
}
