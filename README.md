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
- **Lists** holds the releases you want to upload, with notes and marks for uploaded or skipped.
- **History** keeps your past searches and comparisons so you can open them again.
- **Upload rules** flags releases on the Do Not Upload lists of Redacted and Orpheus.

Each result comes with links to Deezer, TIDAL, Qobuz, and other stores, plus a 16-bit or 24-bit badge when TIDAL has that information. You can export results and lists as CSV, either all releases or only the selected ones.

Compare appears in the menu once access is saved for both Redacted and Orpheus.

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
| `ghcr.io/gaplist/gaplist:stable` | The latest release, the same as the `stable` branch |
| `ghcr.io/gaplist/gaplist:master` | The `master` branch, with the newest changes before they're released |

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

The log shows startup, discovery searches and comparisons as they start and finish, releases found, errors, and history being saved.

## 🔎 Using it

### Discover

1. Enter an artist, or leave it blank for anything. Separate several artists with semicolons.
2. Choose how many releases to check, a year or year range, release types, and trackers.
3. Press **Discover**. Check **Run in background** if you want to keep using the app while it runs.

Results land in **New releases**, **Tracker differences**, **Excluded**, and **Unverified**. **Missing FLAC** shows up when a matched release is on a tracker without a FLAC copy.

Releases on the Do Not Upload lists of Redacted and Orpheus go to **Excluded**, marked **Do Not Upload**. Releases that might be on those lists stay in place with a **Possible Do Not Upload match** warning. Releases on the upload blocklist, or whose Bandcamp description says the music is generated, go to **Excluded** and are marked **Hidden**. Check the tracker's rules before uploading.

Select releases to add them to a list, mark them, or check them again. The **•••** menu on a release has the same actions for that one release, plus notes and **Copy release details**.

### Compare

1. Pick the tracker that has the FLAC under **FLAC releases on**, and the tracker to check under **Missing FLAC on**.
2. Choose how many releases to check and how far back to skip recent uploads. The default skips the past week.
3. **More options** narrows things by artist, release year, or media.
4. Press **Compare**.

Source releases are picked at random. Releases already checked in an earlier comparison of the same two trackers are left out next time.

Each result links to the FLAC torrent on the source tracker. Select releases, then open **Actions** to use **Copy torrent ID** or **Download torrent**.

Select results and choose **Add to list**, then pick the list you want. Comparisons show up in History with the label **Compare**.

Releases blocked by the destination tracker's Do Not Upload list move to **Unverified**. Possible matches stay in the results with a warning.

Classical titles that start with a composer, such as **Ravel: The Flute Album**, are compared without that prefix. When the destination has a release by the same artist with the same year and label but a different title, the release goes to **Unverified** with a link to it.

Each result has a site log link for the destination tracker: **Check RED site log** when the destination is Redacted, and **Check OPS site log** when the destination is Orpheus. Check for earlier deletions before uploading.

Results also show signs that a release can be trusted:
- WEB releases from 2023 on are checked for a Discogs or MusicBrainz entry, or a physical release. A warning appears when none is found.
- When the destination is Redacted, the result says whether the artist already has older releases there. An artist Redacted has never seen, with a WEB release from 2023 on, is marked high risk.
- The source torrent's age and number of snatches are shown.
- Open Redacted requests that match the release are linked, with the bounty.

Compare shows 5 results at a time. Mark a release as checked before **Copy torrent ID** or **Download torrent** includes it. A compact **Risk** line lists possible duplicates, generated content, blocklist matches, credit differences, vinyl rips, uploader transcodes, and reported or trumpable source torrents. **Only show results with no warnings** leaves out results that have any of these.

Releases on the upload blocklist, or whose Bandcamp description says the music is generated, are hidden. Open the hidden section and check **Show hidden results** to see them. Copied torrent IDs and downloaded torrents leave out hidden and blocked releases.

Warnings also appear for:
- signs of generated music, such as a company name as the artist, a store page with no credits or supporters, or a seasonal title
- credits that differ from the store page, such as **Source lists Various Artists, Bandcamp lists Roxane Genot**, and self-titled releases
- a source description that shows the uploader made the 16-bit files from the 24-bit files
- vinyl rips, which can have skips and channel problems

The blocklist is `config/upload-blocklist.json`. It has `artists`, `labels`, and `problematicLabels`. Add the problematic labels from the tracker's rules to `problematicLabels`.

Before uploading, check the destination tracker and see whether the source torrent asks you to keep the release exclusive.

### Lists and History

On **Lists**, you can create, rename, and delete lists, set releases to planned, uploaded, or skipped, add notes, check releases again, and export.

**History** shows searches and comparisons. Open one to see its results. You can stop a running search there or delete a finished one.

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
