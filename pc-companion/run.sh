#!/usr/bin/env bash
# FleetCam launcher (Linux/macOS). On a desktop it opens the native window;
# on a server it prints the URL and keeps running.
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required: https://nodejs.org"; exit 1; }

[[ -d node_modules ]] || npm install
[[ -x bin/mediamtx ]] || npm run provision || echo "provisioning incomplete — see notes above"

exec npm start
