#!/bin/bash
# Show the actual data rows of a table inside a pg_dump (custom format).
DUMP=/root/backups/pre-cleanup-20261025-161300.dump
for t in "$@"; do
  echo "===== $t (pre-cleanup 2026-10-25) ====="
  pg_restore -f "/tmp/sh-$t.sql" --data-only --table="$t" "$DUMP" 2>/dev/null
  awk '/^COPY/{print; next} /^\s*\\\\\.$/{f=0} f{print} /^COPY/{f=1}' "/tmp/sh-$t.sql" | head -40
  rm -f "/tmp/sh-$t.sql"
done
echo "===== InventoryItem (pre-golive 2026-09-16) ====="
awk 'BEGIN{f=0} /^COPY public."InventoryItem"/{print; f=1; next} f && /^\\\.$/{f=0; next} f{print}' /root/backups/fleetopsx-pre-golive-2026-09-16T08-18-39.sql
echo "===== FuelPrice (pre-golive 2026-09-16) ====="
awk 'BEGIN{f=0} /^COPY public."FuelPrice"/{print; f=1; next} f && /^\\\.$/{f=0; next} f{print}' /root/backups/fleetopsx-pre-golive-2026-09-16T08-18-39.sql
