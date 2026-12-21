#!/bin/sh
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
CONFIG_DIR="$(dirname "$GAPLIST_CONFIG")"

case "$PUID" in
  ''|*[!0-9]*) echo "PUID must be a number. Using 1000." >&2; PUID=1000 ;;
esac
case "$PGID" in
  ''|*[!0-9]*) echo "PGID must be a number. Using 1000." >&2; PGID=1000 ;;
esac

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$CONFIG_DIR" "$GAPLIST_DATA"

  if [ ! -e "$GAPLIST_CONFIG" ]; then
    cp /app/config.example.json "$GAPLIST_CONFIG"
    chmod 600 "$GAPLIST_CONFIG"
    echo "Created $GAPLIST_CONFIG from config.example.json"
  elif [ ! -f "$GAPLIST_CONFIG" ]; then
    echo "$GAPLIST_CONFIG is not a file. Mount the config folder as a directory." >&2
    exit 1
  fi

  chown -R "$PUID:$PGID" "$CONFIG_DIR" "$GAPLIST_DATA" || true
  chmod 600 "$GAPLIST_CONFIG" 2>/dev/null || true
  chmod 700 "$GAPLIST_DATA" 2>/dev/null || true
  for secret in session-secret session-state.json; do
    if [ -f "$GAPLIST_DATA/$secret" ]; then
      chmod 600 "$GAPLIST_DATA/$secret" 2>/dev/null || true
    fi
  done
  exec su-exec "$PUID:$PGID" "$@"
fi

mkdir -p "$CONFIG_DIR" "$GAPLIST_DATA"
if [ ! -f "$GAPLIST_CONFIG" ] && [ ! -e "$GAPLIST_CONFIG" ]; then
  cp /app/config.example.json "$GAPLIST_CONFIG" 2>/dev/null || echo "Could not create $GAPLIST_CONFIG. Check the permissions of the config folder." >&2
  chmod 600 "$GAPLIST_CONFIG" 2>/dev/null || true
fi
if [ -e "$GAPLIST_CONFIG" ] && [ ! -f "$GAPLIST_CONFIG" ]; then
  echo "$GAPLIST_CONFIG is not a file. Mount the config folder as a directory." >&2
  exit 1
fi
if [ ! -w "$CONFIG_DIR" ] || { [ -f "$GAPLIST_CONFIG" ] && [ ! -w "$GAPLIST_CONFIG" ]; }; then
  echo "The config folder or $GAPLIST_CONFIG cannot be written by user $(id -u). Settings will be read-only." >&2
fi
if [ ! -w "$GAPLIST_DATA" ]; then
  echo "The data folder $GAPLIST_DATA cannot be written by user $(id -u). History and saved links cannot be stored." >&2
fi

exec "$@"
