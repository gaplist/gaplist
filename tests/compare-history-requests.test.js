import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-compare-history-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.mkdir(process.env.GAPLIST_DATA, { recursive: true });
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({ setupCompleted: true }));

const { savedComparison } = await import("../src/gaplist/lib/compare.js");

const id = "11111111-1111-4111-8111-111111111111";

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("a comparison saved before open requests still loads for an Orpheus destination", async () => {
  const saved = {
    id,
    kind: "compare",
    status: "done",
    message: "Finished.",
    source: "redacted",
    sourceName: "Redacted",
    target: "orpheus",
    targetName: "Orpheus",
    options: { source: "redacted", target: "orpheus", count: 1 },
    checked: 1,
    present: 0,
    results: [
      {
        artist: "Logistics",
        title: "Fear Not",
        year: 2012,
        groupId: 10,
        torrentId: 20,
        media: "CD",
        destination: "missing",
      },
    ],
    unverified: [],
    possibleDuplicates: [],
    startedAt: 1,
    finishedAt: 2,
  };
  const historyDir = path.join(process.env.GAPLIST_DATA, "compare-history");
  await fs.mkdir(historyDir, { recursive: true });
  await fs.writeFile(path.join(historyDir, `${id}.json`), JSON.stringify(saved));

  const loaded = await savedComparison(id);
  assert.equal(loaded.target, "orpheus");
  assert.equal(loaded.results.length, 1);
  assert.equal(loaded.results[0].title, "Fear Not");
  assert.equal(loaded.results[0].openRequests, undefined);
  assert.equal(loaded.error ?? null, null);
});
