#!/bin/sh
# /usr/local/bin/devotion: runs the server with the installed settings.
#   devotion                        start the server (what the service does)
#   devotion init-admin-password    a generated first admin password, printed, if there is none yet
#   devotion reset-admin-password   a new generated admin password, printed; the first sign-in then asks for your own
set -eu
if [ -r /etc/devotion/devotion.env ]; then
	set -a
	. /etc/devotion/devotion.env
	set +a
fi
# Root must not create files in the data directory that the service can't write.
if [ "$(id -u)" -eq 0 ]; then
	exec runuser -u devotion -- /opt/devotion/current/node/bin/node --disable-warning=ExperimentalWarning /opt/devotion/current/server/src/main.js "$@"
fi
exec /opt/devotion/current/node/bin/node --disable-warning=ExperimentalWarning /opt/devotion/current/server/src/main.js "$@"
