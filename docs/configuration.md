# Configuration

Settings live in `config/config.json`. Docker settings live in `.env` and `docker-compose.yml`. Most settings can also be changed on the Settings page.

## config.json

The first start creates this file from [`config.example.json`](../config.example.json). It can include `//` and `/* */` comments and trailing commas, and the comments stay when Gaplist saves a setting.

| Key | What it does |
| --- | --- |
| `redactedApiKey` | Redacted API key |
| `orpheusApiKey` | Orpheus API token |
| `dicSessionCookie` | DIC session cookie, the value of the cookie named `session` |
| `discogsToken` | Discogs personal access token |
| `tidalClientId` | TIDAL client ID |
| `tidalClientSecret` | TIDAL client secret |
| `hiddenLinkServices` | Link services to hide. Hidden services are left out of exports. Hidden Apple Music and Discogs links aren't looked up. Discogs stays hidden until a token is saved |
| `historyRetention` | How many finished and stopped discovery runs to keep. Comparisons use the same limit, counted separately |
| `hideMarkedReleases` | `true` leaves uploaded and skipped releases out of new searches |
| `setupCompleted` | Set to `false` to see the setup steps again |

Keys are stored as plain text in `config.json`, so keep the config folder private.

## Docker

To set a login password, create a `.env` file next to `docker-compose.yml` and add `GAPLIST_PASSWORD=your-password`. If you cloned the repository, you can copy `.env.example` to `.env` instead.

| Variable | Default | What it does |
| --- | --- | --- |
| `GAPLIST_PASSWORD` | empty | Password for the login page. Leave it empty for no login |

These can go in the environment section of `docker-compose.yml`:

| Variable | Default | What it does |
| --- | --- | --- |
| `TZ` | `America/Chicago` | Time zone |
| `PUID` | `1000` | User that owns the config and data folders. On TrueNAS SCALE, use `568` |
| `PGID` | `1000` | Group that owns the config and data folders. On TrueNAS SCALE, use `568` |

```yaml
services:
  gaplist:
    image: ghcr.io/gaplist/gaplist:stable
    container_name: gaplist
    environment:
      - TZ=America/Chicago
      - GAPLIST_PASSWORD=${GAPLIST_PASSWORD:-}
    volumes:
      - ./config:/config
      - ./data:/data
    ports:
      - 3847:3847
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

`ghcr.io/gaplist/gaplist:stable` follows the latest release. `ghcr.io/gaplist/gaplist:master` follows the `master` branch.

`GAPLIST_PASSWORD=${GAPLIST_PASSWORD:-}` passes the optional password from `.env` into the container. Leave it in the Compose file so a password set in `.env` is used.

To build the image from the source in this folder, run `docker build -t ghcr.io/gaplist/gaplist:stable .` before starting Compose.

See the container log with `docker compose logs -f gaplist`.

| Folder | Contents |
| --- | --- |
| `/config` | `config.json` |
| `/data` | History, comparisons, marks, lists, notes, saved links, and the login session secret |

To store those folders somewhere else, change the paths on the left of the volume lines. To use another host port, change the first number in the port line, such as `8080:3847`.

The port is open to other machines on your network. Set a password if other people can reach it, or use `127.0.0.1:3847:3847` to allow only the machine running Docker.

Apply changes with:

```bash
docker compose up -d
```

Container logs rotate after three files of 10 MB, as set in `docker-compose.yml`.

## Login

A successful login is remembered for 30 days. **Log out** ends the session. Five failed attempts from one address block more attempts for five minutes.

Over HTTPS, the login cookie is marked HTTPS-only.

## Saved data

In the data folder:

- `tracker-comparison-checked.json` remembers releases checked in earlier comparisons, so later comparisons of the same two trackers skip them.
- `found-releases.json` remembers releases listed as new in earlier runs. **Skip previously found releases** uses it. **Clear history** on the Settings page clears it too.
