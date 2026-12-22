import test from "node:test";
import assert from "node:assert/strict";
import { distinctiveCatalogue, findBestMatch, normalizeLabel, normalizeTitle, parseTitleDates, reviewEvidence, titleSimilarity } from "../src/gaplist/lib/match.js";

test("edition suffixes normalize to the base title", () => {
  assert.equal(normalizeTitle("OK Computer (OKNOTOK)"), "ok computer oknotok");
  assert.equal(normalizeTitle("Abbey Road (Remastered)"), "abbey road");
  assert.equal(normalizeTitle("Rumours (Deluxe Edition)"), "rumours");
  assert.equal(normalizeTitle("Thriller - 25th Anniversary Edition"), "thriller");
});

test("fuzzy title comparison tolerates punctuation and accents", () => {
  assert.ok(titleSimilarity("Sigur Rós - Takk...", "Sigur Ros: Takk") >= 95);
  assert.ok(titleSimilarity("Don’t Smile", "Dont Smile") >= 95);
});

test("matches the same album despite edition wording", () => {
  const match = findBestMatch(
    { artist: "The Beatles", title: "Abbey Road (2019 Mix)" },
    [{ artist: "Beatles", title: "Abbey Road", groupId: 1 }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("matches a reissue whose title adds an edition name and years", () => {
  const match = findBestMatch(
    { artist: "Radiohead", title: "OK Computer OKNOTOK 1997 2017" },
    [{ artist: "Radiohead", title: "OK Computer" }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("keeps separate discs and volumes distinct", () => {
  assert.ok(titleSimilarity("In Rainbows", "In Rainbows Disk 2") < 88);
  assert.ok(titleSimilarity("Anthology Disc 1", "Anthology Disc 2") < 88);
  assert.ok(titleSimilarity("Anthology Disk 1", "Anthology Disc 1") >= 95);
});

test("keeps live and remix versions distinct from the original", () => {
  assert.ok(titleSimilarity("The Wall", "The Wall (Live)") < 88);
});

test("does not match artists that only share a first name", () => {
  const match = findBestMatch(
    { artist: "John", title: "Blue Moon" },
    [{ artist: "John Mayer", title: "Blue Moon" }],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("matches reordered artist wording", () => {
  const match = findBestMatch(
    { artist: "Simon & Garfunkel", title: "Bridge Over Troubled Water" },
    [{ artist: "Simon and Garfunkel", title: "Bridge over Troubled Water" }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("does not match a different album by the same artist", () => {
  const match = findBestMatch(
    { artist: "Radiohead", title: "Kid A" },
    [
      { artist: "Radiohead", title: "Amnesiac" },
      { artist: "Radiohead", title: "OK Computer" },
    ],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("does not match the same title by a different artist", () => {
  const match = findBestMatch(
    { artist: "Queen", title: "Greatest Hits" },
    [{ artist: "ABBA", title: "Greatest Hits" }],
    88,
  );
  assert.equal(match?.matched, false);
});

test("does not treat a short title as contained in an unrelated title", () => {
  const match = findBestMatch(
    { artist: "Artist Name", title: "Home" },
    [{ artist: "Artist Name", title: "Going Home to the Mountains Tonight" }],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("keeps an EP or single distinct from an album with the same name", () => {
  assert.ok(titleSimilarity("Hail To the Thief", "Hail to the Thief EP") < 88);
  assert.ok(titleSimilarity("Hail To the Thief", "Hail to the Thief Single") < 88);
  const match = findBestMatch(
    { artist: "Radiohead", title: "Hail To the Thief" },
    [
      { artist: "Radiohead", title: "Hail to the Thief EP", groupId: 1 },
      { artist: "Radiohead", title: "Hail to the Thief", groupId: 2 },
    ],
    88,
  );
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 2);
});

test("does not match an album with a shorter title contained in it", () => {
  const match = findBestMatch(
    { artist: "Radiohead", title: "Com Lag: 2+2=5" },
    [{ artist: "Radiohead", title: "2+2=5" }],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("a contained multi-word title by the same artist goes to review", () => {
  const match = findBestMatch(
    {
      artist: "Sergei Prokofiev performed by Matti Raekallio",
      title: "Piano Sonatas Nos. 1-9, Romeo and Juliet, Visions fugitives, other piano works",
      contributors: ["Sergei Prokofiev", "Matti Raekallio"],
    },
    [{
      artist: "Matti Raekallio",
      title: "Prokofiev: Piano Sonatas Nos. 1-9",
      artists: ["Sergei Prokofiev", "Matti Raekallio"],
    }],
    88,
  );
  assert.equal(match?.matched, false);
  assert.equal(match?.review, true);
});

test("a presents prefix is ignored when it matches the label", () => {
  const match = findBestMatch(
    {
      artist: "Various Artists",
      title: "Fool's Gold Presents: Loosies",
      label: "Fool's Gold Records",
      contributors: ["A-Trak", "Nick Catchdubs"],
    },
    [{ artist: "A-Trak", title: "Loosies", artists: ["A-Trak", "Nick Catchdubs"] }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("live titles with the same artist and date match", () => {
  const match = findBestMatch(
    { artist: "Dead & Company", title: "2023-05-19: Kia Forum, Inglewood, CA" },
    [{ artist: "Dead & Company", title: "Live At Kia Forum, Inglewood, CA 51923" }],
    88,
  );
  assert.equal(match?.matched, true);
  assert.notEqual(
    findBestMatch(
      { artist: "Dead & Company", title: "2023-05-20: Kia Forum, Inglewood, CA" },
      [{ artist: "Dead & Company", title: "Live At Kia Forum, Inglewood, CA 51923" }],
      88,
    )?.matched,
    true,
  );
  assert.deepEqual(parseTitleDates("5/19/23"), ["2023-05-19"]);
  assert.deepEqual(parseTitleDates("05.19.2023"), ["2023-05-19"]);
  assert.deepEqual(parseTitleDates("19.05.2023"), ["2023-05-19"]);
  assert.deepEqual(parseTitleDates("May 19, 2023"), ["2023-05-19"]);
  assert.deepEqual(parseTitleDates("2023"), []);
  assert.deepEqual(parseTitleDates("457 964-2"), []);
  assert.deepEqual(parseTitleDates("ODE 1103-2Q"), []);
  assert.deepEqual(parseTitleDates("Cat. 12345"), []);
  assert.deepEqual(parseTitleDates("12345"), []);
  assert.deepEqual(parseTitleDates("24 tracks"), []);
  assert.deepEqual(parseTitleDates("Live At Kia Forum, Inglewood, CA 51923"), ["2023-05-19"]);
});

test("Piano Works inside a long compilation does not match on containment alone", () => {
  const match = findBestMatch(
    {
      artist: "Sergei Prokofiev performed by Matti Raekallio",
      title: "Piano Sonatas Nos. 1-9, Romeo and Juliet, Visions fugitives, other piano works",
      contributors: ["Sergei Prokofiev", "Matti Raekallio"],
    },
    [{
      artist: "Matti Raekallio",
      title: "Piano Works",
      artists: ["Sergei Prokofiev", "Matti Raekallio"],
    }],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
});

test("matches a volume written with and without the word volume", () => {
  const match = findBestMatch(
    { artist: "Atomic Jazz Band", title: "Zanzibara, Vol. 3: Ujamaa (1968-1973) (Le son des années 60 en Tanzanie)" },
    [{ artist: "Atomic Jazz Band", title: "Zanzibara 3: Ujamaa - Les Son des Ann&#233;es 60 en Tanzanie" }],
    88,
  );
  assert.equal(match?.matched, true);
  assert.ok(titleSimilarity("Zanzibara, Vol. 3: Ujamaa", "Zanzibara, Vol. 4: Ujamaa") < 88);
  assert.ok(titleSimilarity("Zanzibara, Vol. 3: Ujamaa", "Zanzibara 4: Ujamaa") < 88);
});

test("decodes HTML entities in tracker titles", () => {
  assert.ok(titleSimilarity("La Dame Blanche - Atómica", "La Dame Blanche - At&#243;mica") >= 99);
});

test("keeps Taylor's Version re-recordings distinct from the original album", () => {
  assert.ok(titleSimilarity("1989", "1989 (Taylor's Version)") < 88);
  assert.ok(titleSimilarity("Red (Deluxe Edition)", "Red (Taylor&#39;s Version)") < 88);
  assert.ok(titleSimilarity("1989 (Taylor's Version)", "1989 (Taylor&#39;s Version)") >= 95);
});

test("matches year-range compilations to the tracker entry with the same range", () => {
  const match = findBestMatch(
    { artist: "The Beatles", title: "The Beatles 1962 – 1966" },
    [
      { artist: "The Beatles", title: "The Beatles", groupId: 1 },
      { artist: "The Beatles", title: "1962-1966", groupId: 2 },
    ],
    88,
  );
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 2);
  const selfTitledOnly = findBestMatch(
    { artist: "The Beatles", title: "The Beatles 1962 – 1966" },
    [{ artist: "The Beatles", title: "The Beatles", groupId: 1 }],
    88,
  );
  assert.notEqual(selfTitledOnly?.matched, true);
});

test("matches soundtrack and edition titles to the base album", () => {
  assert.ok(titleSimilarity("Black Panther The Album Music From And Inspired By", "Black Panther: The Album") >= 95);
  assert.ok(titleSimilarity("Get Back (Rooftop Performance)", "Get Back: The Rooftop Performance") >= 95);
  assert.ok(titleSimilarity("THE TORTURED POETS DEPARTMENT: THE ANTHOLOGY", "The Tortured Poets Department") >= 95);
  assert.ok(titleSimilarity("For All The Dogs Scary Hours Edition", "For All the Dogs") >= 88);
  assert.ok(titleSimilarity("Fearless Platinum Edition", "Fearless") >= 95);
  assert.ok(titleSimilarity("For All The Dogs Scary Hours Edition (Instrumental)", "For All the Dogs") < 88);
  assert.ok(titleSimilarity("folklore: the long pond studio sessions (from the Disney+ special) (deluxe edition)", "folklore") < 88);
});

test("matches a tracker title that adds the artist name", () => {
  const match = findBestMatch(
    { artist: "The Beatles", title: "The Early Tapes Of" },
    [{ artist: "The Beatles", title: "First / The Early Tapes of The Beatles" }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("matches titles that write symbols out as words", () => {
  const match = findBestMatch(
    { artist: "Radiohead", title: "Com Lag: 2+2=5" },
    [{ artist: "Radiohead", title: "Com Lag: 2plus2isfive" }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("matches artist names that include the name in another script", () => {
  const match = findBestMatch(
    { artist: "Psy", title: "PSY 9th" },
    [{ artist: "PSY (싸이)", title: "PSY 9th (싸다9)", artists: ["PSY (싸이)"] }],
    88,
  );
  assert.equal(match?.matched, true);
  assert.notEqual(
    findBestMatch({ artist: "John", title: "Blue Moon" }, [{ artist: "John Mayer", title: "Blue Moon" }], 88)?.matched,
    true,
  );
});

test("matches titles written in another script and numbered album titles", () => {
  const groups = [
    { artist: "PSY (싸이)", title: "Ssa Jip (싸집)", artists: ["PSY (싸이)"], groupId: 1 },
    { artist: "PSY (싸이)", title: "싸2", artists: ["PSY (싸이)"], groupId: 2 },
    { artist: "PSY (싸이)", title: "3싸이", artists: ["PSY (싸이)"], groupId: 3 },
  ];
  assert.equal(findBestMatch({ artist: "Psy", title: "싸집" }, groups, 88)?.group.groupId, 1);
  assert.equal(findBestMatch({ artist: "Psy", title: "PSY 2집" }, groups, 88)?.group.groupId, 2);
  assert.equal(findBestMatch({ artist: "Psy", title: "Psy 3" }, groups, 88)?.group.groupId, 3);
  assert.notEqual(findBestMatch({ artist: "Psy", title: "PSY 4집" }, groups, 88)?.matched, true);
});

test("matches volume numbers written as words and soundtrack descriptions", () => {
  assert.ok(titleSimilarity("Stranger Things, Vol. 2 (A Netflix Original Series Soundtrack)", "Stranger Things, Volume Two") >= 95);
  assert.ok(titleSimilarity("Stranger Things, Vol. 2 (A Netflix Original Series Soundtrack)", "Stranger Things, Volume One") < 88);
  assert.ok(
    titleSimilarity(
      "Valley of the Boom - National Geographic Original Series Soundtrack",
      "Valley of the Boom (National Geographic Original Series Soundtrack)",
    ) >= 95,
  );
  assert.ok(titleSimilarity("The Retaliators Soundtrack Score", "The Retaliators (Original Motion Picture Score)") >= 95);
});

test("matches titles made of symbols", () => {
  assert.ok(titleSimilarity("† (Anniversary Edition)", "&#10013; (Cross)") >= 95);
  assert.ok(titleSimilarity("!!!", "!!!") >= 95);
  assert.ok(titleSimilarity("!!!", "???") < 88);
});

test("matches a title that begins with the artist name", () => {
  const match = findBestMatch(
    { artist: "Bing Crosby", title: "Bing Crosby - At His Best" },
    [{ artist: "Bing Crosby", title: "At His Best" }],
    88,
  );
  assert.equal(match?.matched, true);
});

test("keeps instrumental and alternate versions distinct", () => {
  assert.ok(titleSimilarity("Papercuts: Instrumentals", "Papercuts") < 88);
  assert.ok(titleSimilarity("Dawn FM (Alternate World)", "Dawn FM") < 88);
});

test("classical number markers and ranges compare as the same work set", () => {
  assert.equal(normalizeTitle("Symphonies № 5"), normalizeTitle("Symphonies No. 5"));
  assert.equal(normalizeTitle("Symphonies Nos. 5"), normalizeTitle("Symphonies Nr. 5"));
  assert.equal(normalizeTitle("Symphonies Nº 5"), normalizeTitle("Symphonies No. 5"));
  assert.ok(titleSimilarity("Symphonies № 2-6, 8", "Symphonies Nos. 2, 3, 4, 5, 6 & 8") >= 95);
  assert.ok(titleSimilarity("Symphonies Nos. 3-6", "Symphonies Nos. 2-6") < 88);
  assert.ok(titleSimilarity("Symphonies Nos. 3, 5, 7 & 8", "Symphonies Nos. 2, 3, 4, 5, 6 & 8") < 88);
  assert.ok(titleSimilarity("Romeo and Juliet - Complete ballet", "Romeo & Juliet, Op. 64") >= 95);
  assert.ok(titleSimilarity("The Nutcracker - Highlights", "Swan Lake - Complete ballet") < 88);
  assert.ok(titleSimilarity("The Nutcracker - Highlights", "The Nutcracker - Complete ballet") < 88);
});

test("unrelated classical albums by the same composer do not match", () => {
  const match = findBestMatch(
    { artist: "Franz Schubert", title: "Schubert: Symphonies Nos. 3, 5, 7 & 8", year: 1998, label: "Deutsche Grammophon", media: "CD" },
    [{
      artist: "Berliner Philharmoniker",
      title: "Symphonies Nos. 2, 3, 4, 5, 6 & 8",
      artists: ["Franz Schubert", "Berliner Philharmoniker"],
      year: 1998,
      editions: [{ label: "Deutsche Grammophon", media: "CD", year: 1998 }],
    }],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.ok(titleSimilarity("Winterreise, D. 911", "Die schöne Müllerin, D. 795") < 88);
});

test("fuzzy labels and matching identifiers decide release details", () => {
  assert.equal(normalizeLabel("Fool's Gold Records"), normalizeLabel("Fool's Gold"));
  assert.equal(normalizeLabel("Ondine Oy, Helsinki"), normalizeLabel("Ondine"));
  const duplicate = findBestMatch(
    { artist: "Various Artists", title: "A Different Compiler Title", year: 2011, label: "Ondine", media: "WEB", catalogueNumber: "ODE 1103-2Q" },
    [{
      artist: "Matti Raekallio",
      title: "Prokofiev: Piano Sonatas Nos. 1-9",
      year: 2011,
      editions: [{ label: "Ondine Oy, Helsinki", media: "CD", catalogueNumber: "ODE 1103-2Q", year: 2011 }],
    }],
    88,
  );
  assert.equal(duplicate?.matched, true);
  const differentYear = findBestMatch(
    { artist: "Various Artists", title: "A Different Compiler Title", year: 2012, label: "Ondine", catalogueNumber: "ODE 1103-2Q" },
    [{
      artist: "Matti Raekallio",
      title: "Prokofiev: Piano Sonatas Nos. 1-9",
      year: 2011,
      editions: [{ label: "Ondine Oy, Helsinki", media: "CD", catalogueNumber: "ODE 1103-2Q", year: 2011 }],
    }],
    88,
  );
  assert.equal(differentYear?.matched, false);
  assert.equal(differentYear?.review, true);
  const noIdentifier = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "The Example", media: "WEB" },
    [{
      artist: "Example Artist",
      title: "Original Title",
      year: 2021,
      editions: [{ label: "Example Records", media: "WEB", year: 2021 }],
    }],
    88,
  );
  assert.equal(noIdentifier?.matched, false);
  assert.equal(noIdentifier?.review, true);
});

test("the same label and year with a different catalogue number do not match", () => {
  const match = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "Example Records", media: "WEB", catalogueNumber: "ER-1002" },
    [{
      artist: "Example Artist",
      title: "Original Title",
      year: 2021,
      editions: [{ label: "Example Records", media: "WEB", year: 2021, catalogueNumber: "ER-1001" }],
    }],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  const sameTitle = findBestMatch(
    { artist: "Example Artist", title: "Original Title", year: 2021, label: "Example Records", media: "WEB", catalogueNumber: "ER-1002" },
    [{
      artist: "Example Artist",
      title: "Original Title",
      year: 2021,
      editions: [{ label: "Example Records", media: "WEB", year: 2021, catalogueNumber: "ER-1001" }],
    }],
    88,
  );
  assert.notEqual(sameTitle?.matched, true);
  assert.notEqual(sameTitle?.review, true);
});

test("a label that only shares the word Music is not the same label", () => {
  assert.notEqual(normalizeLabel("Music"), normalizeLabel("Sony Music"));
  assert.notEqual(normalizeLabel("Warp Music"), normalizeLabel("Sony Music"));
  const match = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "Music", media: "WEB" },
    [{
      artist: "Example Artist",
      title: "Original Title",
      year: 2021,
      editions: [{ label: "Sony Music", media: "WEB", year: 2021 }],
    }],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  const sharedWord = findBestMatch(
    { artist: "Example Artist", title: "An Entirely Different Title", year: 2021, label: "Warp Music", media: "WEB" },
    [{
      artist: "Example Artist",
      title: "Original Title",
      year: 2021,
      editions: [{ label: "Sony Music", media: "WEB", year: 2021 }],
    }],
    88,
  );
  assert.notEqual(sharedWord?.matched, true);
  assert.notEqual(sharedWord?.review, true);
});

test("a large artist list still finds the matching group", () => {
  const groups = Array.from({ length: 4000 }, (_, index) => ({
    groupId: index + 1,
    artist: "Franz Schubert",
    title: `Unrelated Work ${index + 1}`,
    year: 1990,
  }));
  groups[3210] = {
    groupId: 1508652,
    artist: "Berliner Philharmoniker",
    artists: ["Franz Schubert", "Berliner Philharmoniker"],
    title: "Symphonies Nos. 2, 3, 4, 5, 6 & 8",
    year: 1998,
    editions: [{ label: "Deutsche Grammophon", media: "CD", catalogueNumber: "457 964-2", year: 1998 }],
  };
  const started = Date.now();
  const match = findBestMatch(
    {
      artist: "Franz Schubert performed by Berliner Philharmoniker under Lorin Maazel",
      title: "Franz Schubert: Symphonies № 2-6, 8",
      year: 1998,
      label: "Deutsche Grammophon",
      media: "CD",
      catalogueNumber: "457 964-2",
      contributors: ["Franz Schubert", "Berliner Philharmoniker", "Lorin Maazel"],
    },
    groups,
    88,
  );
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 1508652);
  assert.ok(Date.now() - started < 3000, `scored 4000 groups in ${Date.now() - started} ms`);
});

test("a large artist list still matches a short title and a bracketed other-script title", () => {
  const groups = Array.from({ length: 400 }, (_, index) => ({
    groupId: index + 1,
    artist: "Example Artist",
    title: `Unrelated Work ${index + 1}`,
    year: 2001,
  }));
  groups[12] = { groupId: 12, artist: "Example Artist", title: "Up", year: 2009 };
  groups[40] = { groupId: 40, artist: "Example Artist", title: "First Love (初恋)", year: 2018 };
  const shortTitle = findBestMatch(
    { artist: "Example Artist", title: "Up", year: 2009 },
    groups,
    88,
  );
  assert.equal(shortTitle?.matched, true);
  assert.equal(shortTitle.group.groupId, 12);
  const otherScript = findBestMatch(
    { artist: "Example Artist", title: "First Love", year: 2018 },
    groups,
    88,
  );
  assert.equal(otherScript?.matched, true);
  assert.equal(otherScript.group.groupId, 40);
});

test("keeps a live recording distinct from the studio album", () => {
  const match = findBestMatch(
    { artist: "Nirvana", title: "MTV Unplugged in New York" },
    [{ artist: "Nirvana", title: "Nevermind" }],
    88,
  );
  assert.notEqual(match?.matched, true);
});

test("Banshee Skull Threnodies is not a duplicate of Opus Convertere because catalogue II is not distinctive", () => {
  const source = {
    artist: "Campbell James Kneale and Dialing In",
    title: "Banshee Skull Threnodies",
    year: 2019,
    label: "Celebrate Psi Phenomenon",
    media: "CD",
    catalogueNumber: "II",
    contributors: ["Campbell James Kneale", "Dialing In"],
  };
  const target = {
    artist: "Unrelated Artist",
    title: "Opus Convertere",
    year: 2019,
    artists: ["Unrelated Artist"],
    editions: [{ label: "Some Other Label", media: "CD", catalogueNumber: "II", year: 2019 }],
  };
  const match = findBestMatch(source, [target], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  assert.equal(reviewEvidence(source, target).includes("same catalogue number"), false);
  assert.ok(titleSimilarity(source.title, target.title) < 50);
});

test("catalogue numbers 1, II, CD, and LP are not identifying evidence", () => {
  for (const catalogueNumber of ["1", "II", "CD", "LP"]) {
    assert.equal(distinctiveCatalogue(catalogueNumber), false, catalogueNumber);
    const source = {
      artist: "Campbell James Kneale and Dialing In",
      title: "Banshee Skull Threnodies",
      year: 2019,
      label: "Celebrate Psi Phenomenon",
      catalogueNumber,
      contributors: ["Campbell James Kneale", "Dialing In"],
    };
    const target = {
      artist: "Unrelated Artist",
      title: "Opus Convertere",
      year: 2019,
      editions: [{ label: "Some Other Label", catalogueNumber, year: 2019 }],
    };
    const match = findBestMatch(source, [target], 88);
    assert.notEqual(match?.matched, true, catalogueNumber);
    assert.notEqual(match?.review, true, catalogueNumber);
    assert.equal(reviewEvidence(source, target).includes("same catalogue number"), false, catalogueNumber);
  }
  for (const catalogueNumber of ["NONE", "N/A", "DIGITAL", "WEB", "SELF"]) {
    assert.equal(distinctiveCatalogue(catalogueNumber), false, catalogueNumber);
  }
});

test("a distinctive catalogue match with very low title and artist scores needs the same label or a UPC", () => {
  const source = {
    artist: "Campbell James Kneale and Dialing In",
    title: "Banshee Skull Threnodies",
    year: 2019,
    label: "Celebrate Psi Phenomenon",
    catalogueNumber: "CSP-4419",
    contributors: ["Campbell James Kneale", "Dialing In"],
  };
  const other = {
    artist: "Unrelated Artist",
    title: "Opus Convertere",
    year: 2019,
    editions: [{ label: "Other Label", catalogueNumber: "CSP-4419", year: 2019 }],
  };
  const weak = findBestMatch(source, [other], 88);
  assert.notEqual(weak?.matched, true);
  assert.notEqual(weak?.review, true);
  assert.equal(reviewEvidence(source, other).includes("same catalogue number"), false);

  const labeled = findBestMatch(source, [{
    ...other,
    editions: [{ label: "Celebrate Psi Phenomenon", catalogueNumber: "CSP-4419", year: 2019 }],
  }], 88);
  assert.equal(labeled?.matched, true);

  const coded = findBestMatch(
    { ...source, upc: "012345678905" },
    [{
      ...other,
      editions: [{ label: "Other Label", catalogueNumber: "CSP-4419", upc: "012345678905", year: 2019 }],
    }],
    88,
  );
  assert.equal(coded?.matched, true);
});

test("Samar by Yair Dalal matches the Hebrew title סמר", () => {
  assert.ok(titleSimilarity("Samar", "סמר") >= 88);
  assert.ok(titleSimilarity("Samar", "סמר (Samar)") >= 88);
  const groups = Array.from({ length: 16 }, (_, index) => ({
    groupId: index + 1,
    artist: "Yair Dalal (יאיר דלאל)",
    artists: ["Yair Dalal (יאיר דלאל)"],
    title: `Other Release ${index + 1}`,
    year: 1980 + index,
    editions: [{ media: "CD", year: 1980 + index, fileCount: 4, size: 40_000_000 }],
  }));
  groups.push({
    groupId: 17,
    artist: "Yair Dalal (יאיר דלאל)",
    artists: ["Yair Dalal (יאיר דלאל)"],
    title: "סמר",
    year: 1997,
    editions: [{ media: "CD", year: 1997, fileCount: 8, size: 250_000_000 }],
  });
  const match = findBestMatch({
    artist: "Yair Dalal",
    title: "Samar",
    year: 1997,
    media: "CD",
    fileCount: 8,
    size: 248_000_000,
  }, groups, 88);
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 17);
});

test("a small catalogue reviews a different-script title with the same year and media", () => {
  const groups = Array.from({ length: 17 }, (_, index) => ({
    groupId: index + 1,
    artist: "Yair Dalal",
    title: `Release ${index + 1}`,
    year: 1980,
    editions: [{ media: "WEB", year: 1980 }],
  }));
  groups[3] = {
    groupId: 4,
    artist: "Yair Dalal",
    title: "שלום עולם",
    year: 1997,
    editions: [{ media: "CD", year: 1997 }],
  };
  const match = findBestMatch({
    artist: "Yair Dalal",
    title: "Samar",
    year: 1997,
    media: "CD",
  }, groups, 88);
  assert.equal(match?.review, true);
  assert.notEqual(match?.matched, true);
  assert.equal(match.group.groupId, 4);
  assert.ok(match.evidence.includes("different script"));
});

test("the same track count and size is a review when the title does not match", () => {
  const files = [
    ...Array.from({ length: 8 }, (_, index) => `0${index + 1} Track.flac{{{1000000}}}`),
    "cover.jpg{{{500000}}}",
    "album.log{{{20000}}}",
    "album.cue{{{3000}}}",
  ].join("|||");
  const match = findBestMatch({
    artist: "Yair Dalal",
    title: "Samar",
    year: 1997,
    media: "CD",
    fileList: files,
  }, [{
    artist: "Yair Dalal",
    title: "Desert Wind",
    year: 1997,
    editions: [{ media: "CD", year: 1997, fileCount: 8, size: 8_200_000 }],
  }], 88);
  assert.equal(match?.review, true);
  assert.notEqual(match?.matched, true);
  assert.ok(match.evidence.includes("same track count and size"));
});

test("Thirst by Reid Willis matches Thirst - EP when both releases are EPs", () => {
  const source = {
    artist: "Reid Willis",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "EP",
    fileCount: 4,
    size: 80_000_000,
  };
  const editions = [{ label: "", media: "WEB", year: 2018, catalogueNumber: "", fileCount: 4, size: 82_000_000 }];
  for (const title of ["Thirst - EP", "Thirst EP", "Thirst (EP)", "Thirst [EP]"]) {
    const match = findBestMatch(source, [{
      groupId: 44,
      artist: "Reid Willis",
      title,
      year: 2018,
      releaseType: 5,
      editions,
    }], 88);
    assert.equal(match?.matched, true, title);
    assert.equal(match.group.groupId, 44);
    assert.equal(match.group.title, title);
  }
  const single = findBestMatch(
    { ...source, title: "Thirst", releaseType: "Single" },
    [{
      artist: "Reid Willis",
      title: "Thirst - Single",
      year: 2018,
      releaseType: "Single",
      editions,
    }],
    88,
  );
  assert.equal(single?.matched, true);
  const parenthetical = findBestMatch(
    { ...source, releaseType: "Single" },
    [{ artist: "Reid Willis", title: "Thirst (Single)", year: 2018, releaseType: 9, editions }],
    88,
  );
  assert.equal(parenthetical?.matched, true);

  const album = findBestMatch(
    { ...source, releaseType: "Album" },
    [{ artist: "Reid Willis", title: "Thirst - EP", year: 2018, releaseType: "EP", editions: [{ media: "WEB", year: 2018 }] }],
    88,
  );
  assert.notEqual(album?.matched, true);
});

test("Thirst against Thirst (Deluxe) with a different track count is a review", () => {
  for (const title of ["Thirst (Deluxe)", "Thirst (Deluxe Edition)", "Thirst (Bonus Track Version)"]) {
    const match = findBestMatch({
      artist: "Reid Willis",
      title: "Thirst",
      year: 2018,
      media: "WEB",
      releaseType: "EP",
      fileCount: 4,
      size: 80_000_000,
    }, [{
      artist: "Reid Willis",
      title,
      year: 2018,
      releaseType: "EP",
      editions: [{ label: "", media: "WEB", year: 2018, fileCount: 7, size: 140_000_000 }],
    }], 88);
    assert.equal(match?.review, true, title);
    assert.notEqual(match?.matched, true, title);
    assert.ok(match.evidence.includes("different edition"), title);
    assert.equal(match.group.title, title);
  }
  for (const title of ["Thirst (Expanded Edition)", "Thirst (Remastered)", "Thirst (Remastered 2018)"]) {
    const match = findBestMatch({
      artist: "Reid Willis",
      title: "Thirst",
      year: 2018,
      media: "WEB",
      releaseType: "EP",
    }, [{
      artist: "Reid Willis",
      title,
      year: 2018,
      releaseType: 5,
      editions: [{ label: "", media: "WEB", year: 2018 }],
    }], 88);
    assert.equal(match?.matched, true, title);
    assert.equal(match.group.title, title);
  }
});

test("Home does not match Home - EP by a different artist", () => {
  const match = findBestMatch({
    artist: "Reid Willis",
    title: "Home",
    year: 2018,
    media: "WEB",
  }, [{
    artist: "Someone Else",
    title: "Home - EP",
    year: 2018,
    releaseType: "EP",
    editions: [{ label: "", media: "WEB", year: 2018, fileCount: 1, size: 20_000_000 }],
  }], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
});

test("the same track count and size is a review when the edition has no label", () => {
  const match = findBestMatch({
    artist: "Reid Willis",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "Album",
    fileCount: 4,
    size: 80_000_000,
  }, [{
    artist: "Reid Willis",
    title: "Another Record",
    year: 2018,
    editions: [{ label: "", media: "WEB", year: 2018, catalogueNumber: "", fileCount: 4, size: 83_000_000 }],
  }], 88);
  assert.equal(match?.review, true);
  assert.notEqual(match?.matched, true);
  assert.ok(match.evidence.includes("same track count and size"));
});

test("same artist and year with a different track count and size is not a match", () => {
  const match = findBestMatch({
    artist: "Yair Dalal",
    title: "Samar",
    year: 1997,
    media: "CD",
    fileCount: 8,
    size: 250_000_000,
  }, [{
    artist: "Yair Dalal",
    title: "Desert Wind",
    year: 1997,
    editions: [{ media: "CD", year: 1997, fileCount: 14, size: 900_000_000 }],
  }], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
});

test("Cyrillic and Greek titles match their Latin spellings", () => {
  assert.ok(titleSimilarity("Sputnik", "Спутник") >= 88);
  assert.ok(titleSimilarity("Agapi", "Αγάπη") >= 88);
  const cyrillic = findBestMatch(
    { artist: "Example Artist", title: "Sputnik", year: 2001, media: "CD" },
    [{ artist: "Example Artist", title: "Спутник", year: 2001, editions: [{ media: "CD", year: 2001 }] }],
    88,
  );
  assert.equal(cyrillic?.matched, true);
  const greek = findBestMatch(
    { artist: "Example Artist", title: "Agapi", year: 2001, media: "WEB" },
    [{ artist: "Example Artist", title: "Αγάπη", year: 2001, editions: [{ media: "WEB", year: 2001 }] }],
    88,
  );
  assert.equal(greek?.matched, true);
});

test("Joshua Abrams Trio Live does not match Joshua Abrams Live from another year", () => {
  const match = findBestMatch(
    { artist: "Joshua Abrams Trio", title: "Live (2019)", year: 2019, media: "WEB" },
    [{ artist: "Joshua Abrams", title: "Live (2015)", year: 2015, media: "WEB", groupId: 11 }],
    88,
  );
  assert.notEqual(match?.matched, true);
  assert.equal(match?.review, true);
});

test("Joshua Abrams Natural Information Society matches Joshua Abrams when the year is 2012", () => {
  const match = findBestMatch(
    { artist: "Joshua Abrams Natural Information Society", title: "Represencing", year: 2012, media: "WEB" },
    [{ artist: "Joshua Abrams", title: "Represencing", year: 2012, media: "WEB", groupId: 12 }],
    88,
  );
  assert.equal(match?.matched, true);
  assert.equal(match.group.groupId, 12);
});

test("Thirst - EP typed EP against Thirst typed Album is a review", () => {
  const match = findBestMatch({
    artist: "Reid Willis",
    title: "Thirst - EP",
    year: 2018,
    media: "WEB",
    releaseType: "EP",
    fileCount: 4,
    size: 80_000_000,
  }, [{
    artist: "Reid Willis",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "Album",
    groupId: 44,
    editions: [{ label: "", media: "WEB", year: 2018, fileCount: 4, size: 82_000_000 }],
  }], 88);
  assert.equal(match?.review, true);
  assert.equal(match?.releaseTypeReview, true);
  assert.notEqual(match?.matched, true);
  assert.equal(match.group.title, "Thirst");
});

test("Thirst - EP against Thirst by a different artist stays unmatched", () => {
  const match = findBestMatch({
    artist: "Reid Willis",
    title: "Thirst - EP",
    year: 2018,
    media: "WEB",
    releaseType: "EP",
  }, [{
    artist: "Someone Else",
    title: "Thirst",
    year: 2018,
    media: "WEB",
    releaseType: "Album",
    groupId: 45,
  }], 88);
  assert.notEqual(match?.matched, true);
  assert.notEqual(match?.review, true);
  assert.notEqual(match?.releaseTypeReview, true);
});
