function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${zone}`;
}

export function redact(value) {
  return String(value ?? "")
    .replace(/([?&](?:passkey|authkey|torrent_pass|api_key|apikey|api_token|token|key|session|auth|password)=)[^&\s"']+/gi, "$1[hidden]")
    .replace(/\b(Authorization|Cookie)\s*:\s*[^\r\n]+/gi, "$1: [hidden]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 500);
}

export function log(message) {
  console.log(`${timestamp()} ${redact(message)}`);
}

export function logError(message) {
  console.error(`${timestamp()} ${redact(message)}`);
}

export function shortId(id) {
  return String(id || "").slice(0, 8);
}

export function duration(startedAt, finishedAt = Date.now()) {
  const seconds = Math.max(0, Math.round(((finishedAt || Date.now()) - (startedAt || Date.now())) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function count(value, singular, plural = `${singular}s`) {
  const number = Number(value) || 0;
  return `${number} ${number === 1 ? singular : plural}`;
}
