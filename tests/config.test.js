import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatConfig, stripJsonComments } from "../src/gaplist/lib/jsonc.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-config-"));
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, "{}\n");
const { readConfig, saveApiKey } = await import("../src/gaplist/lib/config.js");

test("reads config files that contain comments, trailing commas, and a byte order mark", () => {
  const text = `\uFEFF{
    // Trackers
    "redactedApiKey": "https://example.com/a//b",
    /* block
       comment */
    "hiddenLinkServices": ["spotify",],
    "historyRetention": 100,
  }`;
  assert.deepEqual(JSON.parse(stripJsonComments(text)), {
    redactedApiKey: "https://example.com/a//b",
    hiddenLinkServices: ["spotify"],
    historyRetention: 100,
  });
});

test("writes config files with comments that can be read again", () => {
  const config = {
    redactedApiKey: "enc:v1:abc",
    orpheusApiKey: "",
    discogsToken: "",
    tidalClientId: "",
    tidalClientSecret: "",
    hiddenLinkServices: ["amazon"],
    historyRetention: 50,
    custom: "kept",
  };
  const text = formatConfig(config);
  assert.match(text, /\* Trackers/);
  assert.match(text, /\* Release link sources/);
  assert.match(text, /\* History/);
  assert.deepEqual(JSON.parse(stripJsonComments(text)), config);
});

test("a qBittorrent password keeps leading and trailing spaces", async () => {
  await saveApiKey("qbitUrl", " http://127.0.0.1:8080 ");
  await saveApiKey("qbitUser", " gaplist ");
  await saveApiKey("qbitPassword", "  secret  ");
  const config = await readConfig();
  assert.equal(config.keys.qbitUrl, "http://127.0.0.1:8080");
  assert.equal(config.keys.qbitUser, "gaplist");
  assert.equal(config.keys.qbitPassword, "  secret  ");
});
