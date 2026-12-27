#!/usr/bin/env bash
# Sets up aslanmammadli.com/book on the VPS. Run as root:
#   bash /opt/aslanmammadli-repo/server/book/setup.sh
# Asks for secrets once (typing is hidden) and keeps them in /etc/book.env. Safe to run again after code changes.
# To enter the secrets again:  bash setup.sh --keys
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; ENV=/etc/book.env; SITE="${SITE_CONTAINER:-aslanmammadli}"
CLIENT_ID=270075953810-iig309062qcrh0anb39lj6chhffe47pn.apps.googleusercontent.com
get() { [ -f "$ENV" ] && sed -n "s/^$1=//p" "$ENV" | head -1 || true; }

GS="$(get GOOGLE_CLIENT_SECRET)"; CT="$(get CLAUDE_CODE_OAUTH_TOKEN)"; SS="$(get SESSION_SECRET)"; BS="$(get BOT_SECRET)"
if [ -z "$GS" ] || [ "${1:-}" = --keys ]; then
  read -rsp "Google client secret, then Enter: " X; echo; GS="${X:-$GS}"
  read -rsp "Claude token from 'claude setup-token' (Enter to skip): " X; echo; CT="${X:-$CT}"
fi
[ -n "$GS" ] || { echo "The Google client secret is needed."; exit 1; }
umask 077
printf '%s\n' "GOOGLE_CLIENT_ID=$CLIENT_ID" "GOOGLE_CLIENT_SECRET=$GS" "SESSION_SECRET=${SS:-$(openssl rand -hex 32)}" \
  "BOT_SECRET=${BS:-$(openssl rand -hex 32)}" "ALLOWED_EMAIL=azemammadli@gmail.com" "CLAUDE_CODE_OAUTH_TOKEN=$CT" > "$ENV"
grep '^BOT_SECRET=\|^CLAUDE_CODE' "$ENV" > /etc/book-bot.env
grep -v '^CLAUDE_CODE' "$ENV" > /etc/book-api.env
mkdir -p /var/lib/book && chown 1000:1000 /var/lib/book && chmod 700 /var/lib/book

# Copy the Traefik settings from the site container
read -r NET LABELS < <(docker inspect "$SITE" --format '{{json .NetworkSettings.Networks}} {{json .Config.Labels}}' | python3 -c '
import sys,json,re,shlex
raw=sys.stdin.read().strip(); nets,i=json.JSONDecoder().raw_decode(raw); lab=json.loads(raw[i:]) or {}
net=lab.get("traefik.docker.network") or next(iter(nets))
rk=next(k for k in lab if re.match(r"traefik\.http\.routers\.[^.]+\.rule$",k) and "aslanmammadli" in lab[k])
p="traefik.http.routers."+rk.split(".")[3]+"."
o={"traefik.enable":"true","traefik.docker.network":net,
 "traefik.http.routers.bookapi.rule":"("+lab[rk]+") && PathPrefix(`/book/`) && !PathPrefix(`/book/dashboard`)",
 "traefik.http.routers.bookapi.priority":"1000","traefik.http.routers.bookapi.service":"bookapi",
 "traefik.http.services.bookapi.loadbalancer.server.port":"5190"}
for s in ["entrypoints","tls","tls.certresolver"]:
  if p+s in lab: o["traefik.http.routers.bookapi."+s]=lab[p+s]
print(net, " ".join("--label "+shlex.quote(k+"="+v) for k,v in o.items()))')
[ -n "${NET:-}" ] || { echo "Could not read Traefik labels from $SITE"; exit 1; }

# A private network just for the two booking containers
docker network inspect booknet >/dev/null 2>&1 || docker network create booknet >/dev/null
docker rm -f book >/dev/null 2>&1 || true
eval docker create --name book --restart always --user 1000:1000 --network '"$NET"' --env-file /etc/book-api.env \
  -e HOST=0.0.0.0 -e DATA_DIR=/data -v '"$DIR"':/app:ro -v '"$(cd "$DIR/../../site/book" && pwd)"':/page:ro -v /var/lib/book:/data "$LABELS" node:22-alpine node /app/server.js >/dev/null
docker network connect booknet book
docker start book >/dev/null
echo "Booking server started. Building the notetaker, the first time takes a few minutes."

if docker build -q -t book-bot "$DIR/bot" >/dev/null; then
  docker rm -f book-bot >/dev/null 2>&1 || true
  docker run -d --name book-bot --restart always --network booknet --env-file /etc/book-bot.env --memory 1800m --shm-size 512m book-bot >/dev/null
else
  echo "The notetaker did not build. Booking still works without it. Run this script again to retry."
fi
sleep 6
docker logs --tail 3 book; docker logs --tail 3 book-bot || true
curl -fsS https://aslanmammadli.com/book/api/health && echo && echo "Done. Open https://aslanmammadli.com/book/dashboard/"
