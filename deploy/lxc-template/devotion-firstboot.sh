#!/bin/sh
# First boot of a container made from the template. Installed as
# /usr/local/sbin/devotion-firstboot and run once by devotion-firstboot.service,
# before devotion.service. It gives the container its own SSH host keys, first
# admin password and HTTPS certificate authority, checks the data directory,
# puts the address of the setup page and the root certificate's fingerprint on
# the console, and asks the updater to install the newest release.
# Nobody chooses the admin password in the browser before signing in: the
# first one is generated here into a root-only file, and the admin must choose
# their own at the first sign-in.
# Safe to run again: it stops at once if the state file exists. Works without
# systemd, so it can be tried in a chroot.
set -eu

APP=devotion
# Not in the data directory: that may be a mount shared with an older container.
STATE=/etc/$APP/provisioned
DATA_DIR=/var/lib/$APP

log() { echo "$APP-firstboot: $*"; }
[ -f "$STATE" ] && { log "already provisioned"; exit 0; }

if command -v ssh-keygen >/dev/null 2>&1 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1; then
	log "generating SSH host keys"
	ssh-keygen -A
fi

# The data directory (often a bind mount from the host).
if ! runuser -u "$APP" -- sh -c "touch $DATA_DIR/.write-test && rm $DATA_DIR/.write-test" 2>/dev/null; then
	log "WARNING: $DATA_DIR is not writable by the $APP user (UID $(id -u "$APP"))."
	log "         On the Proxmox host: chown $((100000 + $(id -u "$APP"))):$((100000 + $(id -g "$APP"))) <the mounted directory>"
fi

# The first admin password: generated, kept in a root-only file, and replaced
# by the admin's own at the first sign-in. A data directory kept from an older
# container already has a password: that one stays, and nothing is written.
PW_FILE=/root/$APP-admin-password
if pw=$("/usr/local/bin/$APP" init-admin-password); then
	if [ -n "$pw" ]; then
		(umask 077 && printf '%s\n' "$pw" >"$PW_FILE")
		log "the first admin password is in $PW_FILE"
	fi
else
	log "WARNING: could not make the first admin password (see above); run: $APP reset-admin-password"
fi

# HTTPS: the certificate's names (hostname, <hostname>.lan, its addresses),
# Caddy's configuration and this container's own certificate authority, made
# here and never in the template. The server moves to 127.0.0.1; Caddy, which
# starts after this, answers on ports 80 and 443.
log "setting up HTTPS"
$APP-tls setup
[ -s /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt ] || { log "Caddy did not create its certificate authority"; exit 1; }

# Where the server is, and the root's fingerprint, in /etc/motd and above the
# console's login prompt.
sh /usr/local/share/$APP/motd.sh

# The template may be months old: ask the updater for the newest release now.
# devotion-update.path starts it as soon as the file appears; it waits for the
# network, and the admin page's Updates tab shows the version afterwards.
# A data directory mounted from the host hides the ones the image has: make them.
UPDATE_DIR=$DATA_DIR/update-config
install -d -m 0750 -o "$APP" -g "$APP" "$UPDATE_DIR" 2>/dev/null || true
install -d -m 0750 -o root -g "$APP" "$DATA_DIR/update-status" 2>/dev/null || true
if [ -d "$UPDATE_DIR" ]; then
	log "asking the updater to install the newest release"
	runuser -u "$APP" -- touch "$UPDATE_DIR/run-now" || true
fi

# Last, so a run that failed part-way is tried again at the next boot.
date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE"
log "done"
