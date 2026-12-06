#!/usr/bin/env bash
# Deploy the avatar lip sync app to Modal and connect it to the token server.
# Run on the VPS as root:  bash /opt/aslanmammadli-repo/server/avatar/modal/deploy.sh
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ENV=/etc/avatar-tutor.env
[ -f "$ENV" ] || { echo "Missing $ENV (run setup.sh first)"; exit 1; }
command -v modal >/dev/null || pip install -q modal || pip install -q --break-system-packages modal

# shared secret between the token server and Modal (kept out of the repo)
if ! grep -q '^AVATAR_SECRET=' "$ENV"; then
  echo "AVATAR_SECRET=$(openssl rand -hex 24)" >> "$ENV"
fi
export AVATAR_SECRET="$(grep '^AVATAR_SECRET=' "$ENV" | cut -d= -f2-)"

cd "$DIR"
LOG=/tmp/avatar-modal-deploy.log
echo "Building on Modal (first time takes 10 to 20 minutes)..."
COLUMNS=300 modal deploy avatar_lipsync.py 2>&1 | tee "$LOG"
URL="$(tr -d " \n│" < "$LOG" | grep -oE "https://[a-z0-9-]+--avatar-lipsync-api[a-z0-9.-]*\.modal\.run" | head -1)"
[ -n "$URL" ] || { echo "Deploy failed. Send Claude the end of $LOG"; tail -40 "$LOG"; exit 1; }

sed -i '/^MODAL_URL=/d' "$ENV"; echo "MODAL_URL=$URL" >> "$ENV"
echo "Preparing the 4 faces on the GPU (about 2 to 5 minutes)..."
timeout 1200 modal run avatar_lipsync.py 2>&1 | grep -v "^ *$" | tail -40
bash "$(dirname "$0")/../setup-docker.sh" >/dev/null && sleep 3
echo "Testing a short sentence..."
curl -s -o /tmp/avatar-test.mp4 -w "HTTP %{http_code}, %{size_download} bytes\n" -X POST "$URL/say" \
  -H "x-avatar-secret: $AVATAR_SECRET" -H "content-type: application/json" \
  -d '{"text":"Hello! Nice to meet you.","emotion":"smile"}'
echo "Done: https://aslanmammadli.com/avatar/lab"
