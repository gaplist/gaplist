import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaplist-uploads-"));
process.env.GAPLIST_DATA = path.join(root, "data");
process.env.GAPLIST_CONFIG = path.join(root, "config.json");
await fs.writeFile(process.env.GAPLIST_CONFIG, JSON.stringify({
  setupCompleted: true,
  redactedApiKey: "fixture-redacted",
}));

const {
  startUploadAudit,
  latestUploadAudit,
  getUploadAudit,
  waitForUploadAudit,
  cancelUploadAudit,
  resumeUploadAudit,
  resetUploadAuditState,
  inGroupDuplicates,
} = await import("../src/gaplist/lib/upload-audit.js");
const { FixtureClient } = await import("../src/gaplist/lib/explain.js");
const { GazelleError } = await import("../src/gaplist/lib/gazelle.js");

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "uploads");
const lookupDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "lookup");
const READ_ACTIONS = new Set(["index", "user_torrents", "torrentgroup", "browse", "artist", "endpoint"]);
const LOOKUP_CASES = [
  { file: "ravel-flute-album.json", groupId: 1493225, otherGroupIds: [2634590, 2937834], evidence: "same label and year" },
  { file: "schubert-symphonies.json", groupId: 344492, otherGroupIds: [1508652], evidence: "same label and year" },
  { file: "amen-hayr-surb.json", groupId: 605334, otherGroupIds: [882245], evidence: "same label and year" },
  { file: "fools-gold-loosies.json", groupId: 73673, otherGroupIds: [358711], evidence: "same label and year" },
  { file: "dead-and-company-kia-forum.json", groupId: 1329597, otherGroupIds: [2386856, 2937758], evidence: "same live date" },
  { file: "romeo-and-juliet-ballet.json", groupId: 494292, otherGroupIds: [783186], evidence: "same label and year" },
  { file: "prokofiev-piano-sonatas.json", groupId: 267249, otherGroupIds: [883367], evidence: "same catalogue number" },
  { file: "a-way-of-making-ghosts.json", groupId: 927619, otherGroupIds: [1843155, 2937843], evidence: "same label and year" },
];

class AuditFixtureClient extends FixtureClient {
  constructor(trackerId, responses) {
    super(trackerId, responses.map((entry) => ({ tracker: trackerId, ...entry })));
    this.calls = [];
    this.holdGroup = null;
    this.releaseHold = null;
  }

  async request(params, signal) {
    this.calls.push({ ...params });
    if (!READ_ACTIONS.has(params.action)) throw new Error(`Unexpected write action ${params.action}`);
    if (this.holdGroup && params.action === "torrentgroup" && String(params.id) === String(this.holdGroup)) {
      await new Promise((resolve, reject) => {
        this.releaseHold = resolve;
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("Upload check stopped."), { name: "AbortError" })), { once: true });
      });
    }
    try {
      return await super.request(params);
    } catch (error) {
      if (!/No saved response/.test(error.message || "")) throw error;
      if (params.action === "artist") throw new GazelleError("Redacted: not found", { notFound: true });
      if (params.action === "browse") return { results: [], pages: 1 };
      throw error;
    }
  }
}

async function loadFixture() {
  return JSON.parse(await fs.readFile(path.join(fixtureDir, "duplicates.json"), "utf8"));
}

async function loadLookupFixtures() {
  const fixtures = [];
  for (const entry of LOOKUP_CASES) {
    fixtures.push(JSON.parse(await fs.readFile(path.join(lookupDir, entry.file), "utf8")));
  }
  return fixtures;
}

function sourceGroupResponse(fixture) {
  return fixture.responses.find((entry) => (
    entry.tracker === fixture.source
    && entry.params.action === "torrentgroup"
    && String(entry.params.id) === String(fixture.group)
  ));
}

function buildLookupUploadResponses(fixtures, extraUploads = []) {
  const uploads = [];
  const responses = [
    { params: { action: "index" }, response: { id: 9, username: "uploader" } },
  ];
  for (const fixture of fixtures) {
    const groupResponse = sourceGroupResponse(fixture);
    const torrent = (groupResponse?.response?.torrents || []).find((entry) => String(entry.id) === String(fixture.torrent));
    uploads.push({
      groupId: Number(fixture.group),
      torrentId: Number(fixture.torrent),
      name: groupResponse?.response?.group?.name,
      artistName: torrent?.username || "",
    });
    responses.push({
      params: { action: "torrentgroup", id: Number(fixture.group) },
      response: groupResponse.response,
    });
    for (const entry of fixture.responses) {
      if (entry.tracker !== fixture.target) continue;
      if (entry.params.action === "torrent" || entry.params.action === "torrentgroup") continue;
      responses.push({ params: entry.params, response: entry.response, notFound: entry.notFound });
    }
  }
  uploads.push(...extraUploads);
  responses.push({
    params: { action: "user_torrents", id: 9, userid: 9, type: "uploaded", limit: 500, offset: 0 },
    response: { uploaded: uploads, total: uploads.length },
  });
  return responses;
}

async function waitFor(check, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The upload check did not reach the expected state.");
}

async function finished(id, timeout = 8000) {
  const job = await Promise.race([
    waitForUploadAudit(id),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("The upload check did not reach the expected state.")), timeout);
    }),
  ]);
  if (!job || ["running", "queued"].includes(job.status)) {
    throw new Error("The upload check did not reach the expected state.");
  }
  return job;
}

test.after(async () => {
  resetUploadAuditState();
  await fs.rm(root, { recursive: true, force: true });
});

test("in-group duplicates need the same media, encoding, edition year, and label", () => {
  const group = { year: 2018, recordLabel: "Twin Records" };
  const torrents = [
    { id: 1, format: "FLAC", encoding: "Lossless", media: "CD", remasterYear: 2018, remasterRecordLabel: "Twin Records" },
    { id: 2, format: "FLAC", encoding: "Lossless", media: "CD", remasterYear: 2018, remasterRecordLabel: "Twin Records" },
    { id: 3, format: "FLAC", encoding: "24bit Lossless", media: "CD", remasterYear: 2018, remasterRecordLabel: "Twin Records" },
  ];
  const findings = inGroupDuplicates(group, torrents, [1]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].other.id, 2);
});

test("upload checks page uploads by 500 and only use read actions", async () => {
  resetUploadAuditState();
  const uploads = Array.from({ length: 501 }, (_, index) => ({
    groupId: 1000 + index,
    torrentId: 2000 + index,
    name: `Release ${index}`,
    artistName: "Pager",
  }));
  const responses = [
    { params: { action: "index" }, response: { id: 9 } },
    {
      params: { action: "user_torrents", id: 9, userid: 9, type: "uploaded", limit: 500, offset: 0 },
      response: { uploaded: uploads.slice(0, 500), total: 501 },
    },
    {
      params: { action: "user_torrents", id: 9, userid: 9, type: "uploaded", limit: 500, offset: 500 },
      response: { uploaded: uploads.slice(500), total: 501 },
    },
    ...uploads.map((upload) => ({
      params: { action: "torrentgroup", id: upload.groupId },
      response: {
        group: { id: upload.groupId, name: upload.name, year: 2001, musicInfo: { artists: [{ name: "Pager" }] } },
        torrents: [{ id: upload.torrentId, format: "MP3", encoding: "320", media: "WEB" }],
      },
    })),
  ];
  const client = new AuditFixtureClient("redacted", responses);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upload checks must not use the network.");
  };
  try {
    const started = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: client } });
    const job = await finished(started.id);
    assert.equal(job.status, "done");
    assert.equal(job.listed, 501);
    assert.equal(client.calls.filter((call) => call.action === "user_torrents").length, 2);
    assert.equal(client.calls.filter((call) => call.action === "user_torrents")[1].offset, 500);
    assert.equal(client.calls.every((call) => READ_ACTIONS.has(call.action)), true);
    assert.equal(client.calls.some((call) => /report|delete|edit|upload/.test(call.action)), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload checks flag other-group and in-group duplicates from fixtures", async () => {
  resetUploadAuditState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
  const fixture = await loadFixture();
  const client = new AuditFixtureClient(fixture.tracker, fixture.responses);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upload checks must not use the network.");
  };
  try {
    const started = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: client } });
    const job = await finished(started.id);
    assert.equal(job.status, "done");
    const other = job.findings.filter((item) => item.kind === "other-group");
    const ingroup = job.findings.filter((item) => item.kind === "in-group");
    assert.equal(other.some((item) => item.groupId === 101 && item.otherGroupId === 201), true);
    assert.match(other.find((item) => item.groupId === 101).otherUrl, /id=201/);
    assert.equal(other.some((item) => item.groupId === 104 && item.otherGroupId === 204), true);
    assert.equal(other.find((item) => item.groupId === 104).evidence.includes("same catalogue number"), true);
    assert.equal(ingroup.length, 1);
    assert.equal(ingroup[0].torrentId, 1002);
    assert.equal(ingroup[0].otherTorrentId, 1003);
    assert.equal(job.findings.some((item) => item.groupId === 103), false);
    assert.equal(client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "101"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload checks flag the eight missed lookup cases as the user's own uploads", async () => {
  resetUploadAuditState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
  const fixtures = await loadLookupFixtures();
  const client = new AuditFixtureClient("redacted", buildLookupUploadResponses(fixtures));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upload checks must not use the network.");
  };
  try {
    const started = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: client } });
    const job = await finished(started.id, 180000);
    assert.equal(job.status, "done");
    assert.equal(job.checked, 8);
    for (const entry of LOOKUP_CASES) {
      const finding = job.findings.find((item) => item.kind === "other-group" && Number(item.groupId) === entry.groupId);
      assert.ok(finding, `case group ${entry.groupId} was not flagged`);
      assert.equal(entry.otherGroupIds.includes(Number(finding.otherGroupId)), true, `case group ${entry.groupId} matched ${finding.otherGroupId}`);
      assert.equal(finding.evidence.includes(entry.evidence), true, `case group ${entry.groupId} evidence ${JSON.stringify(finding.evidence)}`);
    }

    const extra = {
      groupId: 900001,
      torrentId: 900002,
      name: "Brand New Upload",
      artistName: "New Artist",
    };
    const secondResponses = buildLookupUploadResponses(fixtures, [extra]);
    secondResponses.push({
      params: { action: "torrentgroup", id: 900001 },
      response: {
        group: { id: 900001, name: "Brand New Upload", year: 2026, musicInfo: { artists: [{ name: "New Artist" }] } },
        torrents: [{ id: 900002, format: "FLAC", encoding: "Lossless", media: "WEB", remasterYear: 2026, remasterRecordLabel: "New Label" }],
      },
    });
    const second = new AuditFixtureClient("redacted", secondResponses);
    const again = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: second } });
    const secondJob = await finished(again.id, 30000);
    assert.equal(secondJob.status, "done");
    assert.equal(secondJob.checked, 1);
    assert.equal(secondJob.skippedCached, 8);
    assert.deepEqual(second.calls.filter((call) => call.action === "torrentgroup").map((call) => Number(call.id)), [900001]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("later upload checks skip groups already cached", async () => {
  resetUploadAuditState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
  const fixture = await loadFixture();
  const first = new AuditFixtureClient(fixture.tracker, fixture.responses);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upload checks must not use the network.");
  };
  try {
    const started = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: first } });
    await finished(started.id);
    const second = new AuditFixtureClient(fixture.tracker, fixture.responses);
    const again = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: second } });
    const job = await finished(again.id);
    assert.equal(job.status, "done");
    assert.equal(job.skippedCached, 4);
    assert.equal(job.checked, 0);
    assert.equal(second.calls.some((call) => call.action === "torrentgroup"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload checks can cancel and resume", async () => {
  resetUploadAuditState();
  await fs.rm(process.env.GAPLIST_DATA, { recursive: true, force: true });
  const fixture = await loadFixture();
  const client = new AuditFixtureClient(fixture.tracker, fixture.responses);
  client.holdGroup = 102;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upload checks must not use the network.");
  };
  try {
    const started = await startUploadAudit({ trackers: ["redacted"] }, { clients: { redacted: client } });
    await waitFor(async () => {
      const job = await getUploadAudit(started.id);
      return job?.checked >= 1 && client.holdGroup === 102 && client.calls.some((call) => call.action === "torrentgroup" && String(call.id) === "102");
    });
    cancelUploadAudit(started.id);
    const stopped = await finished(started.id);
    assert.equal(stopped.status, "cancelled");
    assert.equal(stopped.checked, 1);
    client.holdGroup = null;
    client.releaseHold?.();
    const resumed = await resumeUploadAudit(started.id, { clients: { redacted: client } });
    const job = await finished(resumed.id);
    assert.equal(job.status, "done");
    assert.equal(job.checked, 4);
    assert.equal((await latestUploadAudit()).id, started.id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
