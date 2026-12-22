#!/usr/bin/env bash
set -euo pipefail

unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/omo-discord-bridge.service"
systemctl --user disable --now omo-discord-bridge.service 2>/dev/null || true
rm -f "$unit"
systemctl --user daemon-reload
echo "Removed the user service. Repository, configuration, tokens, and OMO sessions were not deleted."
