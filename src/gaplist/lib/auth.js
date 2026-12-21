import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { DATA_DIR } from "./paths.js";

export const WEB_PASSWORD = process.env.GAPLIST_PASSWORD || "";
const TRUST_PROXY = ["1", "true", "yes"].includes(String(process.env.GAPLIST_TRUST_PROXY || "").trim().toLowerCase());
export const SESSION_COOKIE = "gaplist_session";
const SESSION_DAYS = 30;
const SECRET_FILE = path.join(DATA_DIR, "session-secret");
const SESSION_STATE_FILE = path.join(DATA_DIR, "session-state.json");

let secretPromise = null;
let generationPromise = null;
const failures = new Map();

function sessionGeneration() {
  if (!generationPromise) {
    generationPromise = fs
      .readFile(SESSION_STATE_FILE, "utf8")
      .then((text) => {
        const value = Number(JSON.parse(text).generation);
        return Number.isSafeInteger(value) && value >= 0 ? value : 0;
      })
      .catch(() => 0);
  }
  return generationPromise;
}

export async function revokeSessions() {
  const generation = (await sessionGeneration()) + 1;
  generationPromise = Promise.resolve(generation);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SESSION_STATE_FILE, JSON.stringify({ generation }) + "\n", { mode: 0o600 });
}

function sessionSecret() {
  if (!secretPromise) {
    secretPromise = (async () => {
      try {
        const saved = (await fs.readFile(SECRET_FILE, "utf8")).trim();
        if (saved.length >= 32) return saved;
      } catch {}
      const secret = crypto.randomBytes(32).toString("hex");
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(SECRET_FILE, secret, { mode: 0o600 });
      return secret;
    })();
  }
  return secretPromise;
}

function equal(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

let passwordBinding = null;
let passwordBindingSecret = null;

function passwordBindingKey(secret) {
  if (passwordBinding === null || passwordBindingSecret !== secret) {
    passwordBinding = crypto.scryptSync(WEB_PASSWORD, secret, 32).toString("hex");
    passwordBindingSecret = secret;
  }
  return passwordBinding;
}

async function sign(expires, id, generation) {
  const secret = await sessionSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(`${expires}:${id}:${generation}:${passwordBindingKey(secret)}`)
    .digest("hex");
}

export function passwordEnabled() {
  return WEB_PASSWORD.length > 0;
}

export function passwordMatches(value) {
  const salt = crypto.randomBytes(16);
  const expected = crypto.scryptSync(WEB_PASSWORD, salt, 32);
  const given = crypto.scryptSync(String(value ?? ""), salt, 32);
  return crypto.timingSafeEqual(expected, given);
}

export function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

export async function sessionValid(req) {
  if (!passwordEnabled()) return true;
  const value = readCookie(req, SESSION_COOKIE);
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  const [expires, id, generation, signature] = parts;
  if (!/^\d+$/.test(expires) || !/^[a-f0-9]{32}$/.test(id) || !/^\d+$/.test(generation) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (Number(expires) < Date.now()) return false;
  if (Number(generation) !== (await sessionGeneration())) return false;
  return equal(signature, await sign(expires, id, generation));
}

function cookieFlags(req) {
  const forwarded = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const secure = Boolean(req?.socket?.encrypted) || forwarded === "https";
  return `Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

export async function sessionCookie(req) {
  const expires = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const id = crypto.randomBytes(16).toString("hex");
  const generation = await sessionGeneration();
  const signature = await sign(expires, id, String(generation));
  return `${SESSION_COOKIE}=${expires}.${id}.${generation}.${signature}; ${cookieFlags(req)}; Max-Age=${SESSION_DAYS * 24 * 60 * 60}`;
}

export function clearedCookie(req) {
  return `${SESSION_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`;
}

function normalizeAddress(address) {
  const value = String(address || "").trim().replace(/^\[|\]$/g, "");
  if (value.toLowerCase().startsWith("::ffff:") && net.isIPv4(value.slice(7))) return value.slice(7);
  return value;
}

export function clientAddress(req) {
  const remote = normalizeAddress(req.socket?.remoteAddress);
  if (!TRUST_PROXY) return remote;
  const forwarded = String(req.headers?.["x-forwarded-for"] || "")
    .split(",")
    .map((part) => normalizeAddress(part))
    .filter(Boolean);
  const candidate = forwarded.at(-1);
  if (candidate && net.isIP(candidate)) return candidate;
  return remote;
}

export function loginBlocked(address) {
  const entry = failures.get(address);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    failures.delete(address);
    return false;
  }
  return entry.count >= 5;
}

export function recordLoginFailure(address) {
  const now = Date.now();
  if (failures.size > 1000) {
    for (const [key, entry] of failures) {
      if (now > entry.until) failures.delete(key);
    }
  }
  const entry = failures.get(address) || { count: 0, until: 0 };
  entry.count += 1;
  entry.until = Date.now() + 5 * 60 * 1000;
  failures.set(address, entry);
}

export function clearLoginFailures(address) {
  failures.delete(address);
}
