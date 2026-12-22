#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config="${OMO_DISCORD_CONFIG:-$root/.env}"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$unit_dir/omo-discord-bridge.service"

command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }
command -v omo >/dev/null || { echo "omo is required" >&2; exit 1; }
[ -f "$config" ] || { echo "missing $config; copy .env.example to .env and edit it" >&2; exit 1; }
bun_path="$(command -v bun)"
omo_path="$(command -v omo)"
root="$(realpath "$root")"
config="$(realpath "$config")"
case "$root$config$bun_path$omo_path" in
  *[[:space:]]*)
    echo "Linux installer paths containing whitespace are not supported; move the checkout/config to a path without spaces" >&2
    exit 1
    ;;
esac

chmod 600 "$config"
token_file="$(sed -n 's/^DISCORD_BOT_TOKEN_FILE=//p' "$config" | tail -1)"
if [ -n "$token_file" ] && [ -f "$token_file" ]; then
  chmod 600 "$token_file"
fi

cd "$root"
bun install --frozen-lockfile
bun test
bun run typecheck
bun run check

mkdir -p "$unit_dir"
cat >"$unit" <<EOF
[Unit]
Description=OMO Discord Bridge
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=$root
EnvironmentFile=$config
Environment=OMO_COMMAND=$omo_path
ExecStart=$bun_path $root/src/bridge.ts
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
UMask=0077

[Install]
WantedBy=default.target
EOF
chmod 600 "$unit"

systemctl --user daemon-reload
systemctl --user enable omo-discord-bridge.service
systemctl --user restart omo-discord-bridge.service

if ! loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q '=yes$'; then
  loginctl enable-linger "$USER" 2>/dev/null ||
    echo "warning: ask an administrator to run: sudo loginctl enable-linger $USER" >&2
fi

systemctl --user --no-pager --full status omo-discord-bridge.service
