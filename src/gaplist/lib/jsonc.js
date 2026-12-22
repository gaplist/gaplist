export function stripJsonComments(text) {
  const source = String(text).replace(/^\uFEFF/, "");
  let output = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];

    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      output += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") output += "\n";
        i++;
      }
      i++;
      continue;
    }

    output += char;
  }

  return removeTrailingCommas(output);
}

function removeTrailingCommas(text) {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    output += char;
  }
  return output;
}

const COMMENTS = {
  redactedApiKey: [
    "/*",
    " * Trackers",
    " *",
    " * Access for the music trackers Gaplist checks.",
    " * You can also add these during setup or on the Settings page.",
    " */",
    "",
    "// Redacted API token, with torrent lookup permissions.",
  ],
  orpheusApiKey: ["// Orpheus API token."],
  dicSessionCookie: ["// DIC session cookie: the value of the cookie named session."],
  qbitUrl: [
    "/*",
    " * qBittorrent",
    " *",
    " * Optional. Used by Transcode to confirm a seeding torrent's files are in the client.",
    " * The password stays in this file, the same way as the other keys.",
    " */",
    "",
    "// WebUI address, such as http://127.0.0.1:8080",
  ],
  discogsToken: [
    "/*",
    " * Release link sources",
    " *",
    " * Optional. Adds store links and TIDAL quality,",
    " * and helps discovery if Deezer is unavailable.",
    " */",
    "",
    "// https://www.discogs.com/settings/developers",
  ],
  tidalClientId: ["// https://developer.tidal.com/"],
  hiddenLinkServices: [
    "/*",
    " * Links shown on releases",
    " *",
    " * Link services to hide.",
    ' * Choices: "deezer", "tidal", "qobuz", "apple", "amazon", "spotify", "discogs"',
    " * Discogs stays hidden until a Discogs token is saved.",
    " */",
  ],
  historyRetention: [
    "/*",
    " * History",
    " *",
    " * Finished and stopped runs to keep, from 0 to 10000.",
    " * Comparisons use the same limit, counted separately.",
    " * 0 keeps none.",
    " */",
  ],
  hideMarkedReleases: [
    "/*",
    " * Marked releases",
    " *",
    " * Leave uploaded and skipped releases out of new searches.",
    " */",
  ],
  setupCompleted: [
    "/*",
    " * First-time setup",
    " *",
    " * Set to false to show the setup steps again.",
    " */",
  ],
};

const ORDER = [
  "redactedApiKey",
  "orpheusApiKey",
  "dicSessionCookie",
  "discogsToken",
  "tidalClientId",
  "tidalClientSecret",
  "qbitUrl",
  "qbitUser",
  "qbitPassword",
  "hiddenLinkServices",
  "historyRetention",
  "hideMarkedReleases",
  "setupCompleted",
];

export function formatConfig(config) {
  const keys = [...ORDER.filter((key) => key in config), ...Object.keys(config).filter((key) => !ORDER.includes(key))];
  const lines = ["{"];
  keys.forEach((key, index) => {
    const comments = COMMENTS[key];
    if (comments) {
      if (index > 0) lines.push("");
      for (const comment of comments) lines.push(comment ? `  ${comment}` : "");
    } else if (index > 0 && key !== "tidalClientSecret" && key !== "qbitUser" && key !== "qbitPassword") {
      lines.push("");
    }
    const comma = index < keys.length - 1 ? "," : "";
    const value = JSON.stringify(config[key], null, 2).replace(/\n/g, "\n  ");
    lines.push(`  ${JSON.stringify(key)}: ${value}${comma}`);
  });
  lines.push("}");
  return lines.join("\n") + "\n";
}
