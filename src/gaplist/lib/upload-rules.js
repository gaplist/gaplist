// Upload restrictions from Redacted and Orpheus.
// Redacted release blacklist: wiki article 476, last updated 2024-06-07.
// Redacted Do Not Upload list on the upload page, and rule 2.1.26.
// Orpheus Do Not Upload list: wiki article 767, revision 17 of 2026-08-18.
//
// level "block": the release matches a listed entry that is prohibited outright.
// level "warn": the release might be prohibited, or the list allows it with staff approval.

const TRACKER_NAMES = { redacted: "Redacted", orpheus: "Orpheus" };

function normalize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function artistNames(album) {
  const names = [
    album.artist,
    ...(Array.isArray(album.contributors) ? album.contributors : []),
  ]
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  // Collaboration credits list each main artist. Featured artists are left out.
  const split = names.flatMap((name) => name.split(/\s*(?:\bfeat(?:uring)?\.?\s|\bft\.?\s)/i)[0].split(/\s*(?:,|;|\s&\s|\s+and\s+)\s*/i));
  return new Set([...names, ...split].map(normalize).filter(Boolean));
}

function releaseTitles(album) {
  const title = normalize(album.title);
  const editions = [album.edition, album.remasterTitle, album.editionTitle].map(normalize).filter(Boolean);
  return {
    exact: new Set([title, ...editions.map((edition) => `${title} ${edition}`)].filter(Boolean)),
    text: [title, ...editions].join(" "),
  };
}

function labelNames(album) {
  const labels = [
    album.label,
    album.remasterRecordLabel,
    ...(Array.isArray(album.labels) ? album.labels : []),
  ];
  return labels.flatMap((label) => String(label || "").split(/\s*[/|]\s*/)).map(normalize).filter(Boolean);
}

const REDACTED_BLACKLIST = [
  { artist: "Ayesha Erotica", possible: true, note: "Most releases for this artist on streaming services are fakes. A legitimate release needs staff approval." },
  { artist: "The Beatles", album: "Carnival of Light", note: "Unreleased, and the copies around are fakes." },
  ...["Catalog 3", "Acid Memories", "Closes Vol. 1", "Play by Numbers", "Hooper Bay", "Boc Maxima", "Old Tunes"].map((album) => ({
    artist: "Boards of Canada",
    album,
    possible: true,
    note: "Early Boards of Canada release with a history of fakes. Contact staff before uploading.",
  })),
  { artist: "Death Cab For Yeezy", note: "Fan-made mixes, not an official release." },
  { artist: "Dr. Dre", album: "Detox", note: "Cancelled album, and the leaks around are fakes." },
  { artist: "Fleet Foxes", album: "Shore (Stems Edition)", note: "Stems are not allowed." },
  { artist: "Green Day", album: "Cigarettes & Valentines", note: "Unreleased, and the copies around are fakes." },
  { artist: "Jean-Michel Jarre", album: "Music for Supermarkets", note: "Every copy is a bootleg from a radio broadcast." },
  ...["Madlib and Mark Ronson", "Madlib", "Mark Ronson"].map((artist) => ({
    artist,
    album: "Recycled Records: The Album",
    media: "WEB",
    possible: true,
    note: "Copies are web rips from the promotional website unless staff approve another source.",
  })),
  { artist: "Nicole 12", note: "The entire discography is on the release blacklist." },
  { artist: "Nine Inch Nails", album: "Strobe Light", note: "Fan-made mashup of a fake album." },
  { artist: "Nirvana", album: "Live In Japan Pacific Rim Tour", note: "Bootleg sourced from audience recordings." },
  { artist: "Nirvana", album: "Under the Covers", note: "Bootleg sourced from FM broadcasts." },
  { artist: "Pink Floyd", album: "Dawn of the Piper", note: "Internet-sourced bootleg." },
  { artist: "Pink Floyd", album: "Tree Full of Secrets", note: "Internet-sourced bootleg." },
  { artist: "Glen Porter", album: "Blessed by a Young Death", media: "WEB", note: "The streaming version has a blank audio defect on one track." },
  { label: "Sandero Classic Sound", note: "Bootleg label whose releases are not official." },
  { artist: "Prof Stoned", note: "User compilations or fan remasters." },
  { artist: "Bruce Springsteen", album: "Odds and Sod", note: "Internet-sourced bootleg." },
  { artist: "Bruce Springsteen", album: "Odds and Sods", note: "Internet-sourced bootleg." },
  { artist: "The Upholsterers", album: "Your Furniture Was Always Dead I Was Just Afraid To Tell You", note: "Early project with many fakes." },
  { artist: "Wu-Tang Clan", album: "Once Upon a Time in Shaolin", note: "Only one copy exists, and the copies online are fakes." },
  { album: "Encyclopedia of Jazz: The World's Greatest Jazz Collection", note: "The version around is missing tracks." },
  { album: "Yes Means Nein", media: "WEB", note: "The streaming and Beatport version has a blank track 10." },
  { label: "Sip It & Trip It Records", note: "Not a real label, and its files come from existing rips." },
  { artist: "Viper", possible: true, note: "New uploads need staff approval." },
  { artist: "J.R.R. Tolkien", note: "Works by this author are prohibited." },
];

const ORPHEUS_BLACKLIST = [
  { artist: "Bruce Springsteen", album: "Odds and Sods", note: "Internet-sourced bootleg." },
  { artist: "Dr. Dre", album: "Detox", note: "Cancelled album, and the leaks around are fakes." },
  { artist: "Green Day", album: "Cigarettes and Valentines", note: "Unreleased, and its masters were stolen." },
  { artist: "Jean-Michel Jarre", album: "Music for Supermarkets", note: "Every copy is a bootleg from a radio broadcast." },
  { artist: "Michael Jackson", album: "Super Mix", note: "A fake made with AI." },
  { artist: "Pink Floyd", album: "Tree Full of Secrets", note: "Internet-sourced bootleg." },
  { label: "Sandero Classic Sound", note: "Spam label whose releases are not official." },
  { label: "Sip It & Trip It Records", note: "Not a real label, and its files come from existing rips." },
  { artist: "The Beatles", album: "Carnival of Light", note: "Unreleased, and the copies around are fakes." },
  { artist: "The Upholsterers", album: "Your Furniture Was Always Dead I Was Just Afraid To Tell You", note: "Rare early project." },
  { album: "The Ultimate 500 CD Jazz Collection", note: "The copies around are of uneven quality." },
  { artist: "Wu-Tang Clan", album: "Once Upon a Time in Shaolin", note: "Only one copy exists, and its masters were destroyed." },
];

// "Zero Effort, Spam Releases" on the Redacted upload page.
const SPAM_ARTISTS = ["Paul_DVR", "Vap0rwave", "Firmensprecher", "stretches", "Drizzy Wap"];
// The list names early Phyllomedusa releases and mentions exceptions.
const POSSIBLE_SPAM_ARTISTS = ["Phyllomedusa"];

// "P2P/Scene/Seller Blacklist" on the Redacted upload page.
const SELLER_NAMES = ["CracksNow", "TSX", "Hiphoplossles.com", "BELLUM", "Funkerman", "BeatstreetsNY", "MidFloridaWholesale2015", "MixUnit"];

function containsPhrase(text, phrase) {
  const words = normalize(phrase);
  return Boolean(words) && ` ${normalize(text)} `.includes(` ${words} `);
}

function entryName(entry) {
  if (entry.label) return `label ${entry.label}`;
  if (entry.artist && entry.album) return `${entry.artist} – ${entry.album}`;
  return entry.artist || entry.album;
}

function mediaState(entry, album) {
  if (!entry.media) return "applies";
  const media = String(album.media || "").trim().toUpperCase();
  if (!media) {
    // Discover reads streaming services, whose releases are digital downloads.
    return album.origin === "compare" || album.torrentId ? "unknown" : "applies";
  }
  return media === entry.media ? "applies" : "other";
}

function blacklistMatches(list, album, tracker, listName) {
  const artists = artistNames(album);
  const titles = releaseTitles(album);
  const labels = labelNames(album);
  const matches = [];
  for (const entry of list) {
    const artistMatches = !entry.artist || artists.has(normalize(entry.artist));
    if (!artistMatches) continue;
    let exact = true;
    if (entry.album) {
      const wanted = normalize(entry.album);
      if (titles.exact.has(wanted)) {
        exact = true;
      } else if (containsPhrase(titles.text, entry.album)) {
        exact = false;
      } else {
        continue;
      }
    }
    if (entry.label) {
      const wanted = normalize(entry.label);
      if (labels.includes(wanted)) {
        exact = exact && true;
      } else if (labels.some((label) => containsPhrase(label, entry.label))) {
        exact = false;
      } else {
        continue;
      }
    }
    if (!entry.artist && !entry.album && !entry.label) continue;
    const media = mediaState(entry, album);
    if (media === "other") continue;
    const level = entry.possible || !exact || media === "unknown" ? "warn" : "block";
    const detail = !exact
      ? entry.label
        ? " The label name is close to this entry, so check whether it is the same label."
        : " The title is close to this entry, so check whether it is the same release."
      : media === "unknown"
        ? ` Only the ${entry.media} version is listed, and the media of this release is unknown.`
        : "";
    matches.push({
      tracker,
      level,
      reason: `${TRACKER_NAMES[tracker]} ${listName}: ${entryName(entry)}. ${entry.note}${detail}`,
    });
  }
  return matches;
}

function categoryMatches(album, tracker) {
  const matches = [];
  const rawTitle = String(album.title || "");
  const title = normalize([rawTitle, album.edition, album.remasterTitle, album.editionTitle].filter(Boolean).join(" "));
  const artists = artistNames(album);
  const name = TRACKER_NAMES[tracker];
  const add = (level, reason) => matches.push({ tracker, level, reason: `${name}: ${reason}` });

  for (const artist of SPAM_ARTISTS) {
    if (artists.has(normalize(artist))) {
      add("block", `${artist} is listed under Zero Effort, Spam Releases on the Do Not Upload list.`);
    }
  }
  for (const artist of POSSIBLE_SPAM_ARTISTS) {
    if (artists.has(normalize(artist))) {
      add("warn", `${artist} is named under Zero Effort, Spam Releases on the Do Not Upload list, which covers its early releases. Check whether this release is one of them.`);
    }
  }

  // Seller and scene names identify who distributed a release, so only artist and label names are compared.
  const sources = new Set([...artists, ...labelNames(album)]);
  for (const seller of SELLER_NAMES) {
    if (sources.has(normalize(seller))) {
      add("block", `${seller} is on the P2P/Scene/Seller Blacklist.`);
    } else if ([...sources].some((source) => containsPhrase(source, seller)) && normalize(seller).length > 3) {
      add("warn", `The artist or label name includes ${seller}, which is on the P2P/Scene/Seller Blacklist.`);
    }
  }

  if (/(\(|\[|-|–)\s*(stems|multitracks?)\b|\b(stems|multitracks?) (edition|version|album|collection|pack)\b|^(stems|multitracks?)$/i.test(rawTitle) || /\b(stems|multitracks?) (edition|version)\b/.test(title)) {
    add("warn", "The title names stems or multitracks, which are on the Do Not Upload list.");
  }
  if (/\bfan (remaster|remastered|remasters)\b/.test(title)) {
    add("warn", "The title names a fan remaster, which is on the Do Not Upload list.");
  }
  if (/\bunmasters?\b|\bunmastered\b/.test(title)) {
    add("warn", "The title names an unmastered edition. The Do Not Upload list applies its fan remaster rule to Unmasters editions.");
  }
  if (/\b(podcast|podcasts|radio show)\b/.test(title)) {
    add("warn", "The title names a podcast or radio show. Podcasts and radio shows are on the Do Not Upload list.");
  }
  if (/\ba state of trance\b/.test(`${normalize(album.artist)} ${title}`)) {
    add("block", "A State of Trance is named under Podcasts & Radio Shows on the Do Not Upload list.");
  }
  if (/\b(ai generated|a i generated|generated by ai|made with ai|ai music)\b/.test(`${normalize(album.artist)} ${title}`)) {
    add("warn", "The artist or title describes the release as AI-generated. AI-generated music is prohibited under rule 2.1.26.");
  }
  if (album.generatedContent?.matched) {
    const quote = album.generatedContent.quote ? ` It says: “${album.generatedContent.quote}”` : "";
    add("warn", `The Bandcamp description describes this release as generated, which may fall under the ban on AI-generated and procedurally generated music.${quote}`);
  }

  const type = normalize(album.releaseType || album.recordType);
  if ((type === "compilation" || type === "compile") && /\bplaylist\b/.test(title)) {
    add("warn", "This compilation has Playlist in its title, which is common for generic streaming-only compilations prohibited under rule 2.1.26.");
  }
  if (/\b(proper techno bangers|raw techno tracks)\b/.test(title)) {
    add("warn", "The title matches an example of procedurally generated music in the rules for prohibited streaming-only and generated music.");
  }
  return matches;
}

export function ruleTrackers(trackers) {
  const selected = (Array.isArray(trackers) ? trackers : []).filter((id) => id === "redacted" || id === "orpheus" || id === "dic");
  const relevant = selected.filter((id) => id === "redacted" || id === "orpheus");
  if (relevant.length) return relevant;
  return selected.length ? [] : ["redacted", "orpheus"];
}

export function uploadRestrictions(album, trackers) {
  const matches = [];
  for (const tracker of ruleTrackers(trackers)) {
    if (tracker === "redacted") matches.push(...blacklistMatches(REDACTED_BLACKLIST, album, tracker, "release blacklist"));
    if (tracker === "orpheus") matches.push(...blacklistMatches(ORPHEUS_BLACKLIST, album, tracker, "Do Not Upload list"));
    matches.push(...categoryMatches(album, tracker));
  }
  const seen = new Set();
  return matches.filter((match) => {
    // Alternative credits for one blacklist entry share the same note.
    const note = match.reason.includes(". ") ? match.reason.slice(match.reason.indexOf(". ") + 2) : match.reason;
    const key = `${match.tracker}\u0000${match.level}\u0000${note}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function lacksFlac(check) {
  const formats = check?.match?.formats;
  return Array.isArray(formats) && formats.length > 0 && !formats.some((format) => String(format).toUpperCase() === "FLAC");
}

// Trackers where this release could still be uploaded: it is missing there, or it is there without FLAC.
export function uploadDestinations(album, trackers) {
  const selected = ruleTrackers(trackers);
  const checks = Array.isArray(album.checks) ? album.checks : [];
  if (!checks.length) return selected;
  return selected.filter((tracker) => {
    const check = checks.find((entry) => entry.tracker === tracker);
    return !check || check.status !== "found" || lacksFlac(check);
  });
}

function unique(values) {
  return [...new Set(values)];
}

export function discoveryRestriction(album, trackers) {
  const destinations = uploadDestinations(album, trackers);
  if (!destinations.length) return null;
  const matches = uploadRestrictions(album, destinations).filter((match) => destinations.includes(match.tracker));
  if (!matches.length) return null;
  const blocked = new Set(matches.filter((match) => match.level === "block").map((match) => match.tracker));
  const warnings = unique(matches.filter((match) => match.level === "warn" && !blocked.has(match.tracker)).map((match) => match.reason));
  const blocks = unique(matches.filter((match) => match.level === "block").map((match) => match.reason));
  if (blocked.size && destinations.every((tracker) => blocked.has(tracker))) {
    return { excluded: true, reasons: blocks, warnings };
  }
  return { excluded: false, reasons: [], warnings: unique([...blocks, ...warnings]) };
}

export function comparisonRestriction(item, target) {
  if (target !== "redacted" && target !== "orpheus") return { blocked: false, reasons: [], warnings: [] };
  const matches = uploadRestrictions(item, [target]);
  return {
    blocked: matches.some((match) => match.level === "block"),
    reasons: unique(matches.filter((match) => match.level === "block").map((match) => match.reason)),
    warnings: unique(matches.filter((match) => match.level === "warn").map((match) => match.reason)),
  };
}

export function annotateListItem(item) {
  if (!item || typeof item !== "object") return item;
  const copy = { ...item };
  delete copy.uploadRestriction;
  delete copy.uploadWarning;
  if (item.origin === "compare") {
    const target = item.compareTarget;
    const restriction = comparisonRestriction(item, target);
    if (restriction.blocked) copy.uploadRestriction = restriction.reasons;
    if (restriction.warnings.length) copy.uploadWarning = restriction.warnings;
    return copy;
  }
  const trackers = Array.isArray(item.sourceTrackers) && item.sourceTrackers.length
    ? item.sourceTrackers
    : (item.checks || []).map((check) => check.tracker);
  const restriction = discoveryRestriction(item, trackers);
  if (restriction?.excluded) copy.uploadRestriction = restriction.reasons;
  if (restriction?.warnings?.length) copy.uploadWarning = restriction.warnings;
  return copy;
}
