import fs from "node:fs/promises";
import path from "node:path";
import { readConfig } from "./lib/config.js";
import { GazelleClient, TRACKERS } from "./lib/gazelle.js";
import { formatTrace, parseExplainArgs, replayLookup, stripSecrets } from "./lib/explain.js";

try {
  const options = parseExplainArgs(process.argv.slice(2));
  const config = await readConfig();
  if (!config.keys?.[options.source] || !config.keys?.[options.target]) {
    console.error("Save access for both trackers on the Settings page before running a replay.");
    process.exit(1);
  }

  const sourceClient = new GazelleClient(options.source, config.keys[options.source]);
  const targetClient = new GazelleClient(options.target, config.keys[options.target]);
  const result = await replayLookup({
    sourceClient,
    targetClient,
    torrent: options.torrent,
    group: options.group,
    threshold: options.threshold,
  });
  console.log(formatTrace(result, {
    sourceName: TRACKERS[options.source].name,
    targetName: TRACKERS[options.target].name,
  }));

  if (options.saveFixtures) {
    const file = path.resolve(options.saveFixtures);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const saved = stripSecrets({
      source: options.source,
      target: options.target,
      torrent: options.torrent || result.candidate.torrentId,
      group: options.group || result.candidate.groupId,
      threshold: options.threshold,
      responses: result.fixtures,
    });
    await fs.writeFile(file, `${JSON.stringify(saved, null, 2)}\n`);
    console.log(`Saved ${saved.responses.length} responses to ${file}`);
  }
} catch (error) {
  console.error(error.message || "The replay failed.");
  process.exit(1);
}
