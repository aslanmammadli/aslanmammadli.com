#!/usr/bin/env bash
# One-time setup on the VPS for aslanmammadli.com/avatar.
# Usage (as root):  bash server/avatar/setup.sh nk_YOUR_NUANCE_KEY
set -euo pipefail
KEY="${1:-}"
[[ "$KEY" == nk_* ]] || { echo "Usage: bash setup.sh nk_YOUR_NUANCE_KEY"; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"

# 1. Node 18+
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
fi
NODE="$(command -v node)"

# 2. Secret key, readable by root only
umask 077
printf 'NUANCE_API_KEY=%s\nPORT=5180\nALLOWED_EMAIL=azemammadli@gmail.com\n' "$KEY" > /etc/avatar-tutor.env
chmod 600 /etc/avatar-tutor.env

# 3. Service
cat > /etc/systemd/system/avatar-tutor.service <<EOF
[Unit]
Description=aslanmammadli.com avatar tutor token server
After=network.target
[Service]
EnvironmentFile=/etc/avatar-tutor.env
ExecStart=$NODE $DIR/server.js
Restart=always
DynamicUser=yes
[Install]
WantedBy=multi-user.target
EOF
# restart when the repo pull changes server.js
cat > /etc/systemd/system/avatar-tutor-watch.path <<EOF
[Path]
PathChanged=$DIR/server.js
Unit=avatar-tutor-restart.service
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/avatar-tutor-restart.service <<EOF
[Service]
Type=oneshot
ExecStart=/bin/systemctl restart avatar-tutor.service
EOF
systemctl daemon-reload
systemctl enable --now avatar-tutor.service avatar-tutor-watch.path
systemctl restart avatar-tutor.service

# 4. nginx: route /avatar/api/ to the service
mkdir -p /etc/nginx/snippets
cat > /etc/nginx/snippets/avatar-api.conf <<'EOF'
location /avatar/api/ {
    proxy_pass http://127.0.0.1:5180;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 60s;
}
EOF
CONF="$(grep -lE 'server_name[^;]*aslanmammadli\.com' /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf 2>/dev/null | head -1)"
[ -n "$CONF" ] || { echo "Could not find the nginx config for aslanmammadli.com"; exit 1; }
CONF="$(readlink -f "$CONF")"
if ! grep -q 'snippets/avatar-api.conf' "$CONF"; then
  cp "$CONF" "$CONF.bak-avatar"
  sed -i -E '/server_name[^;]*aslanmammadli\.com/a\    include snippets/avatar-api.conf;' "$CONF"
  if ! nginx -t; then cp "$CONF.bak-avatar" "$CONF"; echo "nginx test failed, config restored"; exit 1; fi
fi
systemctl reload nginx
sleep 1
curl -fsS http://127.0.0.1:5180/avatar/api/health && echo && echo "Done: https://aslanmammadli.com/avatar"
