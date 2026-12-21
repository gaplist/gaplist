import test from "node:test";
import assert from "node:assert/strict";
import { formatConfig, stripJsonComments } from "../src/gaplist/lib/jsonc.js";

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
