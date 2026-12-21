import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.GAPLIST_DATA = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-proxy-"));
process.env.GAPLIST_TRUST_PROXY = "true";

const { clientAddress } = await import("../src/gaplist/lib/auth.js");

test("a trusted proxy supplies the visitor address", () => {
  const req = {
    socket: { remoteAddress: "172.18.0.2" },
    headers: { "x-forwarded-for": "198.51.100.77, 203.0.113.9" },
  };
  assert.equal(clientAddress(req), "203.0.113.9");
});

test("an invalid forwarded address falls back to the connection address", () => {
  const req = {
    socket: { remoteAddress: "172.18.0.2" },
    headers: { "x-forwarded-for": "not-an-address" },
  };
  assert.equal(clientAddress(req), "172.18.0.2");
});

test("a missing forwarded header uses the connection address", () => {
  const req = { socket: { remoteAddress: "::1" }, headers: {} };
  assert.equal(clientAddress(req), "::1");
});
