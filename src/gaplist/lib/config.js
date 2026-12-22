import fs from "node:fs/promises";
import path from "node:path";
import { CONFIG_FILE as CONFIG_PATH, DATA_DIR } from "./paths.js";
import { formatConfig, stripJsonComments } from "./jsonc.js";

export const CONFIG_FILE = CONFIG_PATH;

const KEY_FIELDS = {
  redacted: "redactedApiKey",
  orpheus: "orpheusApiKey",
  dic: "dicSessionCookie",
  discogs: "discogsToken",
  tidalClientId: "tidalClientId",
  tidalClientSecret: "tidalClientSecret",
  qbitUrl: "qbitUrl",
  qbitUser: "qbitUser",
  qbitPassword: "qbitPassword",
};

async function readJson(file) {
  try {
    const parsed = JSON.parse(stripJsonComments(await fs.readFile(file, "utf8")));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (error instanceof SyntaxError) {
      const failure = new Error(`${path.basename(file)} is not valid JSON. Fix the file before continuing.`);
      failure.config = true;
      throw failure;
    }
    throw error;
  }
}

export async function readConfig() {
  const config = await readJson(CONFIG_FILE);

  const keys = {};
  const sources = {};
  for (const [id, field] of Object.entries(KEY_FIELDS)) {
    const raw = String(config[field] ?? "");
    const fromConfig = id === "qbitPassword" ? raw : raw.trim();
    keys[id] = fromConfig;
    sources[id] = fromConfig ? "config/config.json" : null;
  }

  const hiddenLinkServices = Array.isArray(config.hiddenLinkServices)
    ? config.hiddenLinkServices.filter((service) => LINK_SERVICES.includes(service))
    : [...DEFAULT_HIDDEN_LINK_SERVICES];
  // Discogs links need a personal access token, so they stay hidden until one is saved.
  if (!keys.discogs && !hiddenLinkServices.includes("discogs")) hiddenLinkServices.push("discogs");

  return {
    keys,
    sources,
    hiddenLinkServices,
    historyRetention: normalizeHistoryRetention(config.historyRetention),
    setupCompleted: config.setupCompleted === true,
    hideMarkedReleases: config.hideMarkedReleases === true,
  };
}

export const LINK_SERVICES = ["amazon", "deezer", "apple", "tidal", "qobuz", "spotify", "discogs"];
export const DEFAULT_HIDDEN_LINK_SERVICES = ["apple", "amazon", "spotify"];

export const DEFAULT_HISTORY_RETENTION = 100;
export const MAX_HISTORY_RETENTION = 10000;

export function normalizeHistoryRetention(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_HISTORY_RETENTION;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return DEFAULT_HISTORY_RETENTION;
  return Math.min(MAX_HISTORY_RETENTION, Math.round(number));
}

let configWriteQueue = Promise.resolve();

export function updateConfig(change) {
  const write = configWriteQueue.then(async () => {
    const config = await readJson(CONFIG_FILE);
    await change(config);
    await writeJson(CONFIG_FILE, config);
    return config;
  });
  configWriteQueue = write.catch(() => undefined);
  return write;
}

export async function saveHistoryRetention(value) {
  const number = Number(value);
  if (value === "" || value === null || value === undefined || !Number.isFinite(number) || number < 0 || number > MAX_HISTORY_RETENTION) {
    throw new Error("Enter how many runs to keep, from 0 to 10000.");
  }
  const retention = normalizeHistoryRetention(value);
  await updateConfig((config) => {
    config.historyRetention = retention;
  });
  return retention;
}

export async function saveHideMarkedReleases(value) {
  const enabled = value === true;
  await updateConfig((config) => {
    config.hideMarkedReleases = enabled;
  });
  return enabled;
}

export async function saveHiddenLinkServices(services) {
  if (!Array.isArray(services)) throw new Error("Choose which links to show.");
  const hidden = [...new Set(services.filter((service) => LINK_SERVICES.includes(service)))];
  const current = await readConfig();
  if (!current.keys.discogs && !hidden.includes("discogs")) hidden.push("discogs");
  await updateConfig((config) => {
    config.hiddenLinkServices = hidden;
  });
  return hidden;
}

export async function configIsWritable() {
  try {
    const handle = await fs.open(CONFIG_FILE, "r+");
    await handle.close();
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") return false;
  }
  const directory = path.dirname(CONFIG_FILE);
  const probe = path.join(directory, `.gaplist-write-test-${process.pid}`);
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(probe, "");
    await fs.unlink(probe);
    return true;
  } catch {
    await fs.unlink(probe).catch(() => undefined);
    return false;
  }
}

export async function formatStoredConfig() {
  let text;
  try {
    text = await fs.readFile(CONFIG_FILE, "utf8");
  } catch {
    return false;
  }
  const config = await readJson(CONFIG_FILE);
  if (!Object.keys(config).length || !(await configIsWritable())) return false;
  if (text === formatConfig(config)) return false;
  await updateConfig(() => {});
  return true;
}

export async function saveSetupCompleted(completed) {
  await updateConfig((config) => {
    config.setupCompleted = Boolean(completed);
  });
}

export async function initializeSetupState() {
  const raw = await readJson(CONFIG_FILE);
  if ("setupCompleted" in raw) return;
  const config = await readConfig();
  const hasKeys = Boolean(config.keys.redacted || config.keys.orpheus || config.keys.dic || config.keys.discogs || config.keys.tidalClientId);
  let hasHistory = false;
  try {
    hasHistory = (await fs.readdir(path.join(DATA_DIR, "history"))).some((name) => name.endsWith(".json"));
  } catch {
  }
  if (!(await configIsWritable())) return;
  if (hasKeys || hasHistory) await saveSetupCompleted(true);
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const contents = file === CONFIG_FILE ? formatConfig(value) : JSON.stringify(value, null, 2) + "\n";
  const temporary = `${file}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, file);
    await fs.chmod(file, 0o600).catch(() => undefined);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    if (!["EACCES", "EPERM", "EBUSY", "EXDEV", "EROFS"].includes(error.code)) throw error;
    try {
      await fs.writeFile(file, contents, { mode: 0o600 });
      await fs.chmod(file, 0o600).catch(() => undefined);
    } catch (writeError) {
      if (["EACCES", "EPERM", "EROFS"].includes(writeError.code)) {
        throw new Error("The config file is read-only, so the setting was not saved.");
      }
      throw writeError;
    }
  }
}

export async function saveApiKey(trackerId, apiKey) {
  const field = KEY_FIELDS[trackerId];
  if (!field) throw new Error("Unknown tracker.");
  const value = trackerId === "qbitPassword" ? String(apiKey ?? "") : String(apiKey ?? "").trim();
  await updateConfig((config) => {
    const hadDiscogsToken = Boolean(String(config.discogsToken ?? "").trim());
    config[field] = value;
    if (!("redactedApiKey" in config)) config.redactedApiKey = "";
    if (!("orpheusApiKey" in config)) config.orpheusApiKey = "";
    if (trackerId === "discogs") {
      const hidden = Array.isArray(config.hiddenLinkServices)
        ? config.hiddenLinkServices.filter((service) => LINK_SERVICES.includes(service))
        : [...DEFAULT_HIDDEN_LINK_SERVICES];
      if (!value) {
        if (!hidden.includes("discogs")) hidden.push("discogs");
        config.hiddenLinkServices = hidden;
      } else if (!hadDiscogsToken) {
        // Show Discogs links when a token is saved for the first time.
        config.hiddenLinkServices = hidden.filter((service) => service !== "discogs");
      }
    }
  });
}
