#!/bin/sh
# Installs (or updates to) the release this script came in. Run as root from
# the unpacked release:  sh deploy/install.sh
# Used three ways, all the same code: by hand on a Debian machine, inside the
# LXC template while it is built, and by devotion-update for a new version.
#
#   APP_UID=990     the service user's UID when it has to be created
#   SKIP_PIPER=1    don't download the Piper voice engine (audio then needs an API)
#   DEVOTION_UPDATE_REPO=owner/name   where the updater takes releases from
#                   (default: this repository; set it once for a fork)
set -eu

APP=devotion
APP_UID=${APP_UID:-990}
PIPER_URL=https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz
PIPER_SHA256=a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992
VOICE=en_US-lessac-medium
VOICE_SHA256=5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f
VOICE_URL=https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/$VOICE.onnx
VOICE_DIR=/usr/local/share/$APP/voices

die() { echo "install: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root"
src=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$src/VERSION" ] && [ -x "$src/node/bin/node" ] && [ -f "$src/server/src/main.js" ] || die "$src is not an unpacked release"
version=$(cat "$src/VERSION")

# HTTPS needs Caddy (deploy/devotion-tls): the Caddy project's own package,
# pinned by version and checksum (deploy/caddy-install.sh), not Debian's much
# older one. Done first: on an install from before HTTPS, if the download
# fails nothing has changed and the updater keeps the running version; an
# install that has Caddy already keeps it and is upgraded next time.
if ! sh "$src/deploy/caddy-install.sh"; then
	command -v caddy >/dev/null 2>&1 || die "Caddy could not be installed; nothing was changed"
	echo "install: WARNING: Caddy was not upgraded; the installed one is kept" >&2
fi

if ! id "$APP" >/dev/null 2>&1; then
	groupadd --system --gid "$APP_UID" "$APP"
	useradd --system --uid "$APP_UID" --gid "$APP" --home-dir "/var/lib/$APP" --no-create-home --shell /usr/sbin/nologin "$APP"
fi

# The code: root-owned, one directory per version, "current" points at the one in use.
dest=/opt/$APP/releases/$version
rm -rf "$dest.new"
mkdir -p "$dest.new"
cp -R "$src/VERSION" "$src/server" "$src/node" "$src/deploy" "$dest.new/"
chown -R root:root "$dest.new"
chmod -R u=rwX,go=rX "$dest.new"
rm -rf "$dest"
mv "$dest.new" "$dest"
# A relative link, so it also resolves when the image is inspected from outside.
ln -sfn "releases/$version" "/opt/$APP/current"
# Keep this version and the one before it.
ls -1dt /opt/$APP/releases/*/ | tail -n +3 | xargs -r rm -rf

install -d -m 0750 -o "$APP" -g "$APP" "/var/lib/$APP"
install -d -m 0750 -o root -g "$APP" "/etc/$APP"
install -m 0755 "$src/deploy/devotion-cli.sh" "/usr/local/bin/$APP"
install -m 0755 "$src/deploy/devotion-update.sh" "/usr/local/sbin/$APP-update"
install -m 0755 "$src/deploy/devotion-tls" "/usr/local/sbin/$APP-tls"
install -d -m 0755 "/usr/local/share/$APP"
install -m 0755 "$src/deploy/devotion-motd.sh" "/usr/local/share/$APP/motd.sh"
install -m 0755 "$src/deploy/caddy-install.sh" "/usr/local/share/$APP/caddy-install.sh"
# Caddy in front of the server: Debian's unit, pointed at our Caddyfile.
install -d /etc/systemd/system/caddy.service.d
install -m 0644 "$src/deploy/caddy-devotion.conf" "/etc/systemd/system/caddy.service.d/$APP.conf"
install -d -m 0755 "/etc/caddy/$APP"
for unit in "$APP.service" "$APP-update.service" "$APP-update.path" "$APP-update.timer"; do
	install -m 0644 "$src/deploy/$unit" "/etc/systemd/system/$unit"
done

# The updater (deploy/devotion-update.sh). The server only asks, in a directory
# it owns; the updater reports back in one the server can only read; downloads
# and the copy kept for going back are root's alone. Where releases come from
# is root's file, never something the server wrote.
install -d -m 0750 -o "$APP" -g "$APP" "/var/lib/$APP/update-config"
install -d -m 0750 -o root -g "$APP" "/var/lib/$APP/update-status"
install -d -m 0700 -o root -g root "/var/cache/$APP-update"
if [ -n "${DEVOTION_UPDATE_REPO:-}" ] || [ ! -s "/etc/$APP/update-repo" ]; then
	repo=${DEVOTION_UPDATE_REPO:-mastifdogo/devotion_app}
	echo "$repo" | grep -Eqx '[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}' || die "DEVOTION_UPDATE_REPO is not owner/name"
	echo "$repo" >"/etc/$APP/update-repo"
	chmod 0644 "/etc/$APP/update-repo"
fi

# Settings that are not secret. Everything else is set in the web page and
# kept in the database; an existing file is left alone.
if [ ! -f "/etc/$APP/$APP.env" ]; then
	cat >"/etc/$APP/$APP.env" <<ENV
PORT=8787
# Caddy answers on ports 80 and 443 in front of the server ($APP-tls).
HOST=127.0.0.1
# Names and addresses the HTTPS certificate covers, written at first boot.
TLS_NAMES=
DATA_DIR=/var/lib/$APP
UPDATE_CONFIG_DIR=/var/lib/$APP/update-config
GITHUB_REPO=$(cat "/etc/$APP/update-repo")
PIPER_BIN=/opt/piper/piper
PIPER_MODEL=$VOICE_DIR/$VOICE.onnx
ENV
	chown root:"$APP" "/etc/$APP/$APP.env"
	chmod 0640 "/etc/$APP/$APP.env"
fi
# Servers before 0.6 named one request file; the server now asks in update-config.
if ! grep -q '^UPDATE_CONFIG_DIR=' "/etc/$APP/$APP.env"; then
	sed -i '/^UPDATE_REQUEST_FILE=/d' "/etc/$APP/$APP.env"
	echo "UPDATE_CONFIG_DIR=/var/lib/$APP/update-config" >>"/etc/$APP/$APP.env"
fi

# Piper: the voice that reads the entries aloud, running on this machine.
if [ "${SKIP_PIPER:-0}" != 1 ] && [ ! -x /opt/piper/piper ]; then
	command -v curl >/dev/null || die "curl is needed to download Piper"
	tmp=$(mktemp -d)
	curl -fsSL --retry 3 -o "$tmp/piper.tar.gz" "$PIPER_URL"
	echo "$PIPER_SHA256  $tmp/piper.tar.gz" | sha256sum -c - >/dev/null || die "Piper download does not match its checksum"
	rm -rf /opt/piper
	tar -xzf "$tmp/piper.tar.gz" -C /opt --no-same-owner
	rm -rf "$tmp"
	[ -x /opt/piper/piper ] || die "Piper did not unpack to /opt/piper"
fi
if [ "${SKIP_PIPER:-0}" != 1 ] && [ ! -s "$VOICE_DIR/$VOICE.onnx" ]; then
	mkdir -p "$VOICE_DIR"
	curl -fsSL --retry 3 -o "$VOICE_DIR/$VOICE.onnx.json" "$VOICE_URL.json"
	curl -fsSL --retry 3 -o "$VOICE_DIR/$VOICE.onnx.part" "$VOICE_URL"
	echo "$VOICE_SHA256  $VOICE_DIR/$VOICE.onnx.part" | sha256sum -c - >/dev/null || die "the voice download does not match its checksum"
	grep -q '"sample_rate"' "$VOICE_DIR/$VOICE.onnx.json" || die "the voice's settings file is not what was expected"
	mv "$VOICE_DIR/$VOICE.onnx.part" "$VOICE_DIR/$VOICE.onnx"
fi

# A first admin password on a machine that has none (a manual install). Nobody
# chooses it in the browser before signing in; it is replaced by the admin's
# own at the first sign-in. Not in the template's image, where first boot makes
# one per container, and nothing at all when a password is already set.
if [ -d /run/systemd/system ] && [ ! -e "/root/$APP-admin-password" ]; then
	if pw=$("/usr/local/bin/$APP" init-admin-password) && [ -n "$pw" ]; then
		(umask 077 && printf '%s\n' "$pw" >"/root/$APP-admin-password")
		echo "install: the first admin password is in /root/$APP-admin-password"
	fi
fi

# HTTPS on a running system (never in the template: first boot does it there,
# so that every container has its own certificate authority). On an install
# from before HTTPS this creates the authority, writes the certificate's names
# and moves the server to 127.0.0.1 (restarted below); on one that has HTTPS
# already it changes nothing.
tls_new=no
if [ -d /run/systemd/system ] && command -v caddy >/dev/null 2>&1; then
	[ -s "/etc/caddy/$APP/Caddyfile" ] || tls_new=yes
	if out=$("/usr/local/sbin/$APP-tls" setup 2>&1); then
		echo "$out" | sed 's/^/install: /'
	else
		echo "install: WARNING: HTTPS could not be set up: $out" >&2
		echo "install: fix it, then run: $APP-tls setup && systemctl restart caddy $APP" >&2
		tls_new=failed
	fi
fi

if [ -d /run/systemd/system ]; then
	systemctl daemon-reload
	systemctl enable caddy.service >/dev/null 2>&1 || true
	if [ "$tls_new" = yes ] || ! systemctl is-active --quiet caddy; then
		[ "$tls_new" = failed ] || systemctl restart caddy.service || echo "install: WARNING: Caddy did not start: journalctl -u caddy" >&2
	fi
	sh "/usr/local/share/$APP/motd.sh" || true
	if [ "$tls_new" = yes ]; then
		echo "install: the server is now at $("/usr/local/sbin/$APP-tls" url) (the old http://...:8787/ address stops answering)."
		echo "install: install its root certificate on each device: http://$("/usr/local/sbin/$APP-tls" names | head -n1)/ca.crt  SHA-256 $("/usr/local/sbin/$APP-tls" fingerprint)"
	fi
	# reenable: an older path unit was wanted by multi-user.target, this one by paths.target.
	systemctl reenable "$APP-update.path" "$APP-update.timer" >/dev/null 2>&1
	systemctl start "$APP-update.path" "$APP-update.timer"
	systemctl enable "$APP.service" >/dev/null 2>&1
	systemctl restart "$APP.service"
else
	# In the template's image (no systemd running): enabled for the container's first start.
	systemctl enable "$APP-update.path" "$APP-update.timer" "$APP.service" caddy.service >/dev/null 2>&1 || true
fi
echo "install: $APP $version installed"
