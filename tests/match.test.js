import test from "node:test";
import assert from "node:assert/strict";
import { findBestMatch, normalizeTitle, titleSimilarity } from "../src/gaplist/lib/match.js";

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

test("keeps a live recording distinct from the studio album", () => {
  const match = findBestMatch(
    { artist: "Nirvana", title: "MTV Unplugged in New York" },
    [{ artist: "Nirvana", title: "Nevermind" }],
    88,
  );
  assert.notEqual(match?.matched, true);
});
