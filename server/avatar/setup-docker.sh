#!/usr/bin/env bash
# Runs the avatar token server as a Docker container behind Traefik,
# next to the aslanmammadli container. Run as root after setup.sh.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
SITE="${SITE_CONTAINER:-aslanmammadli}"
[ -f /etc/avatar-tutor.env ] || { echo "Run setup.sh with your key first"; exit 1; }

# stop the host service from setup.sh; the container replaces it
systemctl disable --now avatar-tutor.service 2>/dev/null
cat > /etc/systemd/system/avatar-tutor-restart.service <<EOT
[Service]
Type=oneshot
ExecStart=/usr/bin/docker restart avatar-tutor
EOT
systemctl daemon-reload

# copy Traefik settings from the site container
read -r NET LABELS < <(docker inspect "$SITE" --format '{{json .NetworkSettings.Networks}} {{json .Config.Labels}}' | python3 -c '
import sys,json,re,shlex
raw=sys.stdin.read().strip(); i=raw.index("} {")+1
nets=json.loads(raw[:i]); lab=json.loads(raw[i+1:]) or {}
net=lab.get("traefik.docker.network") or next(iter(nets))
rk=next(k for k in lab if re.match(r"traefik\.http\.routers\.[^.]+\.rule$",k) and "aslanmammadli" in lab[k])
r=rk.split(".")[3]; p="traefik.http.routers."+r+"."
o={"traefik.enable":"true","traefik.docker.network":net,
 "traefik.http.routers.avatarapi.rule":"("+lab[rk]+") && PathPrefix(`/avatar/api`)",
 "traefik.http.routers.avatarapi.priority":"1000",
 "traefik.http.services.avatarapi.loadbalancer.server.port":"5180"}
for s in ["entrypoints","tls","tls.certresolver"]:
  if p+s in lab: o["traefik.http.routers.avatarapi."+s]=lab[p+s]
print(net, " ".join("--label "+shlex.quote(k+"="+v) for k,v in o.items()))')
[ -n "${NET:-}" ] || { echo "Could not read Traefik labels from $SITE"; exit 1; }
echo "Network: $NET"

docker rm -f avatar-tutor >/dev/null 2>&1
eval docker run -d --name avatar-tutor --restart always --network "$NET" \
  --env-file /etc/avatar-tutor.env -e HOST=0.0.0.0 -v "$DIR":/app:ro \
  $LABELS node:22-alpine node /app/server.js || exit 1
sleep 4
docker logs --tail 3 avatar-tutor
curl -s https://aslanmammadli.com/avatar/api/health && echo && echo "Done: https://aslanmammadli.com/avatar"
