import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { assessTranscode, vinylLineage } from "../src/gaplist/lib/transcode.js";

function loadUi() {
  const elements = new Map();
  const sources = [
    { value: "seeding", checked: true },
    { value: "browse", checked: true },
  ];
  function stub(id = "") {
    if (id && elements.has(id)) return elements.get(id);
    const node = {
      id,
      hidden: true,
      _text: "",
      innerHTML: "",
      get textContent() { return this._text; },
      set textContent(value) { this._text = String(value ?? ""); },
      value: id === "transcode-sort" ? "recommended" : "",
      checked: false,
      disabled: false,
      style: {},
      addEventListener() {},
      querySelector(selector) {
        if (String(selector).startsWith("#")) return stub(selector.slice(1));
        return null;
      },
      querySelectorAll(selector) {
        if (selector === 'input[name="source"]' || selector === 'input[name="source"]:checked') {
          return selector.endsWith(":checked") ? sources.filter((item) => item.checked) : sources;
        }
        if (selector === "input, select") return sources;
        return [];
      },
      closest() { return this; },
    };
    if (id) elements.set(id, node);
    return node;
  }
  const context = {
    document: {
      querySelector(selector) {
        if (String(selector).startsWith("#")) return stub(selector.slice(1));
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async () => ({ ok: true, json: async () => ({ scan: null }) }),
    window: {},
    setTimeout,
    clearTimeout,
    Date,
    URL,
  };
  context.window = context;
  const source = fs.readFileSync(new URL("../webui/transcode.js", import.meta.url), "utf8");
  vm.runInNewContext(`${source}
globalThis.__ui = {
  setScan(value) { scan = value; resultsCleared = false; render(); },
};`, context);
  return { ui: context.__ui, elements };
}

function flac(id, extra = {}) {
  return {
    id,
    media: "CD",
    format: "FLAC",
    encoding: "24bit Lossless",
    remasterYear: 2020,
    remasterTitle: "",
    remasterRecordLabel: "Sample",
    remasterCatalogueNumber: "SP-RULE",
    description: "96 kHz",
    filePath: "Album",
    fileList: "01 Track.flac{{{1000}}}",
    seeders: 3,
    ...extra,
  };
}

const group = {
  id: 40,
  name: "Rule Album",
  year: 2020,
  recordLabel: "Sample",
  catalogueNumber: "SP-RULE",
  musicInfo: { artists: [{ name: "Sample Artist" }] },
};

test("rule 2.13.3 excludes an MQA source", () => {
  const torrent = flac(4001, { remasterTitle: "MQA", description: "24-bit 96 kHz" });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, false);
  assert.match(decision.reasons.join(" "), /2\.13\.3/);
  assert.match(decision.reasons.join(" "), /MQA/);
  const tagged = assessTranscode({ ...group, tags: ["mqa"] }, flac(4002), [flac(4002)]);
  assert.equal(tagged.show, false);
});

test("rules 2.11.1.3 and 2.11.2.3 exclude a hybrid source", () => {
  const hybrid = flac(4101, { media: "WEB", description: "Hybrid WEB release. 96 kHz" });
  const hybridDecision = assessTranscode(group, hybrid, [hybrid]);
  assert.equal(hybridDecision.show, false);
  assert.match(hybridDecision.reasons.join(" "), /Hybrid source: the 16-bit tracks can't be changed, and a straight transcode would change them/);
  assert.match(hybridDecision.reasons.join(" "), /2\.11\.1\.3/);
  const mixedTracks = flac(4102, { description: "Some tracks are 16-bit. 96 kHz" });
  assert.equal(assessTranscode(group, mixedTracks, [mixedTracks]).show, false);
  const mixedRates = flac(4103, { description: "Tracks 1-4 are 44.1 kHz, tracks 5-8 are 96 kHz" });
  assert.equal(assessTranscode(group, mixedRates, [mixedRates]).show, false);
});

test("rule 2.11.2.6.1 treats 44.1 and 48 kHz 16-bit FLACs as one tier", () => {
  const twentyFour = flac(4201, { description: "96 kHz" });
  const sixteen = flac(4202, { encoding: "Lossless", description: "16-bit 44.1 kHz" });
  const decision = assessTranscode(group, twentyFour, [twentyFour, sixteen]);
  assert.equal(decision.show, false);
  assert.match(decision.reasons.join(" "), /already has a 16-bit FLAC/);
  assert.match(decision.reasons.join(" "), /2\.11\.2\.6\.1/);
  const otherRate = flac(4203, { description: "88.2 kHz" });
  const fortyEight = flac(4204, { encoding: "Lossless", description: "16-bit 48 kHz" });
  assert.equal(assessTranscode(group, otherRate, [otherRate, fortyEight]).show, false);
});

test("rule 2.2.8 excludes a source with no seeders", () => {
  const torrent = flac(4301, { seeders: 0 });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, false);
  assert.match(decision.reasons.join(" "), /No seeders, can't be downloaded/);
  assert.match(decision.reasons.join(" "), /2\.2\.8/);
  const seeded = flac(4302, { seeders: 2 });
  assert.equal(assessTranscode(group, seeded, [seeded]).show, true);
});

test("rule 2.5.6 warns on vinyl and keeps the first 300 lineage characters", () => {
  const lineage = `Vinyl rip lineage. ${"A".repeat(320)}`;
  const torrent = flac(4401, { media: "Vinyl", description: lineage });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, true);
  assert.equal(decision.editionNotes.includes("Rule 2.5.6: copy the rip lineage into your description"), true);
  assert.equal(decision.lineage.length, 300);
  assert.equal(vinylLineage(lineage).length, 300);
  const { ui, elements } = loadUi();
  ui.setScan({
    status: "done",
    checked: 1,
    total: 1,
    opportunities: [{
      torrentId: 4401,
      artist: "Sample Artist",
      title: "Rule Album",
      media: "Vinyl",
      warnings: ["Rule 2.5.6: copy the rip lineage into your description"],
      lineage: decision.lineage,
      openRequests: [],
      url: "https://redacted.sh/torrents.php?id=40&torrentid=4401",
    }],
    excluded: [],
    skipped: [],
  });
  const html = elements.get("transcode-items").innerHTML;
  assert.match(html, /Lineage/);
  assert.match(html, /Rule 2\.5\.6: copy the rip lineage into your description/);
  assert.match(html, new RegExp(decision.lineage.slice(0, 20)));
});

test("rules 2.7.3 and 2.11.3.1 warn on multichannel sources", () => {
  const torrent = flac(4501, { remasterTitle: "5.1 Surround", description: "96 kHz 5.1" });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, true);
  assert.equal(decision.editionNotes.includes("Rule 2.7.3 / 2.11.3.1: keep every channel; no downmix."), true);
});

test("rule 2.11.2.5 warns on DVD and Blu-ray sources", () => {
  const dvd = flac(4601, { media: "DVD" });
  const bluray = flac(4602, { media: "Blu-ray" });
  assert.equal(assessTranscode(group, dvd, [dvd]).editionNotes.includes("Rule 2.11.2.5: a direct 16-bit rip from the disc can trump a downsampled 16-bit."), true);
  assert.equal(assessTranscode(group, bluray, [bluray]).show, true);
});

test("rule 2.1.22 warns that an Unknown Release stays unknown", () => {
  const torrent = flac(4701, { remasterTitle: "Unknown Release" });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, true);
  assert.equal(decision.editionNotes.includes("Rule 2.1.22: the 16-bit will also be an Unknown Release."), true);
});

test("vinyl side numbering warns that caesura verify may refuse the files", () => {
  const torrent = flac(4901, {
    media: "Vinyl",
    fileList: "A1 First.flac{{{1000}}}|||B2 Second.flac{{{1000}}}",
  });
  const decision = assessTranscode(group, torrent, [torrent]);
  assert.equal(decision.show, true);
  assert.equal(decision.editionNotes.includes("Vinyl side numbering (A1, B1...): caesura's verify refuses these unless the files have a DISCNUMBER tag, so this one may fail in caesura."), true);
  const numbered = flac(4902, { fileList: "01 First.flac{{{1000}}}|||02 Second.flac{{{1000}}}" });
  assert.equal(assessTranscode(group, numbered, [numbered]).editionNotes.some((note) => /Vinyl side numbering/.test(note)), false);
});

test("rule 2.11.2.6.3 notes that a 24/44.1 or 24/48 WEB transcode stays at the same rate", () => {
  const web = flac(4801, { media: "WEB", description: "24-bit 44.1 kHz" });
  const decision = assessTranscode(group, web, [web]);
  assert.equal(decision.show, true);
  assert.equal(decision.editionNotes.includes("Rule 2.11.2.6.3: the 16-bit stays at 44.1 kHz."), true);
  const fortyEight = flac(4802, { media: "WEB", description: "24-bit 48 kHz" });
  assert.equal(assessTranscode(group, fortyEight, [fortyEight]).editionNotes.includes("Rule 2.11.2.6.3: the 16-bit stays at 48 kHz."), true);
  const cd = flac(4803, { media: "CD", description: "24-bit 44.1 kHz" });
  assert.equal(assessTranscode(group, cd, [cd]).editionNotes.includes("The 16-bit stays at 44.1 kHz."), false);
});
