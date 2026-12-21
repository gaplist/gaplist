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
  { album: "Adobe Master Collection (Creative Cloud)", note: "Unofficial application pack." },
  { album: "Cellebrite Hacking Utilities", note: "Unlawfully obtained and released." },
  { album: "Microsoft COFEE", note: "Listed on the release blacklist." },
  { album: "J.D Salinger's Leaked Stories", note: "Leaked stories prohibited out of respect for the estate." },
];

// Problematic labels listed with the rules for prohibited streaming-only and generated music.
// The list is for reference, to warn about labels known for GSC or AIGM content.
const PROBLEMATIC_LABELS = [
  "101 Dance Hits",
  "Avocado Mango Soup",
  "Be Yourself Music",
  "Berry Parfait",
  "City of Sea Recordings",
  "Clepsydra",
  "Club Sessions",
  "ClubLyfe",
  "Complex Textures",
  "Compulsiva Records",
  "Deepmode Records",
  "EDM Records",
  "Energy 4 Fitness Digital",
  "Fashion Music",
  "Feel The Vibe",
  "Fiesta Records",
  "Futurefunk Recordings",
  "G&S House Music",
  "Giverny Music",
  "Good Vibes Only",
  "HITMIX Music",
  "IBIZA PARTY SQUAD",
  "JB Production CH",
  "Kontrgerilla",
  "Legacy Recordings",
  "LW Recordings",
  "MORE Music",
  "Newlife",
  "Nidra Music",
  "Nothing But",
  "Paradise City",
  "Pink Revolver",
  "Re:vibe Music",
  "REAL MAGIC",
  "Recovery House",
  "Recovery Tech",
  "RH2",
  "RNM Bundles",
  "Shona Records",
  "Sony Music Catalog (Web-compilations)",
  "Sounds and Frequencies Recordings",
  "Stereoheaven",
  "Treasure Records",
  "UME - Global Clearing House",
  "Unique House Records",
  "Unworthy",
  "Urban GorillazY",
  "Variety Music",
  "Vested Recordings",
  "Voltaire Music",
  "Weekend Warriors",
  "Weekend Warriors Day",
  "Weekend Warriors Night",
  "WOK Records",
  "X5 Music Group",
  "XTR records",
  "YHV Records",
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

  const media = String(album.media || "").trim().toUpperCase();
  const physical = Boolean(media) && !["WEB", "DIGITAL", "DOWNLOAD"].includes(media);
  const labels = labelNames(album);
  const hasLabel = (wanted) => labels.some((label) => label === normalize(wanted) || containsPhrase(label, wanted));

  // An official physical release is excluded from the streaming-only and generated music rules.
  if (!physical) {
    const gscTitles = [
      "Bass Songs for Car",
      "Cleaning Motivation",
      "Feel Good Music",
      "2022 Football Rock Hits",
      "Memes for Teens",
      "Mental Health Awareness Month",
      "Metal for Kids",
      "New Music for Cooking",
      "Pastel Goth",
      "Shush Up and Dance",
      "Old Town Country Road",
      "Hot Girl Summer",
      "2019 Mix",
    ];
    if (gscTitles.some((example) => containsPhrase(title, example))) {
      add("warn", "The title matches an example of generic streaming-only compilations, which are prohibited under rule 2.1.26.");
    }
    for (const label of ["X5", "U5"]) {
      if (labels.includes(normalize(label))) {
        add("warn", `The label ${label} is named in the rules for generic streaming-only compilations, which are prohibited under rule 2.1.26.`);
      }
    }
    for (const label of PROBLEMATIC_LABELS) {
      if (labels.includes(normalize(label))) {
        add("warn", `The label ${label} is on the list of problematic labels known for generic streaming-only compilations or AI-generated music under rule 2.1.26.`);
      }
    }
    if (/\bchapters?\b/.test(title)) {
      add("warn", "The title contains Chapter, which can mark a service-only album excerpt prohibited under rule 2.1.26.");
    }
    if (/\bplaylist\b/.test(title) && !(type === "compilation" || type === "compile")) {
      add("warn", "The title contains Playlist, which can mark a generic streaming-only compilation or a service-only album excerpt prohibited under rule 2.1.26.");
    }
    if (artists.has(normalize("Pierre Deutschmann")) || hasLabel("K:lender Recordings")) {
      add("warn", "Pierre Deutschmann and K:lender Recordings are named as an example of procedurally generated music, which is prohibited under rule 2.1.26.");
    }
    if (containsPhrase(title, "Energetic Awakening") || containsPhrase(title, "HOWL OF THE WILD")) {
      add("warn", "The title matches an example of AI-generated music in the rules for prohibited streaming-only and generated music.");
    }
    if (/\bvocal swaps?\b/.test(title)) {
      add("warn", "The title mentions a vocal swap. AI vocal swaps are prohibited as AI-generated music under rule 2.1.26 unless the music and lyrics are new creations.");
    }
  }

  for (const label of ["Corn-Fed", "Creel Pone"]) {
    if (hasLabel(label)) {
      add("warn", `The label ${label} is named as an unofficial CD-R label. Unofficial CD-Rs are off limits.`);
    }
  }
  if (hasLabel("Crystal Cat")) {
    add("warn", "Crystal Cat is named as a bootleg label. Bootlegs must meet the quality rules, and unofficial audience and radio recordings are not allowed.");
  }
  if (/\baud\b/.test(title)) {
    add("warn", "The title is marked AUD, which can mean an audience recording. Unofficial audience recordings are not allowed.");
  }
  if (/\bunofficial\b/.test(title)) {
    add("warn", "This release is marked Unofficial. Check the pirate release rules before uploading.");
  }
  if (/\baudience\b/.test(title)) {
    add("warn", "The title names an audience recording. Unofficial audience recordings are not allowed.");
  }
  if (/(\(|\[|-|–)\s*fm\s*(\)|\]|$)|\bfm (broadcast|recording|rip)\b/i.test([rawTitle, album.edition, album.remasterTitle, album.editionTitle].filter(Boolean).join(" "))) {
    add("warn", "The title marks an FM recording. Unofficial recordings sourced from FM or radio are not allowed.");
  }
  if (/\byou ?tube\b/.test(title)) {
    add("warn", "The title names YouTube. YouTube content is on the Do Not Upload list.");
  }
  if (media === "CD-R" || /(\(|\[)\s*cd-?r\s*(\)|\])/i.test(rawTitle)) {
    add("warn", "This release is marked CD-R. Rips must come from official CD-R sources, and unofficial CD-Rs are off limits.");
  }
  if (type === "interview" && (media === "WEB" || (!media && album.origin !== "compare" && !album.torrentId))) {
    add("warn", "Interview content from the internet should generally not be uploaded unless it was released on physical media or sold on a web store.");
  }
  for (const label of ["CD-Maximum", "Akarma"]) {
    if (labels.includes(normalize(label))) {
      add("warn", `The label ${label} is named as a greymarket label, where official and unofficial releases are hard to tell apart. Check whether this release is official.`);
    }
  }
  if (/\bpirate release\b/.test(title)) {
    add("warn", "The edition is marked Pirate Release. Pirate releases are allowed only under strict conditions and can be replaced by official releases.");
  }
  if (/\bbootleg\b/.test(title) || type === "bootleg") {
    add("warn", "This release is marked as a bootleg. Bootlegs must meet the quality rules, and unofficial audience and radio recordings are not allowed.");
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
