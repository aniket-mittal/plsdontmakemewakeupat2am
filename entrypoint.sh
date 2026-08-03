#!/usr/bin/env bash
#
# A Fly volume mounts at /data owned by root, which the unprivileged app user
# cannot write to. Ownership therefore has to be fixed at RUNTIME — doing it in
# the Dockerfile is pointless because the mount replaces that directory.
#
# Start as root only long enough to chown, then drop to pwuser: this process
# browses the web holding other people's credentials and must not run as root.
set -e

if [ "$(id -u)" = "0" ]; then
  mkdir -p "${ROOMBOT_DATA:-/data}"
  chown -R pwuser:pwuser "${ROOMBOT_DATA:-/data}"
  exec su pwuser -c "exec $*"
fi

exec "$@"
