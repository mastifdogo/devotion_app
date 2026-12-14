#!/bin/sh
# shellcheck disable=SC2015 # "check && ok || bad": ok only prints
# Runs deploy/devotion-update.sh against this repository's real GitHub releases,
# in a scratch directory, without root's real files or systemd:
#   sh deploy/test-update.sh
# Fakes: systemctl and chgrp (do nothing), the installer (copies the release's
# VERSION into opt/devotion/releases and points "current" at it), and the
# server's health URL (python3 -m http.server, stopped for the rollback case).
# Needs curl, python3 and github.com.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
REPO=${REPO:-mastifdogo/devotion_app}
T=$(mktemp -d)
trap 'kill "$hp" 2>/dev/null || true; rm -rf "$T"' EXIT
hp=""
R=$T/root
mkdir -p "$T/bin" "$R/etc/devotion" "$R/var/lib/devotion/update-config" "$R/var/lib/devotion/update-status" "$R/opt/devotion/releases"
printf '#!/bin/sh\nexit 0\n' >"$T/bin/systemctl"
printf '#!/bin/sh\nexit 0\n' >"$T/bin/chgrp"
# curl, but a download of a release tarball comes back altered while $T/corrupt exists.
cat >"$T/bin/curl" <<EOF
#!/bin/sh
real=\$(PATH=\$(echo "\$PATH" | sed "s|$T/bin:||") command -v curl)
"\$real" "\$@"; rc=\$?
out=""; prev=""
for a in "\$@"; do [ "\$prev" = -o ] && out=\$a; prev=\$a; done
case "\$out" in *.tar.gz) [ -e "$T/corrupt" ] && printf x >>"\$out" ;; esac
exit \$rc
EOF
# The installer: what install.sh does to "current", nothing else.
cat >"$T/fake-install.sh" <<EOF
#!/bin/sh
set -eu
src=\${1:-\$PWD}
v=\$(cat "\$src/VERSION")
rm -rf "$R/opt/devotion/releases/\$v"
mkdir -p "$R/opt/devotion/releases/\$v/deploy"
cp "\$src/VERSION" "$R/opt/devotion/releases/\$v/"
cp "$T/fake-install.sh" "$R/opt/devotion/releases/\$v/deploy/install.sh"
ln -sfn "releases/\$v" "$R/opt/devotion/current"
# A new version changes the database (a migration).
[ "\$v" = v0.0.1 ] || echo migrated >>"$R/var/lib/devotion/devotion.db"
EOF
chmod +x "$T/bin/"* "$T/fake-install.sh"
sed -e "s|(cd \"\$dir\" \&\& sh deploy/install.sh)|(cd \"\$dir\" \&\& sh $T/fake-install.sh)|" \
	-e "s|SKIP_PIPER=1 sh \"\$CACHE_DIR/previous/deploy/install.sh\"|sh $T/fake-install.sh \"\$CACHE_DIR/previous\"|" \
	"$here/devotion-update.sh" >"$T/update.sh"
grep -q fake-install "$T/update.sh" || { echo "could not put the fake installer in"; exit 1; }

latest=$(curl -fsSI "https://github.com/$REPO/releases/latest" | tr -d '\r' | sed -n 's/^[Ll]ocation: .*\/tag\///p')
echo "latest release of $REPO: $latest"

echo "$REPO" >"$R/etc/devotion/update-repo"
echo "PORT=1" >"$R/etc/devotion/devotion.env"
mkdir -p "$T/old"
echo v0.0.1 >"$T/old/VERSION"
(cd "$T/old" && sh "$T/fake-install.sh")
echo "fake database" >"$R/var/lib/devotion/devotion.db"

mkdir -p "$T/www/api" && echo '{"ok":true}' >"$T/www/api/health"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
health() { (cd "$T/www" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) & hp=$!; sleep 1; }
health

run() { PATH="$T/bin:$PATH" DEVOTION_UPDATE_ROOT=$R DEVOTION_UPDATE_HEALTH_URL="http://127.0.0.1:$port/api/health" sh "$T/update.sh" "$@"; }
state() { sed -n 's/.*"state":"\([a-z]*\)".*/\1/p' "$R/var/lib/devotion/update-status/status.json"; }
installed() { cat "$R/opt/devotion/current/VERSION"; }
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*"; exit 1; }

# 1. Nothing asked for: nothing happens.
run
[ ! -e "$R/var/lib/devotion/update-status/status.json" ] && [ "$(installed)" = v0.0.1 ] && ok "no request, nothing done" || bad "no request"

# 2. An altered download fails its checksum and installs nothing.
touch "$T/corrupt" "$R/var/lib/devotion/update-config/run-now"
run || true
rm -f "$T/corrupt"
[ "$(state)" = error ] && grep -q checksum "$R/var/lib/devotion/update-status/status.json" && [ "$(installed)" = v0.0.1 ] && ok "altered download refused" || bad "checksum"
[ ! -e "$R/var/lib/devotion/update-config/run-now" ] && ok "request removed before acting" || bad "request left behind"

# 3. "Check now" installs the newest release.
touch "$R/var/lib/devotion/update-config/run-now"
run
[ "$(state)" = ok ] && [ "$(installed)" = "$latest" ] && ok "installed $latest" || bad "install ($(state), $(installed))"
[ -f "$R/var/cache/devotion-update/database/devotion.db" ] && ok "database copied first" || bad "no database copy"

# 4. Asked again: up to date.
touch "$R/var/lib/devotion/update-config/run-now"
run
[ "$(state)" = ok ] && grep -q 'Up to date' "$R/var/lib/devotion/update-status/status.json" && ok "up to date" || bad "up to date"

# 5. The server doesn't answer after installing: the release before and the database come back.
(cd "$T/old" && sh "$T/fake-install.sh")
echo "before the update" >"$R/var/lib/devotion/devotion.db"
kill "$hp"; wait "$hp" 2>/dev/null || true
touch "$R/var/lib/devotion/update-config/run-now"
# Shorten the minute of waiting.
sed -i 's/while \[ \$i -lt 30 \]/while [ $i -lt 2 ]/' "$T/update.sh"
run || true
[ "$(state)" = error ] && grep -q 'put back' "$R/var/lib/devotion/update-status/status.json" && [ "$(installed)" = v0.0.1 ] && ok "rolled back to v0.0.1" || bad "rollback ($(state), $(installed))"
[ "$(cat "$R/var/lib/devotion/devotion.db")" = "before the update" ] && ok "database as it was before the update" || bad "database not restored"
health

# 6. "auto" with any word but "on" does nothing; "on" updates once, then not again within 20 hours.
echo yes >"$R/var/lib/devotion/update-config/auto"
cp "$R/var/lib/devotion/update-status/status.json" "$T/before"
run
cmp -s "$T/before" "$R/var/lib/devotion/update-status/status.json" && [ "$(installed)" = v0.0.1 ] && ok "auto=yes is off" || bad "auto=yes"
echo on >"$R/var/lib/devotion/update-config/auto"
run
[ "$(installed)" = "$latest" ] && ok "automatic update" || bad "auto=on"
(cd "$T/old" && sh "$T/fake-install.sh")
run
[ "$(installed)" = v0.0.1 ] && ok "no second automatic update within 20 hours" || bad "auto ran twice"
rm -f "$R/var/lib/devotion/update-config/auto"

# 7. By hand, one particular release (also older); a bad tag is refused.
run "$latest" && [ "$(installed)" = "$latest" ] && ok "by hand: $latest" || bad "by hand"
run 'v1.0; reboot' && bad "bad tag accepted" || ok "bad tag refused"

# 8. An invalid repository is refused.
echo 'evil repo/../x' >"$R/etc/devotion/update-repo"
touch "$R/var/lib/devotion/update-config/run-now"
run || true
[ "$(state)" = error ] && grep -q 'no valid repository' "$R/var/lib/devotion/update-status/status.json" && ok "invalid repository refused" || bad "repository"

# 9. A request left by a server older than 0.6 still counts.
echo "$REPO" >"$R/etc/devotion/update-repo"
(cd "$T/old" && sh "$T/fake-install.sh")
printf 'v9.9.9\nghp_x\n' >"$R/var/lib/devotion/update-request"
run
[ "$(installed)" = "$latest" ] && [ ! -e "$R/var/lib/devotion/update-request" ] && ok "old request file: newest installed, not the named version" || bad "old request file"
# 10. Something that isn't a token, or a link, is not kept; the status says no token is saved.
cfg=$R/var/lib/devotion/update-config
for junk in "not a token" short 'github_pat_aaaaaaaaaaaaaaaaaaaaaaaa;id'; do
	printf '%s\n' "$junk" >"$cfg/github-token"
	run || true
	[ ! -e "$cfg/github-token" ] && [ ! -e "$R/etc/devotion/github-token" ] && grep -q 'was not saved' "$R/var/lib/devotion/update-status/status.json" || bad "'$junk' kept as a token"
done
ln -s "$R/etc/devotion/update-repo" "$cfg/github-token"
run || true
[ ! -e "$cfg/github-token" ] && [ ! -L "$cfg/github-token" ] && [ ! -e "$R/etc/devotion/github-token" ] && ok "not a token, or a link: not kept" || bad "link followed"
grep -q '"token":"none"' "$R/var/lib/devotion/update-status/status.json" && ok "status says no token" || bad "token state"

# 11. A token refused by GitHub says so and installs nothing. (A stand-in API
# that answers 401: a proxy in front of the real one may swap the token.)
(cd "$T/old" && sh "$T/fake-install.sh")
echo "github_pat_$(printf 'b%.0s' $(seq 40))" >"$cfg/github-token"
p401=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
python3 -c 'import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(401); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()' "$p401" & p401pid=$!
sleep 1
DEVOTION_UPDATE_API=http://127.0.0.1:$p401 run || true
kill "$p401pid" 2>/dev/null || true
grep -q 'refused the saved token' "$R/var/lib/devotion/update-status/status.json" && [ "$(installed)" = v0.0.1 ] && ok "refused token reported" || bad "refused token"
[ "$(stat -c %a "$R/etc/devotion/github-token")" = 600 ] && ok "token kept root-only (0600)" || bad "token mode"

# 12. With a real token (TEST_GITHUB_TOKEN, optional): installs through the API, also by hand.
if [ -n "${TEST_GITHUB_TOKEN:-}" ]; then
	(cd "$T/old" && sh "$T/fake-install.sh")
	(umask 077 && printf '%s\n' "$TEST_GITHUB_TOKEN" >"$R/etc/devotion/github-token")
	touch "$cfg/run-now"
	run
	[ "$(state)" = ok ] && [ "$(installed)" = "$latest" ] && ok "installed $latest through the API with a token" || bad "token install ($(state), $(installed))"
	(cd "$T/old" && sh "$T/fake-install.sh")
	run "$latest" && [ "$(installed)" = "$latest" ] && ok "by hand through the API" || bad "by hand with a token"
	[ ! -e "$R/var/cache/devotion-update/.auth" ] && ok "header file removed" || bad "header file left"
else
	echo "SKIP: installing with a token (set TEST_GITHUB_TOKEN)"
fi
echo clear >"$cfg/github-token"
run || true
[ ! -e "$R/etc/devotion/github-token" ] && ok "clear removes the token" || bad "clear"
echo "all updater checks passed"
