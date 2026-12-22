import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, test } from "node:test";

const children = [];
const roots = [];

after(async () => {
  for (const child of children) child.kill();
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function startServer(config, password = "") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-nav-"));
  roots.push(root);
  const configFile = path.join(root, "config.json");
  await fs.writeFile(configFile, JSON.stringify({ setupCompleted: true, ...config }));
  const port = 40000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["src/gaplist/server.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      GAPLIST_PASSWORD: password,
      GAPLIST_CONFIG: configFile,
      GAPLIST_DATA: path.join(root, "data"),
    },
    stdio: "ignore",
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return base;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The test server did not start.");
}

function compareLink(html) {
  return html.match(/<a\b[^>]*data-compare-link[^>]*>/)?.[0] || "";
}

function uploadsLink(html) {
  return html.match(/<a\b[^>]*data-uploads-link[^>]*>/)?.[0] || "";
}

function logoutLink(html) {
  return html.match(/<a\b[^>]*data-logout[^>]*>/)?.[0] || "";
}

const pages = ["/", "/compare", "/uploads", "/transcode", "/fillable", "/snipe", "/lists", "/history", "/settings", "/missing-page"];

test("Compare is in the page from the start when Redacted and Orpheus access are saved", async () => {
  const base = await startServer({ redactedApiKey: "test-redacted", orpheusApiKey: "test-orpheus" });
  for (const page of pages) {
    const html = await (await fetch(`${base}${page}`, { headers: { Accept: "text/html" } })).text();
    const link = compareLink(html);
    assert.ok(link, page);
    assert.doesNotMatch(link, /\shidden[\s>]/, page);
    assert.doesNotMatch(uploadsLink(html), /\shidden[\s>]/, page);
    assert.match(logoutLink(html), /\shidden[\s>]/, page);
  }
});

test("Compare stays hidden when tracker access is missing", async () => {
  const base = await startServer({ redactedApiKey: "test-redacted" });
  for (const page of pages) {
    const html = await (await fetch(`${base}${page}`, { headers: { Accept: "text/html" } })).text();
    assert.match(compareLink(html), /\shidden[\s>]/, page);
    assert.doesNotMatch(uploadsLink(html), /\shidden[\s>]/, page);
  }
});

test("Uploads stays hidden when Redacted and Orpheus access are missing", async () => {
  const base = await startServer({});
  for (const page of pages) {
    const html = await (await fetch(`${base}${page}`, { headers: { Accept: "text/html" } })).text();
    assert.match(uploadsLink(html), /\shidden[\s>]/, page);
  }
});

test("Log out is in the page from the start when a password is set", async () => {
  const base = await startServer({}, "test-password");
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const html = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
  assert.ok(logoutLink(html));
  assert.doesNotMatch(logoutLink(html), /\shidden[\s>]/);
});
