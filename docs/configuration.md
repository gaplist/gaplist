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

## upload-blocklist.json

`config/upload-blocklist.json` lists artists and labels to hide from results.

| Key | What it does |
| --- | --- |
| `artists` | Artist names to hide |
| `labels` | Labels to hide. A label also matches when it starts with the listed name, such as `Milieu Music Digital` for `Milieu Music` |
| `problematicLabels` | Labels that get a warning |

Gaplist creates the file with starting entries when it is missing. Changes apply the next time results are shown.

## Docker

To set a login password, create a `.env` file next to `docker-compose.yml` and add `GAPLIST_PASSWORD=your-password`. If you cloned the repository, you can copy `.env.example` to `.env` instead.

| Variable | Default | What it does |
| --- | --- | --- |
| `GAPLIST_PASSWORD` | empty | Password for the login page. Leave it empty for no login |
| `GAPLIST_TRUST_PROXY` | empty | Set to `true` when Gaplist is behind a reverse proxy, so failed logins are counted for each visitor's address from `X-Forwarded-For` |
| `GAPLIST_ALLOWED_HOSTS` | empty | Extra host names that can open Gaplist, separated by commas. Use this for a domain name such as `gaplist.example.com`. `localhost`, `127.0.0.1`, `::1`, IP addresses, and this machine's host name are always allowed |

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

`ghcr.io/gaplist/gaplist:stable` follows the latest release. `ghcr.io/gaplist/gaplist:master` follows the `master` branch.

`GAPLIST_PASSWORD=${GAPLIST_PASSWORD:-}` passes the optional password from `.env` into the container. Leave it in the Compose file so a password set in `.env` is used.

To build the image from the source in this folder, run `docker build -t ghcr.io/gaplist/gaplist:stable .` before starting Compose.

See the container log with `docker compose logs -f gaplist`.

| Folder | Contents |
| --- | --- |
| `/config` | `config.json` |
| `/data` | History, comparisons, marks, lists, notes, saved links, and the login session secret |

To store those folders somewhere else, change the paths on the left of the volume lines. To use another host port, change the port number before `:3847`, such as `127.0.0.1:8080:3847`.

The port line `127.0.0.1:3847:3847` allows only the machine running Docker to open Gaplist. To reach it from other machines on your network, change the line to `3847:3847` and set `GAPLIST_PASSWORD`.

If a reverse proxy such as Nginx Proxy Manager sits in front of Gaplist, set `GAPLIST_TRUST_PROXY=true` in the `.env` file. If the proxy runs on another machine, use `3847:3847` for the port line and set `GAPLIST_PASSWORD`. Login lockouts then use the visitor address that the proxy reports. Leave it unset when Gaplist is reached directly, because a visitor could otherwise send a made-up address. This supports one trusted proxy. With two proxies in a row, such as Cloudflare in front of Nginx Proxy Manager, the address recorded is the one added by the last proxy.

If you open Gaplist with a domain name, add that name to `GAPLIST_ALLOWED_HOSTS` in the `.env` file, for example `GAPLIST_ALLOWED_HOSTS=gaplist.example.com`. Separate several names with commas. Requests that use any other host name are refused. This keeps another website from reaching Gaplist through your browser when no password is set.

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
