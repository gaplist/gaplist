export const RELEASE_TYPES = ["album", "ep", "single", "compile", "soundtrack", "anthology"];

export function classifyReleaseType({ title = "", artist = "", recordType = "album" }) {
  const base = recordType === "compilation" ? "compile" : recordType || "album";
  const name = String(title);

  if (base === "ep" || base === "single") return base;
  if (/\boriginal\b.*\bsoundtrack\b|\b(soundtrack|original score)\b/i.test(name)) return "soundtrack";
  if (/\b(anthology|greatest hits|best of)\b/i.test(name)) return "anthology";
  if (base === "compile") {
    const artists = String(artist)
      .split(/\s*(?:,|;|\s&\s|\s+and\s+)\s*/i)
      .map((part) => part.trim())
      .filter(Boolean);
    const various = /^various(\s+artists)?$/i.test(String(artist).trim());
    if (!various && artists.length <= 2) return "anthology";
    return "compile";
  }
  return base;
}

export function releaseTypeAllowed(album, allowedTypes) {
  const allowed = allowedTypes instanceof Set ? allowedTypes : new Set(allowedTypes || []);
  const type = album.releaseType || classifyReleaseType(album);
  const sourceType = album.recordType === "compilation" ? "compile" : album.recordType;
  if (type === "anthology" && sourceType === "compile") return allowed.has("compile") && allowed.has("anthology");
  return allowed.has(type);
}
