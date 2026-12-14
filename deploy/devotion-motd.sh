#!/bin/sh
# Writes /etc/motd and /etc/issue (above the console's login prompt): where
# the Devotion server is, and the fingerprint of this container's root
# certificate, which every device compares before trusting it. Run by first
# boot and by the installer; installed as /usr/local/share/devotion/motd.sh.
set -eu

APP=devotion
DATA_DIR=/var/lib/$APP
PW_FILE=/root/$APP-admin-password

if [ -f "$PW_FILE" ]; then
	login_note="the password in $PW_FILE; you then choose your own"
	issue_note="The first admin password is in $PW_FILE
  (from the Proxmox host: pct exec <container number> -- cat $PW_FILE)"
else
	login_note="the one you chose"
	issue_note=""
fi

if [ -s /etc/caddy/$APP/root.crt ] && command -v $APP-tls >/dev/null 2>&1; then
	web=$($APP-tls url)
	first=$($APP-tls names | head -n1)
	fingerprint=$($APP-tls fingerprint)
	issue_web="      https://\\4/
  Its root certificate (install it on each device and in the phone):
      http://\\4/ca.crt   SHA-256:
  $fingerprint"
	motd_web="  Setup and settings:  $web
  Root certificate:    http://$first/ca.crt   install it once on every device (and the
                       phone with the app), after comparing its SHA-256 with this one:
                       $fingerprint
  Names:               $APP-tls names | add-name NAME | remove-name NAME"
else
	port=$(sed -n 's/^PORT=//p' "/etc/$APP/$APP.env" 2>/dev/null | tail -n1)
	issue_web="      http://\\4:${port:-8787}/"
	motd_web="  Setup and settings:  http://<this container's address>:${port:-8787}/   (address: hostname -I)"
fi

# \4 is replaced by this container's address each time the prompt is drawn.
cat >/etc/issue <<ISSUE
Debian GNU/Linux \\n \\l

  Devotion server: set it up in a web browser at
$issue_web
${issue_note:+  $issue_note
}
ISSUE

cat >/etc/motd <<MOTD

  Devotion server
$motd_web
  Admin password:      $login_note
  Logs:                journalctl -u $APP -u caddy -f
  Data:                $DATA_DIR
  Forgot the admin password:  $APP reset-admin-password   (shows a new one to sign in with)
  Updates:             journalctl -u $APP-update   (status: $DATA_DIR/update-status/status.json)

MOTD
