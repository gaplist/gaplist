import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-auth-"));
process.env.GAPLIST_DATA = dataDir;
process.env.GAPLIST_PASSWORD = "test-password";

const auth = await import("../src/gaplist/lib/auth.js");

test("session checks reuse the password binding", async () => {
  const cookie = (await auth.sessionCookie({ headers: {}, socket: {} })).split(";")[0];
  const req = { headers: { cookie } };
  assert.equal(await auth.sessionValid(req), true);

  const original = crypto.scryptSync;
  let calls = 0;
  crypto.scryptSync = (...args) => {
    calls += 1;
    return original(...args);
  };
  try {
    for (let i = 0; i < 20; i += 1) {
      assert.equal(await auth.sessionValid(req), true);
    }
  } finally {
    crypto.scryptSync = original;
  }
  assert.equal(calls, 0);
});

test("session signatures stay compatible with the earlier password binding", async () => {
  const secret = (await fs.readFile(path.join(dataDir, "session-secret"), "utf8")).trim();
  const cookie = (await auth.sessionCookie({ headers: {}, socket: {} })).split(";")[0].split("=")[1];
  const [expires, id, generation, signature] = cookie.split(".");
  const binding = crypto.scryptSync("test-password", secret, 32).toString("hex");
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${expires}:${id}:${generation}:${binding}`)
    .digest("hex");
  assert.equal(signature, expected);
});

test("forwarded addresses are ignored unless the proxy is trusted", () => {
  const req = {
    socket: { remoteAddress: "::ffff:172.18.0.2" },
    headers: { "x-forwarded-for": "203.0.113.9" },
  };
  assert.equal(auth.clientAddress(req), "172.18.0.2");
});

test("login failures lock only the address that failed", () => {
  for (let i = 0; i < 5; i += 1) auth.recordLoginFailure("198.51.100.4");
  assert.equal(auth.loginBlocked("198.51.100.4"), true);
  assert.equal(auth.loginBlocked("198.51.100.5"), false);
  auth.clearLoginFailures("198.51.100.4");
  assert.equal(auth.loginBlocked("198.51.100.4"), false);
});
