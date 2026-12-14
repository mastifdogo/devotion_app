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
#   1. finds the latest release's tag: through GitHub's API with the
#      read-only token saved on the admin page, which a private repository
#      needs; without one, through github.com's own redirect (no API call, so
#      GitHub's 60-an-hour API limit doesn't apply);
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
# Root 0600: a read-only GitHub token (Contents: read on this repository
# only), needed once the repository is private. The server hands one over by
# writing $CONFIG_DIR/github-token; this script moves it here.
TOKEN_FILE=/etc/$APP/github-token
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
API=${DEVOTION_UPDATE_API:-https://api.github.com}
[ -n "${DEVOTION_UPDATE_ROOT:-}" ] && {
	r=$DEVOTION_UPDATE_ROOT
	REPO_FILE=$r$REPO_FILE ENV_FILE=$r$ENV_FILE TOKEN_FILE=$r$TOKEN_FILE CONFIG_DIR=$r$CONFIG_DIR STATUS_DIR=$r$STATUS_DIR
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
	printf '{"state":%s,"message":%s,"current":%s,"latest":%s,"installed":%s,"started_at":%s,"finished_at":%s,"token":%s}\n' \
		"$(json_str "$1")" "$(json_str "${TOKEN_NOTE:-}$2")" "$(json_str "$CURRENT")" "$(json_str "$LATEST")" \
		"$(json_str "${3:-}")" "$(json_str "$STARTED")" "$(json_str "$(case $1 in running) ;; *) now ;; esac)")" \
		"$(json_str "$([ -s "$TOKEN_FILE" ] && echo saved || echo none)")" >"$tmp"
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
# A GitHub token saved on the admin page's Updates section (or "clear" to remove it): moved
# into the root-only TOKEN_FILE, which the app can't read back. Only a regular
# file is read, and only a string that looks like a token is kept. Saving one
# counts as "Check now", which tries it.
TOKEN_NOTE=""
req=$CONFIG_DIR/github-token
if [ -e "$req" ] || [ -L "$req" ]; then
	t=""
	[ -f "$req" ] && [ ! -L "$req" ] && t=$(head -c 300 "$req" | tr -d ' \t\r\n')
	rm -f "$req"
	manual=yes
	if [ "$t" = clear ]; then
		rm -f "$TOKEN_FILE"
		TOKEN_NOTE="GitHub token removed. "
	elif printf '%s' "$t" | grep -Eqx '[A-Za-z0-9_]{20,255}'; then
		(umask 077 && printf '%s\n' "$t" >"$TOKEN_FILE.tmp") && chmod 0600 "$TOKEN_FILE.tmp" && mv "$TOKEN_FILE.tmp" "$TOKEN_FILE"
		TOKEN_NOTE="GitHub token saved. "
	else
		TOKEN_NOTE="That GitHub token was not saved: it doesn't look like one. "
	fi
	unset t
fi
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
# The token goes in a header file in the root-only cache, never on curl's
# command line (where ps would show it), and only to GitHub's API host: curl
# drops it when the API redirects a download to another host.
TOKEN=$(head -n1 "$TOKEN_FILE" 2>/dev/null | tr -d ' \t\r' || true)
printf '%s' "$TOKEN" | grep -Eqx '[A-Za-z0-9_]{20,255}' || TOKEN=""
AUTH=$CACHE_DIR/.auth
rm -f "$AUTH"
trap 'rm -f "$AUTH"' EXIT
[ -n "$TOKEN" ] && (umask 077 && printf 'Authorization: Bearer %s\n' "$TOKEN" >"$AUTH")
RELEASE_JSON=$CACHE_DIR/release.json
# The release's own Node.js reads the API's JSON (the container has no python3).
NODE=${DEVOTION_UPDATE_NODE:-$CURRENT_LINK/node/bin/node}
[ -x "$NODE" ] || NODE=$(command -v node || echo node)
# release.json's tag, or the API id of one of its assets by name.
rel_field() {
	"$NODE" -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const [what, name] = process.argv.slice(2);
if (what === "tag") console.log(typeof r.tag_name === "string" ? r.tag_name : "");
else { const a = (r.assets || []).find((x) => x.name === name && Number.isInteger(x.id)); console.log(a ? String(a.id) : ""); }' "$RELEASE_JSON" "$@"
}
# The release, through the API: latest, or the tag given (by hand).
api_release() { # path
	code=$(curl -sS -o "$RELEASE_JSON" -w '%{http_code}' --max-time 30 -H @"$AUTH" \
		-H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
		"$API/repos/$repo/releases/$1") || fail "GitHub could not be reached"
	case $code in
	200) ;;
	401) fail "GitHub refused the saved token (it may have expired or been deleted): save a new one under Updates" ;;
	403 | 429) fail "GitHub refused the request ($code): the token may lack Contents read access to $repo, or the hourly limit is used up" ;;
	404) fail "$repo has no such published release, or the saved token can't read it (it needs Contents: read on $repo)" ;;
	*) fail "GitHub answered $code" ;;
	esac
}

repo=$(head -n1 "$REPO_FILE" 2>/dev/null || true)
echo "$repo" | grep -Eqx '[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}' || fail "no valid repository in $REPO_FILE"

# --- 1. The latest release ------------------------------------------------------
if [ -n "$wanted" ]; then
	LATEST=$wanted
	[ -n "$TOKEN" ] && api_release "tags/$LATEST"
elif [ -n "$TOKEN" ]; then
	# With a token: the API (a private repository has no public pages).
	status running "Checking GitHub for a new release of $repo…"
	api_release latest
	LATEST=$(rel_field tag 2>/dev/null) || LATEST=""
	printf '%s\n' "$LATEST" | grep -Eqx "$TAG_RE" || { got=$LATEST; LATEST=""; fail "$repo has no published release (got '$got')"; }
	newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "${2#v}" "${1#v}" | sort -V | tail -n1)" = "${1#v}" ]; }
	if ! newer "$LATEST" "$CURRENT"; then status ok "Up to date: $CURRENT is installed, and the newest release is $LATEST."; exit 0; fi
else
	status running "Checking GitHub for a new release of $repo…"
	# github.com answers /releases/latest with a redirect to /releases/tag/<tag>.
	# It skips drafts and pre-releases, and the fixed "lxc-template" release is
	# never marked latest.
	# A private repository answers 404 here.
	head=$(curl -fsSI --max-time 30 "$GITHUB/$repo/releases/latest") ||
		fail "GitHub could not be reached, or $repo does not exist or is private (a private repository needs a read-only GitHub token, saved under Updates)"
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
get() { # asset-name file
	if [ -n "$TOKEN" ]; then
		id=$(rel_field asset "$1" 2>/dev/null) || id=""
		[ -n "$id" ] || return 1
		curl -fsSL --retry 3 --max-time 900 --max-filesize "$MAX_BYTES" -H @"$AUTH" -H 'Accept: application/octet-stream' \
			-o "$2" "$API/repos/$repo/releases/assets/$id"
	else
		curl -fsSL --retry 3 --max-time 900 --max-filesize "$MAX_BYTES" -o "$2" "$base/$1"
	fi
}
get SHA256SUMS "$work/SHA256SUMS" || fail "could not download SHA256SUMS of $LATEST"
get "$name" "$work/$name" || fail "could not download $name"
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
