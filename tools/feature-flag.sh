#!/bin/sh
# Switches the service packages (lab 6): tools/feature-flag.sh on|off
# "on" is refused while a booking still has no services_minor, i.e. before the backfill.
set -eu

case "${1:-}" in
  on) sql="UPDATE feature_flag SET enabled = true, updated_at = now()
            WHERE name = 'service_packages'
              AND NOT EXISTS (SELECT 1 FROM booking WHERE services_minor IS NULL)
           RETURNING name" ;;
  off) sql="UPDATE feature_flag SET enabled = false, updated_at = now()
             WHERE name = 'service_packages' RETURNING name" ;;
  *) echo "usage: $0 on|off" >&2; exit 2 ;;
esac

changed=$(echo "$sql" | docker compose exec -T postgres psql -U app -d app -v ON_ERROR_STOP=1 -qAt)
if [ -z "$changed" ]; then
  echo "not switched: some bookings have no services_minor yet, run the backfill first" >&2
  exit 1
fi
echo "service_packages: $1"
