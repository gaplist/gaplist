import anyAscii from "any-ascii";

const HEBREW = /\p{Script=Hebrew}/u;
const ARABIC = /\p{Script=Arabic}/u;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const GREEK = /\p{Script=Greek}/u;
const CJK = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const LATIN = /\p{Script=Latin}/u;

export function transliterate(value) {
  return anyAscii(String(value ?? ""));
}

export function hasAbjad(value) {
  const text = String(value ?? "");
  return HEBREW.test(text) || ARABIC.test(text);
}

export function hasNonLatinScript(value) {
  const family = scriptFamily(String(value ?? ""));
  return family !== "" && family !== "latin";
}

function scriptFamily(text) {
  if (HEBREW.test(text)) return "hebrew";
  if (ARABIC.test(text)) return "arabic";
  if (CYRILLIC.test(text)) return "cyrillic";
  if (GREEK.test(text)) return "greek";
  if (CJK.test(text)) return "cjk";
  if (LATIN.test(text)) return "latin";
  return "";
}

function outsideText(value) {
  return String(value ?? "").replace(/[\(\[][^\)\]]*[\)\]]/g, " ").replace(/\s+/g, " ").trim();
}

export function scriptName(value) {
  const text = String(value ?? "");
  const outside = outsideText(text);
  return scriptFamily(outside) || scriptFamily(text);
}

export function differentScript(left, right) {
  const a = scriptName(left);
  const b = scriptName(right);
  return Boolean(a && b && a !== b);
}

export function latinReadings(value) {
  const text = String(value ?? "");
  const readings = new Set();
  const add = (part) => {
    const cleaned = String(part || "").replace(/\s+/g, " ").trim();
    if (cleaned) readings.add(cleaned);
  };
  const outside = outsideText(text);
  if (LATIN.test(outside)) add(outside);
  for (const match of text.matchAll(/[\(\[]([^\)\]]*)[\)\]]/g)) {
    if (LATIN.test(match[1]) && !hasNonLatinScript(match[1])) add(match[1]);
  }
  if (hasNonLatinScript(text)) add(transliterate(text));
  if (!readings.size) add(text);
  return [...readings];
}

export function consonantSkeletons(value) {
  const skeletons = new Set();
  for (const form of new Set([String(value ?? ""), ...latinReadings(value)])) {
    const skeleton = transliterate(form).toLowerCase().replace(/[^a-z0-9]/g, "").replace(/[aeiou]/g, "");
    if (skeleton.length >= 3) skeletons.add(skeleton);
  }
  return skeletons;
}
