import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const WEBUI_DIR = path.join(ROOT, "webui");
export const DATA_DIR = process.env.GAPLIST_DATA
  ? path.resolve(process.env.GAPLIST_DATA)
  : path.join(ROOT, "data");
export const CONFIG_FILE = process.env.GAPLIST_CONFIG
  ? path.resolve(process.env.GAPLIST_CONFIG)
  : path.join(ROOT, "config", "config.json");
