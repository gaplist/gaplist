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

function decodeEntities(value) {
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

export function normalizeTitle(value) {
  let text = stripFeaturing(spellSymbols(decodeEntities(String(value ?? ""))));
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

export function titleSimilarity(a, b) {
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

// Same artist, year, label, and media suggest the same release even when titles differ.
export function sameReleaseDetails(candidate, group) {
  const year = Number(candidate.year);
  const label = editionKey(candidate.label);
  if (!year || !label) return false;
  const media = editionKey(candidate.media);
  for (const edition of groupEditions(group)) {
    const editionLabel = editionKey(edition.label);
    if (!editionLabel || editionLabel !== label) continue;
    const years = [Number(group.year), Number(edition.year)].filter((value) => value > 0);
    if (!years.includes(year)) continue;
    const editionMedia = editionKey(edition.media);
    if (media && editionMedia && media !== editionMedia) continue;
    const catalogue = sameIdentifier(candidate.catalogueNumber, edition.catalogueNumber);
    if (catalogue === false) continue;
    const upc = sameIdentifier(candidate.upc, edition.upc);
    if (upc === false) continue;
    return true;
  }
  return false;
}

export function findBestMatch(candidate, groups, threshold = 88) {
  let best = null;
  let review = null;
  const candidateArtists = [
    ...new Set([
      ...splitArtists(candidate.artist),
      ...(Array.isArray(candidate.contributors) ? candidate.contributors.flatMap((name) => splitArtists(name)) : []),
    ]),
  ];

  for (const group of groups) {
    let titleScore = titleSimilarity(candidate.title, group.title);

    const credited = [...candidateArtists, ...groupArtistNames(group)];
    const candidateTitle = stripCreditedPrefix(candidate.title, credited);
    const groupTitle = stripCreditedPrefix(group.title, credited);
    if (candidateTitle !== decodeEntities(String(candidate.title ?? "")) || groupTitle !== decodeEntities(String(group.title ?? ""))) {
      titleScore = Math.max(titleScore, titleSimilarity(candidateTitle, groupTitle));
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

    if (titleScore < threshold - 12) {
      const skippedArtistScore = artistMatchScore(candidateArtists, group);
      if (skippedArtistScore >= 82 && sameReleaseDetails(candidate, group)) {
        const combined = titleScore * 0.65 + skippedArtistScore * 0.35;
        if (!review || combined > review.combined) {
          review = {
            matched: false,
            review: true,
            combined,
            titleScore: Math.round(titleScore),
            artistScore: Math.round(skippedArtistScore),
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

    const requiredTitle = candidate.title && normalizeTitle(candidate.title).length <= 4 ? Math.max(threshold, 96) : threshold;
    const requiredArtist = 82;
    const matched = titleScore >= requiredTitle && artistScore >= requiredArtist;
    if (!matched && titleScore < requiredTitle && artistScore >= requiredArtist && sameReleaseDetails(candidate, group)) {
      const reviewCombined = titleScore * 0.65 + artistScore * 0.35;
      if (!review || reviewCombined > review.combined) {
        review = {
          matched: false,
          review: true,
          combined: reviewCombined,
          titleScore: Math.round(titleScore),
          artistScore: Math.round(artistScore),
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
    if (!best || review.artistScore >= 82) return { ...review, closest: best };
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
