#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 && $(uname -s) == Linux ]] || { echo 'Run as root on Debian/Ubuntu Linux.' >&2; exit 1; }
apt-get update
apt-get install -y ca-certificates curl git python3 ffmpeg restic
# Node 24 runs the commerce service: it strips types, so there is no build step. Debian's
# own nodejs is older than that, and the units point at /usr/bin/node, which is where
# NodeSource puts it.
if ! command -v node >/dev/null 2>&1 || [[ $(node -p 'process.versions.node.split(".")[0]') -lt 24 ]]; then
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh
  rm -f /tmp/nodesource_setup.sh
  apt-get install -y nodejs
fi
command -v node >/dev/null 2>&1 || { echo 'Node 24 is required for the commerce service.' >&2; exit 1; }
if ! id bailey >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash bailey
fi
# bailey gets no sudo, administrative group, payment secrets, or inbound web ports.
install -d -m 0755 /opt/bailey /opt/bailey-commerce /etc/bailey
install -d -o bailey -g bailey -m 0700 /home/bailey/data
install -d -m 0700 /var/lib/bailey-backup
echo 'Copy this project to /opt/bailey (root-owned) and the commerce service to'
echo '/opt/bailey-commerce (root-owned); then follow README as bailey.'
