import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-host-"));
const port = 39000 + Math.floor(Math.random() * 1000);
let child;

function request(host, { method = "GET", pathname = "/healthz", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: { Host: host, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  child = spawn(process.execPath, ["src/gaplist/server.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      GAPLIST_PASSWORD: "",
      GAPLIST_CONFIG: path.join(root, "config.json"),
      GAPLIST_DATA: path.join(root, "data"),
      GAPLIST_ALLOWED_HOSTS: "gaplist.example.com, Media.Example.NET:8443",
    },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      if ((await request(`127.0.0.1:${port}`)) === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The test server did not start.");
});

after(() => {
  child?.kill();
});

test("local names and addresses are allowed", async () => {
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "192.168.50.3:3847", `${os.hostname()}:${port}`]) {
    assert.equal(await request(host), 200, host);
  }
});

test("names listed in GAPLIST_ALLOWED_HOSTS are allowed", async () => {
  assert.equal(await request("gaplist.example.com"), 200);
  assert.equal(await request("media.example.net:8443"), 200);
});

test("other host names are refused", async () => {
  for (const host of ["attacker.example", "attacker.example:3847", "localhost.attacker.example", "gaplist.example.com.attacker.example"]) {
    assert.equal(await request(host), 403, host);
  }
});

test("a refused host name cannot reach the torrent download", async () => {
  const status = await request("attacker.example", {
    method: "POST",
    pathname: "/api/compare/00000000-0000-0000-0000-000000000000/torrents",
    headers: { Origin: "http://attacker.example", "Content-Type": "application/json" },
  });
  assert.equal(status, 403);
});
