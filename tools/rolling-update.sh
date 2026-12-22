#!/bin/sh
# Rolling update (lab 6, O6.4): apply the migrations, build, then replace the instances ONE BY
# ONE; the next one is replaced only when the new one answers GET /ready. From the project root:
#
#   tools/rolling-update.sh                          # app-a, then app-b
#   tools/rolling-update.sh app-a app-b publisher worker gateway-a gateway-b
#   APP_TAG=v1 BUILD=0 READY_PATH=/health tools/rolling-update.sh     # back to an older image
#
# Migrations only expand the schema, so the running version keeps working with them. BUILD=0
# uses the image that already has the tag APP_TAG. A version without /ready is waited for with
# READY_PATH=/health. What a process does on SIGTERM is item O6.3, backend/src/platform/.
set -eu

COMPOSE="docker compose"
SERVICES="${*:-app-a app-b}"
READY_PATH="${READY_PATH:-/ready}"
BUILD="${BUILD:-1}"

# asked from inside the container: the instance needs no published port and no other image
ready() {
  $COMPOSE exec -T "$1" node -e \
    "fetch('http://127.0.0.1:8000$READY_PATH').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" \
    >/dev/null 2>&1
}

wait_ready() {
  i=0
  while [ "$i" -lt 60 ]; do
    if ready "$1"; then
      echo "  $1 is ready"
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "  $1 is NOT ready after 60 s - stopping here; the other instances still serve" >&2
  exit 1
}

if [ "$BUILD" = 1 ]; then
  echo "migrating and building: $SERVICES"
  $COMPOSE run --rm --no-deps migrate
  $COMPOSE build $SERVICES
fi
for svc in $SERVICES; do
  echo "replacing $svc"
  $COMPOSE up -d --no-deps --no-build --force-recreate "$svc"
  wait_ready "$svc"
  # nginx asks Docker's DNS for the new address within a second
  sleep 2
done
echo "done: $SERVICES replaced"
