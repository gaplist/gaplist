import { GazelleClient, GazelleError, TRACKERS } from "./gazelle.js";
import { chooseFlacTorrent, loadSourceDetails, sourceGroup } from "./compare.js";
import { lookupAlbum } from "./jobs.js";
import { scoreTraceGroups, stripTraceSecrets } from "./lookup-trace.js";
import { isUncertainCheck } from "./results.js";

export function parseExplainArgs(argv) {
  const options = { source: "", target: "", torrent: "", group: "", threshold: 88, saveFixtures: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      index += 1;
      return value;
    };
    if (arg === "--source") options.source = next();
    else if (arg === "--target") options.target = next();
    else if (arg === "--torrent") options.torrent = next();
    else if (arg === "--group") options.group = next();
    else if (arg === "--threshold") options.threshold = Number(next());
    else if (arg === "--save-fixtures") options.saveFixtures = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!TRACKERS[options.source] || !TRACKERS[options.target]) {
    throw new Error("Use --source and --target with redacted or orpheus.");
  }
  if (options.source === options.target) throw new Error("The source and the destination must be different trackers.");
  if (!options.torrent && !options.group) throw new Error("Give --torrent <id> or --group <id>.");
  if (!Number.isFinite(options.threshold) || options.threshold < 1 || options.threshold > 100) {
    throw new Error("--threshold must be a number from 1 to 100.");
  }
  return options;
}

export function stripSecrets(value) {
  return stripTraceSecrets(value);
}

function groupCount(action, response) {
  if (action === "browse") return Array.isArray(response?.results) ? response.results.length : 0;
  if (action === "artist") return Array.isArray(response?.torrentgroup) ? response.torrentgroup.length : 0;
  if (action === "torrentgroup") return response?.group ? 1 : 0;
  if (action === "torrent") return response?.torrent || response?.group ? 1 : 0;
  return null;
}

export function recordClient(client, searches, fixtures) {
  const request = client.request.bind(client);
  client.request = async (params, signal, options) => {
    try {
      const response = await request(params, signal, options);
      searches.push({
        tracker: client.tracker.id,
        type: params.action,
        params: { ...params },
        groups: groupCount(params.action, response),
      });
      if (fixtures && params.action !== "endpoint") {
        fixtures.push({ tracker: client.tracker.id, params: { ...params }, response: stripSecrets(response) });
      }
      return response;
    } catch (error) {
      if (error.notFound) {
        searches.push({
          tracker: client.tracker.id,
          type: params.action,
          params: { ...params },
          groups: 0,
          notFound: true,
        });
        if (fixtures && params.action !== "endpoint") {
          fixtures.push({ tracker: client.tracker.id, params: { ...params }, notFound: true });
        }
      }
      throw error;
    }
  };
  return client;
}

function namesOf(list) {
  return (Array.isArray(list) ? list : []).map((entry) => entry?.name).filter(Boolean);
}

function displayArtist(group) {
  const music = group?.musicInfo || {};
  const composers = namesOf(music.composers);
  const artists = namesOf(music.artists);
  const conductors = namesOf(music.conductors);
  const withParts = namesOf(music.with);
  const performed = [...artists, ...withParts];
  if (composers.length && performed.length) {
    const under = conductors.length ? ` under ${conductors.join(" and ")}` : "";
    return `${composers.join(" and ")} performed by ${performed.join(" and ")}${under}`;
  }
  if (artists.length) return artists.join(", ");
  if (composers.length) return composers.join(", ");
  return "";
}

async function findBrowseItem(client, groupId, title, signal) {
  const searches = [];
  if (title) searches.push({ groupname: title });
  if (title) searches.push({ searchstr: title });
  for (const search of searches) {
    for (let page = 1; page <= 2; page += 1) {
      const response = await client.request({
        action: "browse",
        ...search,
        format: "FLAC",
        group_results: 1,
        page,
      }, signal);
      const item = (Array.isArray(response?.results) ? response.results : [])
        .find((entry) => String(entry.groupId ?? entry.groupid) === String(groupId));
      if (item) return item;
      if (page >= Number(response?.pages || 1)) break;
    }
  }
  return null;
}

export async function loadCompareCandidate(client, { torrent, group }, signal) {
  let groupId = group;
  let torrentId = torrent;
  let title = "";
  if (torrentId) {
    const response = await client.request({ action: "torrent", id: torrentId }, signal);
    groupId = response?.group?.id ?? response?.torrent?.groupId ?? groupId;
    title = response?.group?.name || "";
    if (!groupId) throw new Error("The source torrent did not include its group.");
  }
  const groupResponse = await client.request({ action: "torrentgroup", id: groupId }, signal);
  title = title || groupResponse?.group?.name || "";
  const browseItem = await findBrowseItem(client, groupId, title, signal);
  const torrents = Array.isArray(groupResponse?.torrents) ? groupResponse.torrents : [];
  const item = browseItem || {
    groupId,
    groupName: title,
    artist: displayArtist(groupResponse?.group),
    groupYear: groupResponse?.group?.year ?? null,
    releaseType: groupResponse?.group?.releaseType ?? null,
    musicInfo: groupResponse?.group?.musicInfo,
    wikiBody: groupResponse?.group?.wikiBody,
    wikiBBcode: groupResponse?.group?.wikiBBcode,
    torrents,
  };
  const choice = torrentId
    ? { torrent: (item.torrents || torrents).find((entry) => String(entry.torrentId ?? entry.id) === String(torrentId)) }
    : chooseFlacTorrent(item.torrents ? item : { ...item, torrents });
  if (!choice.torrent) throw new Error(torrentId ? "That torrent is not in the source group." : "The source group has no FLAC torrent.");
  const candidate = sourceGroup(item, choice.torrent, client.tracker.id);
  return loadSourceDetails(client, candidate, signal);
}

export function albumFromCandidate(candidate) {
  return {
    artist: candidate.artist,
    title: candidate.title,
    year: candidate.year,
    ...(candidate.originalYear ? { originalYear: candidate.originalYear } : {}),
    ...(candidate.editionYear ? { editionYear: candidate.editionYear } : {}),
    releaseType: candidate.releaseType,
    label: candidate.label,
    media: candidate.media,
    catalogueNumber: candidate.catalogueNumber,
    ...(candidate.upc ? { upc: candidate.upc } : {}),
    ...(candidate.contributors?.length ? { contributors: candidate.contributors } : {}),
    ...(candidate.fileNames?.length ? { fileNames: candidate.fileNames } : {}),
    ...(candidate.musicInfo ? { musicInfo: candidate.musicInfo } : {}),
  };
}

export function scoreGroups(album, groups) {
  return scoreTraceGroups(album, groups).slice(0, 3);
}

export function verdictFor(match, album, threshold = 88) {
  const check = {
    status: match?.matched ? "found" : "missing",
    titleScore: match?.titleScore ?? null,
    artistScore: match?.artistScore ?? null,
  };
  if (match?.matched && !isUncertainCheck(check, album, threshold)) return "matched";
  if (match?.review || isUncertainCheck(check, album, threshold)) return "review";
  return "missing";
}

export async function replayLookup({ sourceClient, targetClient, torrent, group, threshold = 88, signal }) {
  const lookupSignal = signal || new AbortController().signal;
  const searches = [];
  const fixtures = [];
  recordClient(sourceClient, searches, fixtures);
  recordClient(targetClient, searches, fixtures);
  const candidate = await loadCompareCandidate(sourceClient, { torrent, group }, lookupSignal);
  const album = albumFromCandidate(candidate);
  const seen = [];
  const browse = targetClient.browse.bind(targetClient);
  targetClient.browse = async (...args) => {
    const groups = await browse(...args);
    seen.push(...groups);
    return groups;
  };
  const artistReleases = targetClient.artistReleases.bind(targetClient);
  targetClient.artistReleases = async (...args) => {
    const releases = await artistReleases(...args);
    seen.push(...(releases.groups || []));
    return releases;
  };
  let match = null;
  let error = null;
  try {
    match = await lookupAlbum(targetClient, album, threshold, lookupSignal);
  } catch (caught) {
    if (caught.name === "AbortError") throw caught;
    error = caught;
  }
  const verdict = error ? "review" : verdictFor(match, album, threshold);
  return {
    candidate,
    album,
    searches,
    seen,
    best: scoreGroups(album, seen),
    match,
    verdict,
    error: error ? error.message : null,
    fixtures,
  };
}

export function formatTrace(result, { sourceName, targetName }) {
  const lines = [];
  const album = result.album;
  lines.push(`Source: ${album.artist} – ${album.title}`);
  lines.push(`Year ${album.year || "unknown"} · ${album.label || "no label"} · ${album.media || "no media"}${album.catalogueNumber ? ` · ${album.catalogueNumber}` : ""}`);
  if (album.contributors?.length) lines.push(`Contributors: ${album.contributors.join(", ")}`);
  lines.push("");
  lines.push("Searches:");
  if (!result.searches.length) lines.push("  none");
  for (const search of result.searches) {
    const params = Object.entries(search.params)
      .filter(([key]) => key !== "action")
      .map(([key, value]) => `${key}=${value}`)
      .join(" ");
    const count = search.groups == null ? "no groups" : `${search.groups} ${search.groups === 1 ? "group" : "groups"}`;
    const tracker = search.tracker === "redacted" ? "Redacted" : search.tracker === "orpheus" ? "Orpheus" : search.tracker;
    lines.push(`  ${tracker} ${search.type}${params ? ` ${params}` : ""} → ${search.notFound ? "not found" : count}`);
  }
  lines.push("");
  lines.push(`Best groups on ${targetName}:`);
  if (!result.best.length) lines.push("  none");
  for (const group of result.best) {
    lines.push(`  ${group.groupId} ${group.artist} – ${group.title} (${group.year || "unknown year"})`);
    const evidence = Array.isArray(group.evidence) && group.evidence.length ? ` · ${group.evidence.join(", ")}` : "";
    lines.push(`    title ${group.titleScore} · artist ${group.artistScore} · same release details ${group.sameReleaseDetails ? "yes" : "no"}${evidence}`);
  }
  lines.push("");
  lines.push(`Verdict: ${result.verdict}`);
  if (result.error) lines.push(`Lookup error: ${result.error}`);
  else if (result.match?.group) {
    lines.push(`Closest: ${result.match.group.groupId} ${result.match.group.title}`);
    lines.push(`Title score ${result.match.titleScore ?? "none"} · artist score ${result.match.artistScore ?? "none"}`);
  }
  lines.push(`Compared with ${sourceName} as the source.`);
  return lines.join("\n");
}

export class FixtureClient extends GazelleClient {
  constructor(trackerId, responses) {
    super(trackerId, "fixture");
    this.responses = responses;
    this.cache = new Map();
  }

  async loadEndpointCosts() {}

  async request(params) {
    const found = this.responses.find((entry) => entry.tracker === this.tracker.id && sameParams(entry.params, params));
    if (found?.notFound) throw new GazelleError(`${this.tracker.name}: not found`, { notFound: true });
    if (found) return structuredClone(found.response);
    throw new Error(`No saved response for ${this.tracker.name} ${params.action} ${JSON.stringify(params)}`);
  }
}

function sameParams(left, right) {
  const keys = new Set([...Object.keys(left || {}), ...Object.keys(right || {})]);
  for (const key of keys) {
    if (String(left?.[key] ?? "") !== String(right?.[key] ?? "")) return false;
  }
  return true;
}
