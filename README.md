# Gaplist

Find music that's on streaming services and still missing from music trackers.

Gaplist picks up releases from Deezer, checks them on Redacted, Orpheus, and DIC, and shows you the ones that aren't there yet. Those are the gaps worth filling.

## What's inside

- **Discover** finds releases by artist, year, release type, and TIDAL quality. Pick the trackers you want checked.
- **Compare** finds FLAC releases on one tracker that have no FLAC on another, and gives you RedCurry commands ready to copy.
- **Lists** holds the releases you want to upload, with notes and marks for uploaded or skipped.
- **History** keeps your past searches and comparisons so you can open them again.

Each result comes with links to Deezer, TIDAL, Qobuz, and other stores, plus a 16-bit or 24-bit badge when TIDAL has that information. You can export results and lists as CSV, either all releases or only the selected ones.

Compare appears in the menu once access is saved for both Redacted and Orpheus.

Matching is approximate, so give the tracker a quick look before you upload.

## Getting started

You'll need Docker. The `stable` branch follows the latest release.

```bash
git clone --branch stable https://github.com/gaplist/gaplist.git
cd gaplist
docker compose up -d --build
```

You can also use the released image, `ghcr.io/gaplist/gaplist:latest`. Pushes to `master` publish `ghcr.io/gaplist/gaplist:alpha`.

Open http://127.0.0.1:3847. The first visit walks you through adding tracker access. You can skip it and add keys later on the Settings page.

To require a password, copy `.env.example` to `.env` and set `GAPLIST_PASSWORD`.

Settings live in `config/config.json`. See [docs/configuration.md](docs/configuration.md) for the settings, ports, and folders.

## Using it

### Discover

1. Enter an artist, or leave it blank for anything. Separate several artists with semicolons.
2. Choose how many releases to check, a year or year range, release types, and trackers.
3. Press **Discover**. Check **Run in background** if you want to keep using the app while it runs.

Results land in **New releases**, **Tracker differences**, **Excluded**, and **Unverified**. **Missing FLAC** shows up when a matched release is on a tracker without a FLAC copy.

Select releases to add them to a list, mark them, or check them again. The **•••** menu on a release has the same actions for that one release, plus notes and **Copy release details**.

### Compare

1. Pick the tracker that has the FLAC under **FLAC releases on**, and the tracker to check under **Missing FLAC on**.
2. Choose how many releases to check and how far back to skip recent uploads. The default skips the past week.
3. **More options** narrows things by artist, release year, or media.
4. Press **Compare**.

Source releases are picked at random. Releases already checked in an earlier comparison of the same two trackers are left out next time.

Each result links to the FLAC torrent on the source tracker. Select releases, then open **Actions**. **Download torrent** saves the source torrent file, and several selected releases are saved together in one ZIP file. **View RedCurry command** shows their RedCurry commands. Gaplist doesn't run RedCurry or upload anything.

Select results and choose **Add to list**, then pick the list you want. Comparisons show up in History with the label **Compare**.

Before uploading, check the destination tracker and see whether the source torrent asks you to keep the release exclusive.

### Lists and History

On **Lists**, you can create, rename, and delete lists, set releases to planned, uploaded, or skipped, add notes, check releases again, and export.

**History** shows searches and comparisons. Open one to see its results. You can stop a running search there or delete a finished one.

## Rate limits

Gaplist stays under each service's request limit.

| Service | Limit | Gaplist uses |
| --- | --- | --- |
| Redacted | 10 requests per 10 seconds | 10 per 10.5 seconds, like RedCurry |
| Orpheus | balance based on endpoint costs | follows the endpoint costs and remaining balance reported by Orpheus, like RedCurry |
| DIC | kept within 5 requests per 10 seconds | 4 per 10 seconds |
| Deezer | 50 requests per 5 seconds | 40 per 5 seconds |
| MusicBrainz | 1 request per second | 1 per 1.1 seconds |
| iTunes Search | about 20 requests per minute | 18 per minute |
| Discogs | 60 requests per minute | 50 per minute |

## Updating

Stay on the `stable` branch for updates.

```bash
git switch stable
git pull
docker compose up -d --build
```

To stop it:

```bash
docker compose down
```

## Tests

```bash
docker compose run --rm --entrypoint node gaplist --test "tests/*.test.js"
```

## Project layout

```
.github/      GitHub Actions and Dependabot
docs/         Configuration
CONTRIBUTING.md
LICENSE       Apache License 2.0
docker/       Container entrypoint
src/gaplist/  Server and application code
tests/        Tests
webui/        Web interface
```
