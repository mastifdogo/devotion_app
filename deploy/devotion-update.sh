#!/bin/sh
# /usr/local/sbin/devotion-update: the root updater. Installs the newest GitHub
# release of the server. Started by devotion-update.service, which
#   - devotion-update.path starts the moment the server asks (the admin page's
#     Install button, or first boot, writes $CONFIG_DIR/run-now), and
#   - devotion-update.timer starts every night, for automatic updates (on only
#     while $CONFIG_DIR/auto holds the word "on").
# It exits at once unless a check was asked for, or automatic updates are on
# and the last automatic check is more than 20 hours old. Otherwise it:
#
#   1. finds the latest release's tag (github.com's own redirect: no API call,
#      so GitHub's 60-an-hour API limit doesn't apply);
#   2. if it is newer than the installed version: downloads the release and
#      SHA256SUMS into a root-only cache, checks the checksum and the contents;
#   3. copies the database aside (the server stopped), keeps the installed
#      release, runs the new release's own deploy/install.sh, which restarts
#      the server;
#   4. checks the server answers; if not, puts the copy and the database back;
#   5. writes what happened to $STATUS_DIR/status.json.
#
# The server runs unprivileged and only ever *asks*: it writes empty request
# files into CONFIG_DIR, which it owns. This script reads nothing else the
# server wrote, takes the repository from a root-owned file, and checks every
# value.
#
# By hand, as root, to install one particular release (also an older one, to
# go back):   devotion-update v1.2.3
set -eu

APP=devotion
REPO_FILE=/etc/$APP/update-repo          # root's: owner/name (written by install.sh)
ENV_FILE=/etc/$APP/$APP.env
CONFIG_DIR=/var/lib/$APP/update-config   # the server's: run-now, auto
STATUS_DIR=/var/lib/$APP/update-status   # root:$APP 0750: status.json
CACHE_DIR=/var/cache/$APP-update         # root 0700: downloads, the release before, the database copy
DATA_DIR=/var/lib/$APP
CURRENT_LINK=/opt/$APP/current           # -> releases/<version>, with a VERSION file
ARCH=amd64                               # the only one releases are built for
MAX_BYTES=$((300 * 1024 * 1024))
# Test hooks: never set in a container.
HEALTH_URL=${DEVOTION_UPDATE_HEALTH_URL:-}
GITHUB=${DEVOTION_UPDATE_GITHUB:-https://github.com}
[ -n "${DEVOTION_UPDATE_ROOT:-}" ] && {
	r=$DEVOTION_UPDATE_ROOT
	REPO_FILE=$r$REPO_FILE ENV_FILE=$r$ENV_FILE CONFIG_DIR=$r$CONFIG_DIR STATUS_DIR=$r$STATUS_DIR
	CACHE_DIR=$r$CACHE_DIR DATA_DIR=$r$DATA_DIR CURRENT_LINK=$r$CURRENT_LINK
}

log() { echo "$APP-update: $*"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
json_str() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\000-\037')"; }
STARTED=$(now)
CURRENT=unknown
LATEST=""
status() { # state message [installed]
	mkdir -p "$STATUS_DIR"
	tmp=$(mktemp "$STATUS_DIR/.status.XXXXXX")
	printf '{"state":%s,"message":%s,"current":%s,"latest":%s,"installed":%s,"started_at":%s,"finished_at":%s}\n' \
		"$(json_str "$1")" "$(json_str "$2")" "$(json_str "$CURRENT")" "$(json_str "$LATEST")" \
		"$(json_str "${3:-}")" "$(json_str "$STARTED")" "$(json_str "$(case $1 in running) ;; *) now ;; esac)")" >"$tmp"
	chmod 0640 "$tmp" && { chgrp "$APP" "$tmp" 2>/dev/null || true; } && mv "$tmp" "$STATUS_DIR/status.json"
	log "$2"
}
TAG_RE='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'

# --- Was anything asked for? ---------------------------------------------------
wanted=${1:-}
manual=no
if [ -n "$wanted" ]; then
	printf '%s\n' "$wanted" | grep -Eqx "$TAG_RE" || { log "'$wanted' is not a release tag (v1.2.3)"; exit 1; }
	manual=yes
fi
# A request file is deleted before acting on it: a failing update must not be
# started again and again by the .path unit.
if [ -e "$CONFIG_DIR/run-now" ]; then rm -f "$CONFIG_DIR/run-now"; manual=yes; fi
# Left by a server older than 0.6, which named a version and a token: neither is
# used any more, but it still counts as "Install" pressed.
if [ -e "$DATA_DIR/update-request" ]; then rm -f "$DATA_DIR/update-request"; manual=yes; fi
auto=no
# "auto" holds "on" while automatic updates are switched on. Only the exact
# word counts: anything else the server might have written means off.
[ "$(head -c 8 "$CONFIG_DIR/auto" 2>/dev/null | tr -d '\n' || true)" = "on" ] && auto=yes
stamp=$STATUS_DIR/.last-automatic
due=no
if [ "$auto" = yes ] && { [ ! -e "$stamp" ] || [ -n "$(find "$stamp" -mmin +1200 2>/dev/null)" ]; }; then due=yes; fi
if [ "$manual" = no ] && [ "$due" = no ]; then exit 0; fi
mkdir -p "$STATUS_DIR"
[ "$due" = yes ] && touch "$stamp"

CURRENT=$(sed -n 1p "$CURRENT_LINK/VERSION" 2>/dev/null || true)
CURRENT=${CURRENT:-unknown}
case "$CURRENT" in v*) ;; unknown) ;; *) CURRENT=v$CURRENT ;; esac
mkdir -p "$CACHE_DIR" && chmod 0700 "$CACHE_DIR"
work=""
fail() {
	[ -n "$work" ] && rm -rf "$work"
	status error "Update failed: $*"
	exit 1
}

repo=$(head -n1 "$REPO_FILE" 2>/dev/null || true)
echo "$repo" | grep -Eqx '[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}' || fail "no valid repository in $REPO_FILE"

# --- 1. The latest release ------------------------------------------------------
if [ -n "$wanted" ]; then
	LATEST=$wanted
else
	status running "Checking GitHub for a new release of $repo…"
	# github.com answers /releases/latest with a redirect to /releases/tag/<tag>.
	# It skips drafts and pre-releases, and the fixed "lxc-template" release is
	# never marked latest.
	head=$(curl -fsSI --max-time 30 "$GITHUB/$repo/releases/latest") || fail "GitHub could not be reached (or $repo does not exist)"
	loc=$(printf '%s\n' "$head" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p' | tail -n1)
	LATEST=${loc##*/tag/}
	printf '%s\n' "$LATEST" | grep -Eqx "$TAG_RE" || { LATEST=""; fail "$repo has no published release (got '${loc:-nothing}')"; }
	newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "${2#v}" "${1#v}" | sort -V | tail -n1)" = "${1#v}" ]; }
	if ! newer "$LATEST" "$CURRENT"; then status ok "Up to date: $CURRENT is installed, and the newest release is $LATEST."; exit 0; fi
fi

# --- 2. Download and check ------------------------------------------------------
name="$APP-$LATEST-linux-$ARCH.tar.gz"
base="$GITHUB/$repo/releases/download/$LATEST"
work="$CACHE_DIR/$LATEST"
rm -rf "$work" && mkdir -m 0700 "$work"
status running "Downloading $LATEST…"
get() { curl -fsSL --retry 3 --max-time 900 --max-filesize "$MAX_BYTES" -o "$2" "$1"; }
get "$base/SHA256SUMS" "$work/SHA256SUMS" || fail "could not download SHA256SUMS of $LATEST"
get "$base/$name" "$work/$name" || fail "could not download $name"
want=$(awk -v f="$name" '$2 == f || $2 == "*"f { print $1 }' "$work/SHA256SUMS")
got=$(sha256sum "$work/$name" | cut -d' ' -f1)
[ -n "$want" ] && [ "$want" = "$got" ] || fail "$name does not match its checksum in SHA256SUMS"
tar -xzf "$work/$name" -C "$work" --no-same-owner || fail "could not unpack $name"
dir="$work/$APP-$LATEST-linux-$ARCH"
for f in deploy/install.sh VERSION node/bin/node server/src/main.js; do [ -e "$dir/$f" ] || fail "the release is missing $f"; done

# --- 3. Copy the database, keep the release in use, install -----------------------
port=$(sed -n 's/^PORT=//p' "$ENV_FILE" 2>/dev/null | tail -n1)
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:${port:-8787}/api/health}
status running "Copying the database before installing $LATEST…"
rm -rf "$CACHE_DIR/previous" "$CACHE_DIR/database"
mkdir -m 0700 "$CACHE_DIR/database"
systemctl stop "$APP.service" || true
for f in devotion.db devotion.db-wal devotion.db-shm; do
	[ -e "$DATA_DIR/$f" ] || continue
	cp -p "$DATA_DIR/$f" "$CACHE_DIR/database/" || { systemctl start "$APP.service" || true; fail "the database could not be copied, so nothing was installed"; }
done
if [ -e "$CURRENT_LINK/deploy/install.sh" ]; then
	cp -a "$CURRENT_LINK/." "$CACHE_DIR/previous" || { systemctl start "$APP.service" || true; fail "the installed release could not be copied, so nothing was installed"; }
fi

healthy() {
	i=0
	while [ $i -lt 30 ]; do
		sleep 2
		curl -fs --max-time 3 -o /dev/null "$HEALTH_URL" && return 0
		i=$((i + 1))
	done
	return 1
}
# The release before, by its own installer (which also points "current" back at
# it and restarts the server), with the database as it was before.
rollback() {
	[ -e "$CACHE_DIR/previous/deploy/install.sh" ] || return 1
	systemctl stop "$APP.service" || true
	for f in devotion.db devotion.db-wal devotion.db-shm; do rm -f "$DATA_DIR/$f"; done
	for f in "$CACHE_DIR"/database/*; do [ -e "$f" ] && cp -p "$f" "$DATA_DIR/"; done
	SKIP_PIPER=1 sh "$CACHE_DIR/previous/deploy/install.sh"
}

status running "Installing $LATEST…"
if ! (cd "$dir" && sh deploy/install.sh); then
	rollback || true
	fail "the installer of $LATEST failed; $CURRENT was put back"
fi
systemctl start "$APP.service" || true

# --- 4. Did it start? ------------------------------------------------------------
if ! healthy; then
	if rollback; then fail "$LATEST did not start; $CURRENT and its database were put back"; fi
	fail "$LATEST did not start, and there was no earlier release to put back (journalctl -u $APP)"
fi
rm -rf "$work"
work=""
status ok "Installed $LATEST (was $CURRENT)." "$LATEST"
