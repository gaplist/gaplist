[![Test](https://github.com/gaplist/gaplist/actions/workflows/test.yml/badge.svg?branch=master)](https://github.com/gaplist/gaplist/actions/workflows/test.yml)
[![Docker](https://github.com/gaplist/gaplist/actions/workflows/docker.yml/badge.svg?branch=master)](https://github.com/gaplist/gaplist/actions/workflows/docker.yml)
[![Release](https://img.shields.io/github/v/release/gaplist/gaplist)](https://github.com/gaplist/gaplist/releases)
[![License](https://img.shields.io/github/license/gaplist/gaplist)](LICENSE)

# 💿 Gaplist

Find music that's on streaming services and still missing from music trackers.

Gaplist picks up releases from Deezer, checks them on Redacted, Orpheus, and DIC, and shows you the ones that aren't there yet. Those are the gaps worth filling.

![Gaplist discovery results in grid view](docs/images/discover.png)

## ✨ What's inside

- **Discover** finds releases by artist, year, release type, and TIDAL quality. Pick the trackers you want checked.
- **Compare** finds FLAC releases on one tracker that have no FLAC on another.
- **Transcode** finds 24-bit FLAC editions on Redacted that still have no 16-bit FLAC, so you can make one with caesura.
- **Fillable** finds open Redacted requests that one of your uploads can fill. You open the request and paste the torrent permalink yourself.
- **Snipe** finds open Redacted requests that someone else's upload already fills. You open the request and paste the torrent permalink yourself.
- **Check my uploads** looks through your Redacted and Orpheus FLAC uploads for the same release in another group, or another matching FLAC in the same group.
- **Lists** holds the releases you want to upload, with notes and marks for uploaded or skipped.
- **History** keeps your past searches and comparisons so you can open them again.
- **Upload rules** flags releases on the Do Not Upload lists of Redacted and Orpheus.

Each result comes with links to Deezer, TIDAL, Qobuz, and other stores, plus a 16-bit or 24-bit badge when TIDAL has that information. You can export results and lists as CSV, either all releases or only the selected ones.

Compare appears in the menu once access is saved for both Redacted and Orpheus. Uploads appears once Redacted or Orpheus access is saved. Transcode, Fillable, and Snipe appear once a Redacted API key is saved.

Matching is approximate, so give the tracker a quick look before you upload.

## 🐳 Getting started

You'll need Docker.

### Docker Compose

Create a folder for Gaplist, save this as `docker-compose.yml` inside it, and start it:

```yaml
services:
  gaplist:
    image: ghcr.io/gaplist/gaplist:stable
    container_name: gaplist
    environment:
      - TZ=America/Chicago
      - GAPLIST_PASSWORD=${GAPLIST_PASSWORD:-}
      - GAPLIST_TRUST_PROXY=${GAPLIST_TRUST_PROXY:-}
      - GAPLIST_ALLOWED_HOSTS=${GAPLIST_ALLOWED_HOSTS:-}
    volumes:
      - ./config:/config
      - ./data:/data
    ports:
      - 127.0.0.1:3847:3847
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

The logging settings keep the container log to three files of 10 MB.

```bash
docker compose up -d
```

### From the source

The `stable` branch follows the latest release. Build the image from that source, then start it:

```bash
git clone --branch stable https://github.com/gaplist/gaplist.git
cd gaplist
docker build -t ghcr.io/gaplist/gaplist:stable .
docker compose up -d
```

### Docker images

The images are on the [GitHub Container Registry](https://github.com/gaplist/gaplist/pkgs/container/gaplist).

| Image | Follows |
| --- | --- |
| `ghcr.io/gaplist/gaplist:stable` | The latest release |
| `ghcr.io/gaplist/gaplist:alpha` | The newest changes, before a release |

```bash
docker pull ghcr.io/gaplist/gaplist:stable
```

### First visit

Open http://127.0.0.1:3847. The first visit walks you through adding tracker access. You can skip it and add keys later on the Settings page.

A login password is optional. To require one, create a `.env` file next to `docker-compose.yml` with this line, using your own password:

```
GAPLIST_PASSWORD=your-password
```

The Compose file passes that value to the container, and leaving it empty keeps login off.

The port is published on `127.0.0.1`, so Gaplist opens only on the machine running Docker. To open it from other machines on your network, change the port line to `3847:3847` and set a password. Reverse proxy settings are in [docs/configuration.md](docs/configuration.md).

Settings live in `config/config.json`. See [docs/configuration.md](docs/configuration.md) for the settings, ports, and folders.

See what Gaplist is doing with:

```bash
docker compose logs -f gaplist
```

The log shows startup, discovery searches, comparisons, transcode searches, and upload checks as they start and finish, releases found, errors, and history being saved.

## 🔎 Using it

### Discover

1. Enter an artist, or leave it blank for anything. Separate several artists with semicolons.
2. Choose how many releases to check, a year or year range, release types, and trackers.
3. Press **Discover**. Check **Run in background** if you want to keep using the app while it runs.

Results land in **New releases**, **Tracker differences**, **Excluded**, **Unverified**, and **Possible duplicates**. **Missing FLAC** shows up when a matched release is on a tracker without a FLAC copy.

**Unverified** holds checks Gaplist could not confirm, such as a title score near the match cutoff or a failed tracker request. **Possible duplicates** holds review results, with the other group, scores, and evidence. Check **Checked, not a duplicate** after you look, and that tracker check counts as missing. The mark is saved with the run. The release then moves to **New releases** if every selected tracker is missing it. Open **Why is this missing?** on a missing or review result to see the searches and the closest groups.

Releases on the Do Not Upload lists of Redacted and Orpheus go to **Excluded**, marked **Do Not Upload**. Releases that might be on those lists stay in place with a **Possible Do Not Upload match** warning. Releases on the upload blocklist, or whose Bandcamp description says the music is generated, go to **Excluded** and are marked **Hidden**. Check the tracker's rules before uploading.

Select releases to add them to a list, mark them, or check them again. The **•••** menu on a release has the same actions for that one release, plus notes and **Copy release details**.

### Compare

1. Pick the tracker that has the FLAC under **FLAC releases on**, and the tracker to check under **Missing FLAC on**.
2. Choose how many releases to check and how far back to skip recent uploads. The default skips the past week.
3. **More options** narrows things by artist, release year, or media.
4. Press **Compare**.

Source releases are picked at random. Releases already checked in an earlier comparison of the same two trackers are left out next time.

Each result links to the FLAC torrent on the source tracker. Select missing releases, then open **Actions** to use **Copy torrent ID** or **Download torrent**. A possible duplicate can be selected after you check **Checked, not a duplicate**. That mark is saved with the comparison.

Select results and choose **Add to list**, then pick the list you want. Comparisons show up in History with the label **Compare**.

Releases blocked by the destination tracker's Do Not Upload list move to **Unverified**. Possible Do Not Upload matches stay in the results with a warning.

A confident FLAC match stays out of the results. A title score near the match cutoff goes to **Unverified**. A review result goes to **Possible duplicate**, with the other group, scores, and evidence. Open **Why is this missing?** on a missing, Missing FLAC, or review result to see the searches and the closest groups.

Each result has a **•••** menu with a site log link for the destination tracker: **Check RED site log** when the destination is Redacted, and **Check OPS site log** when the destination is Orpheus. Check for earlier deletions before uploading.

Results also show signs that a release can be trusted:
- WEB releases from 2023 on are checked for a Discogs or MusicBrainz entry, or a physical release. A warning appears when none is found.
- The result says whether the artist already has older releases on the destination tracker. An artist that tracker has never seen, with a WEB release from 2023 on, is marked high risk.
- The source torrent's age and number of snatches are shown.
- Open requests that match the release are linked, with the bounty and what the request wants.

Compare shows 5 results at a time. Warnings are grouped on each result. **Only show results with no warnings** leaves out results that have any of these.

Releases on the upload blocklist, or whose Bandcamp description says the music is generated, are hidden. Open the hidden section and check **Show hidden results** to see them. Copied torrent IDs and downloaded torrents leave out hidden and blocked releases.

Warnings also appear for:
- signs of generated music, such as a company name as the artist, a store page with no credits or supporters, or a seasonal title
- credits that differ from the store page, such as **Source lists Various Artists, Bandcamp lists Roxane Genot**, and self-titled releases
- a source description that shows the uploader made the 16-bit files from the 24-bit files
- vinyl rips, which can have skips and channel problems

The blocklist is `config/upload-blocklist.json`. It has `artists`, `labels`, and `problematicLabels`. Add the problematic labels from the tracker's rules to `problematicLabels`.

Before uploading, check the destination tracker and see whether the source torrent asks you to keep the release exclusive.

### Transcode

Open **Transcode** to find a 24-bit FLAC whose edition has no 16-bit FLAC. The work after that happens outside Gaplist.

1. Save a Redacted API key on **Settings**. qBittorrent is optional. Enter the WebUI address, username, and password, and save them only after the login test succeeds. A blank field keeps the value already saved.
2. Open **Transcode**. **My seeding torrents** is on by default, because those files are already on disk. Add **Browse** to mix recent and older 24-bit FLAC groups, and filter that browse by one or more media types, or by year, if you want.
3. Set **New groups to look at** (40 by default, 1000 at most) and **Redacted calls this run** (2000 by default, 50 at least), then press **Find opportunities**. The group number limits new groups only. Earlier opportunities and due rechecks are counted separately. Browse checks each page as it goes, so opportunities can appear while listing is still running. Check **Run in background** if you want to keep using Gaplist while a long search runs.
4. Read the row. It shows the edition, the 16-bit rate caesura would use, the folder name, and the longest path. **Copy torrent ID** copies the 24-bit source.
5. Do the checklist below in caesura, your tagger, and Redacted. Gaplist does not convert the files or upload them.
6. Press **Skip** to hide a row, or **Mark as uploaded** after the 16-bit is up. Tick several rows to skip or mark them together. Later runs leave those 24-bit torrents out. They also leave an edition out when anyone has uploaded a 16-bit FLAC of that same edition.
7. **Stop** pauses a run. **Resume** continues the same search without repeating rows. If you start a new search instead, unchecked groups from the stopped run are checked first. A Redacted or qBittorrent 429 or timeout pauses the run the same way. **Reset checked groups** saves a backup first and keeps marked uploads, skips, and groups waiting from an earlier run.

The checklist on each kept row is:

1. Convert it with caesura.
2. Confirm the output is 16-bit at the rate shown on the row, with `sox --i` or `metaflac`. That rate is 44.1 kHz from 44.1, 88.2, or 176.4, and 48 kHz from 48, 96, or 192.
3. Run a spectral check and caesura's verify step.
4. Confirm the tags carried over and the paths are under 180 characters.
5. Upload it to the same RED group and edition with Add Format, and note the conversion in the release description.
6. Add the new torrent to the client, pointed at the converted files.

A row is kept only when that edition has no 16-bit FLAC. The same group can still show a 24-bit remaster when the 16-bit belongs to a different media, year, label, catalogue number, or edition title. If that 16-bit is later deleted, the next run shows the 24-bit again. Reported, trumpable, lossy-master, and lossy-web torrents are left out, with the reason under **Excluded**. A vinyl 24-bit stays, with a reminder to check for clicks and pops before converting. Do Not Upload blocks, the upload blocklist, and generated-content matches are left out too. A seeding torrent Redacted no longer has is skipped. A path longer than 180 characters is left out. Copy torrent ID skips those.

A torrent description, release description, or group comment that mentions upsampled, upconverted, fake 24, padded, or a 16-bit source is shown on the row, as is an unusual rate such as 32 kHz, or 24-bit at 44.1 kHz from a WEB store known for upsampling. A WEB release also warns when Qobuz, Deezer, Bandcamp, or a similar store link sells a 16-bit version, since that official file can trump a conversion. Open requests that a 16-bit of the edition would fill are linked.

If the qBittorrent WebUI is saved, a seeding row is checked against that client. **Seeding, files present** means the info hash is complete and not in an error or missing-files state, so the music is already on disk. **In client, incomplete** and **Not in client** are still listed. The info hash comes from the group when Redacted includes it. If it does not, Gaplist reads that one torrent file in memory, hashes it, and drops the bytes. The file is not saved, and nothing is added to the client.

Redacted's better list is not used: its API lists torrents missing an MP3 V0 or 320, not a 16-bit FLAC. The search stays inside Redacted's rate limit of 10 requests every 10.5 seconds, backs off on HTTP 429, and stops after a capped number of API calls. Candidates that are still open are checked again, before new groups, so a new 16-bit is noticed. Groups that are already decided for another reason are skipped. The latest search stays on this page.

### Fillable

Open **Fillable** to see open Redacted requests that one of your uploads can fill. Gaplist does not fill the request. Open it on Redacted and paste the torrent permalink yourself.

1. Save a Redacted API key on **Settings**.
2. Leave **Uploads from the last N days** at 90, or set 0 to look at every upload.
3. Press **Find fillable requests**. **Stop** pauses a run. **Resume** continues it.
4. Each row shows the request, the bounty, the requirements, and your torrent's edition. **Open request** opens Redacted. **Copy permalink** copies `https://redacted.sh/torrents.php?torrentid=` and the torrent ID.
5. **Almost** lists torrents that miss one requirement, with that missing requirement.

### Snipe

Open **Snipe** to see open Redacted requests that an existing torrent on the site already fills. Gaplist does not fill the request. Check Redacted's request rules, then open the request and paste the torrent permalink yourself.

1. Save a Redacted API key on **Settings**.
2. Leave the order at highest bounty first, or pick newest, oldest, or random. Optional filters are minimum bounty, media, and format. **Requests to check this run** defaults to 100.
3. Press **Find snipeable requests**. A run checks that many requests, then stops. **Stop** pauses a run. **Resume** or the next search continues where it left off. **Start from the top** begins again at the first request.
4. Each row shows the bounty, the request, the requirements, the torrent's edition, the uploader, and the upload age. **Open request** opens Redacted. **Copy permalink** copies `https://redacted.sh/torrents.php?torrentid=` and the torrent ID.
5. **Wait** lists matching torrents that are still inside the grace period, with **fillable in Xh**. Your own uploads stay on Fillable.

### Check my uploads

1. Open **Uploads**.
2. Pick Redacted, Orpheus, or both.
3. Press **Check uploads**.

Gaplist lists the uploads for the saved Redacted or Orpheus account and checks the FLAC ones. It looks for the same release in another group, or another FLAC in the same group with the same media, encoding, edition year, and label. MP3-only groups are skipped. Flagged uploads show the other group or torrent, scores, and evidence. The page only reads tracker data.

Later runs skip groups whose uploaded torrents have not changed. **Stop** pauses a run, and **Resume** continues it, including after Gaplist was restarted. The latest check stays on this page. It is not listed in History. Open the linked groups before you do anything with a flagged upload.

### Matching

A match needs a close title and artist, usually title 88 and artist 82. Titles of four characters or fewer need 96. Before that comparison, a trailing EP or Single is set aside, in forms such as `- EP`, `EP`, `(EP)`, `[EP]`, `- Single`, and `(Single)`. The original title stays on the row. When both releases are an EP, or both are a Single, and those remaining titles match, the artist match is enough. An album and an EP with the same name stay apart. `(Deluxe)`, `(Deluxe Edition)`, `(Expanded Edition)`, `(Remastered)`, `(Remastered YYYY)`, and `(Bonus Track Version)` are also set aside for the title. A Deluxe or bonus-track suffix is still a different edition, so it goes to review instead of a match. Composer prefixes, punctuation, and classical number markers or ranges are ignored when the titles are compared. Titles in Hebrew, Arabic, Cyrillic, Greek, and Chinese, Japanese, or Korean are transliterated first. Hebrew and Arabic titles are also compared without vowels, so Samar matches סמר. A Latin name already written in brackets is used as written. A **Presents** prefix is ignored when it matches the label, artist, or a credited name. Live titles with the same artist and date can match. Compact dates such as `51923` count only when the title contains `live`.

A distinctive catalogue number, or a UPC, with an overlapping year counts as a match even when the titles or artists differ. The catalogue number needs at least four characters and a digit, so values such as II, 1, CD, and LP do not count. When the title and artist scores are both under 50, that catalogue match also needs the same label or a matching UPC. The same identifier with a different year goes to review. The same artist, year, label, and media with a different title also goes to review. The same artist, year, and media, with the same number of audio files and a total size within 5%, goes to review even when the label is missing. On an artist with fewer than 50 releases, a title in another script with the same year and media goes to review. A contained multi-word title by the same artist goes to review. A different catalogue number keeps two releases apart, even when the label and year match. Labels ignore words such as Records and Ltd, a leading The, and text after a comma. A title score near the cutoff goes to **Unverified**.

Review evidence can say same catalogue number, same UPC, same file name, same label and year, same track count and size, different edition, different script, title contained, or same live date.

### Lists and History

On **Lists**, you can create, rename, and delete lists, set releases to planned, uploaded, or skipped, add notes, check releases again, and export.

**History** shows searches and comparisons. Open one to see its results. You can stop a running search there or delete a finished one. Upload checks stay on the Uploads page.

## ⏱️ Rate limits

Gaplist stays under each service's request limit.

| Service | Limit | Gaplist uses |
| --- | --- | --- |
| Redacted | 10 requests per 10 seconds | 10 per 10.5 seconds |
| Orpheus | balance based on endpoint costs | follows the endpoint costs and remaining balance reported by Orpheus |
| DIC | kept within 5 requests per 10 seconds | 4 per 10 seconds |
| Deezer | 50 requests per 5 seconds | 40 per 5 seconds |
| MusicBrainz | 1 request per second | 1 per 1.1 seconds |
| iTunes Search | about 20 requests per minute | 18 per minute |
| Discogs | 60 requests per minute | 50 per minute |

A tracker lookup starts with the artist, then contributors, catalogue number, file name, title, and label with year. Browse searches read up to 2 pages. The lookup stops as soon as it finds a definite match. A review result does not stop the later searches. If a tracker returns HTTP 429, Gaplist waits and tries again. Search order and request cost are in [docs/configuration.md](docs/configuration.md).

## 🔄 Updating

With the image from the container registry:

```bash
docker compose pull
docker compose up -d
```

From the source, stay on the `stable` branch:

```bash
git switch stable
git pull
docker build -t ghcr.io/gaplist/gaplist:stable .
docker compose up -d
```

New versions are listed on the [releases page](https://github.com/gaplist/gaplist/releases).

To stop it:

```bash
docker compose down
```

## 🧪 Tests

```bash
node --test "tests/*.test.js"
```

To replay one lookup from a clone, with Redacted and Orpheus access saved in `config/config.json`:

```bash
npm run explain -- --source orpheus --target redacted --torrent 3329484
```

That prints the searches, the closest groups, and the verdict. `3329484` is an example Orpheus torrent ID. Add `--save-fixtures path.json` to write the tracker responses, with keys, passkeys, authkeys, announce URLs, and user IDs stripped.

With Docker already running:

```bash
docker compose exec gaplist node src/gaplist/explain.js --source orpheus --target redacted --torrent 3329484
```

[docs/configuration.md](docs/configuration.md) has the replay options.

## 💬 Issues

Found a bug or have an idea? Open an [issue](https://github.com/gaplist/gaplist/issues/new/choose). [CONTRIBUTING.md](CONTRIBUTING.md) has the details. Leave API keys, tokens, cookies, and passwords out of issues.

Report security problems privately through [security advisories](https://github.com/gaplist/gaplist/security/advisories/new). [SECURITY.md](SECURITY.md) has the details.

## Project layout

```
.github/      GitHub Actions, Dependabot, and issue templates
docs/         Configuration and the README screenshot
CONTRIBUTING.md
SECURITY.md   Security policy
LICENSE       Apache License 2.0
docker/       Container entrypoint
src/gaplist/  Server and application code
tests/        Tests
webui/        Web interface
```

## License

Gaplist is available under the [Apache License 2.0](LICENSE).

You're responsible for what you upload and for following each tracker's rules.
