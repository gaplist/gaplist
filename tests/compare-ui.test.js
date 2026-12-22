import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { compareListItem } from "../src/gaplist/lib/lists.js";

const elements = new Map();

function stub(id = "") {
  if (id && elements.has(id)) return elements.get(id);
  const node = {
    id,
    hidden: true,
    _text: "",
    innerHTML: "",
    get textContent() { return this._text; },
    set textContent(value) { this._text = String(value ?? ""); },
    value: id === "compare-sort" ? "default" : "",
    checked: false,
    disabled: false,
    className: "",
    open: false,
    title: "",
    tabIndex: 0,
    style: {},
    options: [],
    content: {
      querySelectorAll() {
        return [
          { value: "orpheus", textContent: "Orpheus" },
          { value: "redacted", textContent: "Redacted" },
        ];
      },
    },
    classList: {
      toggle() {},
      add() {},
      contains() { return false; },
      remove() {},
    },
    setAttribute() {},
    getAttribute() { return ""; },
    removeAttribute() {},
    addEventListener() {},
    querySelector(selector) {
      if (selector === "summary") return stub(`${id}-summary`);
      if (String(selector).startsWith("#")) return stub(selector.slice(1));
      return null;
    },
    querySelectorAll() { return []; },
    replaceChildren(...nodes) { this.options = nodes; },
    append() {},
    remove() {},
    closest() { return this; },
    click() {},
  };
  if (id) elements.set(id, node);
  return node;
}

const documentStub = {
  addEventListener() {},
  querySelector(selector) {
    if (String(selector).startsWith("#")) return stub(selector.slice(1));
    if (selector === ".brand-subtitle") return stub("brand-subtitle");
    return null;
  },
  querySelectorAll() { return []; },
  body: stub("body"),
  documentElement: { clientWidth: 1200 },
};

const context = {
  document: documentStub,
  location: { search: "", assign() {}, replace() {} },
  navigator: { clipboard: { async writeText() {} } },
  addEventListener() {},
  fetch: async () => { throw new Error("offline"); },
  URLSearchParams,
  URL,
  Option: class Option {
    constructor(label, value) {
      this.textContent = label;
      this.value = value;
    }
  },
  lookupTraceHtml() { return ""; },
  rememberLookupTraces() {},
  showMessage: async () => {},
  askConfirm: async () => false,
  askChoice: async () => null,
  askText: async () => null,
  setTimeout,
  clearTimeout,
  console,
};
context.window = context;
context.globalThis = context;
context.window.addEventListener = () => {};

vm.runInNewContext(
  `${fs.readFileSync(new URL("../webui/compare.js", import.meta.url), "utf8")}
globalThis.__compareUi = { render, compareCsv, setComparison(value) { comparison = value; } };`,
  context,
);

const ui = context.__compareUi;

function renderComparison(value) {
  ui.setComparison(value);
  ui.render();
}

test("add-format results render in their own section with the curry command", () => {
  renderComparison({
    id: "comparison",
    status: "done",
    source: "orpheus",
    sourceName: "Orpheus",
    target: "redacted",
    targetName: "Redacted",
    checked: 2,
    options: { count: 2, source: "orpheus", target: "redacted" },
    results: [
      {
        artist: "Missing Artist",
        title: "Missing Album",
        year: 2018,
        torrentId: 10,
        groupId: 1,
        destination: "missing",
        sourceUrl: "https://orpheus.network/torrents.php?id=1",
      },
      {
        artist: "Lossy Artist",
        title: "No Flac Album",
        year: 2011,
        torrentId: 11,
        groupId: 2,
        destination: "missing-flac",
        targetFormats: ["MP3"],
        targetUrl: "https://redacted.sh/torrents.php?id=2",
        sourceUrl: "https://orpheus.network/torrents.php?id=2",
      },
      {
        artist: "Sample Artist",
        title: "Same Title",
        year: 2014,
        media: "WEB",
        torrentId: 77,
        groupId: 3,
        destination: "add-format",
        targetGroupId: 77,
        targetTitle: "Same Title",
        targetUrl: "https://redacted.sh/torrents.php?id=77",
        targetEditions: ["CD / FLAC / 2014 Eremite Records MTE-61"],
        sourceUrl: "https://orpheus.network/torrents.php?torrentid=77",
      },
    ],
    unverified: [{
      artist: "Example Artist",
      title: "An Entirely Different Title",
      year: 2014,
      torrentId: 61,
      groupId: 4,
      targetGroupId: 61,
      targetUrl: "https://redacted.sh/torrents.php?id=61",
      reason: "Redacted has this release by the same artist and label in CD. If it is the same album, upload it with Add Format into group 61, not as a new group.",
      sourceUrl: "https://orpheus.network/torrents.php?torrentid=61",
    }],
    possibleDuplicates: [],
    hidden: [],
  });

  const missing = stub("compare-items").innerHTML;
  const added = stub("compare-add-format-items").innerHTML;
  const unverified = stub("compare-unverified-items").innerHTML;
  assert.equal(stub("compare-add-format").hidden, false);
  assert.equal(stub("compare-add-format-count").textContent, "1");
  assert.match(missing, /Missing Album/);
  assert.match(missing, /No Flac Album/);
  assert.match(missing, /without FLAC/);
  assert.doesNotMatch(missing, /Copy Add Format command/);
  assert.match(added, /Sample Artist/);
  assert.match(added, /Same Title/);
  assert.match(added, /https:\/\/redacted\.sh\/torrents\.php\?id=77/);
  assert.match(added, /CD \/ FLAC \/ 2014 Eremite Records MTE-61/);
  assert.match(added, /curry 77 --group 77/);
  assert.match(added, /Copy Add Format command/);
  assert.doesNotMatch(added, /release-checkbox/);
  assert.doesNotMatch(added, /Download torrent/);
  assert.match(unverified, /If same album: Add Format command/);
  assert.match(unverified, /curry 61 --group 61/);
  assert.doesNotMatch(unverified, /release-checkbox/);
  assert.doesNotMatch(unverified, /Download torrent/);

  renderComparison({
    id: "comparison",
    status: "done",
    source: "redacted",
    sourceName: "Redacted",
    target: "orpheus",
    targetName: "Orpheus",
    checked: 1,
    options: { count: 1, source: "redacted", target: "orpheus" },
    results: [{
      artist: "Sample Artist",
      title: "Same Title",
      torrentId: 88,
      groupId: 8,
      destination: "add-format",
      targetGroupId: 90,
      targetEditions: ["WEB / FLAC / 2014 Label CAT-1"],
      sourceUrl: "https://redacted.sh/torrents.php?id=8",
    }],
    unverified: [],
    possibleDuplicates: [],
    hidden: [],
  });
  assert.match(stub("compare-add-format-items").innerHTML, /curry 88 red ops --group 90/);
  const exported = ui.compareCsv([{
    artist: "Sample Artist",
    title: "Same Title",
    torrentId: 88,
    destination: "add-format",
    targetGroupId: 90,
    targetEditions: ["WEB / FLAC / 2014 Label CAT-1"],
  }]);
  assert.match(exported, /Destination,Target group ID,Target editions/);
  assert.match(exported, /add-format,90,WEB \/ FLAC \/ 2014 Label CAT-1/);
});

test("a compare list item keeps the Add Format group and editions", () => {
  const saved = compareListItem({
    artist: "Sample Artist",
    title: "Same Title",
    torrentId: 77,
    groupId: 3,
    destination: "add-format",
    targetGroupId: 77,
    targetEditions: ["CD / FLAC / 2014 Eremite Records MTE-61"],
    targetUrl: "https://redacted.sh/torrents.php?id=77",
  }, { id: "comparison", source: "orpheus", target: "redacted", sourceName: "Orpheus", targetName: "Redacted" });
  assert.equal(saved.destination, "add-format");
  assert.equal(saved.targetGroupId, 77);
  assert.deepEqual(saved.targetEditions, ["CD / FLAC / 2014 Eremite Records MTE-61"]);
});
