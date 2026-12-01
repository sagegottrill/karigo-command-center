#!/bin/bash
# Count real data rows per table inside a pg_dump (custom format) without touching prod.
DUMP=/root/backups/pre-cleanup-20261025-161300.dump
for t in InventoryItem InventoryRequisition ProcurementRequest FuelRequisition InventoryMovement GateEntry WorkOrder Expense FuelPrice Truck Driver User Trip LoadingPickup; do
  pg_restore -f "/tmp/drc-$t.sql" --data-only --table="$t" "$DUMP" 2>/dev/null
  cnt=$(awk '
    /^COPY/ {incopy=1; next}
    incopy && /^\\\.$/ {incopy=0; next}
    incopy {n++}
    END {print n+0}' "/tmp/drc-$t.sql")
  echo "$t => $cnt rows"
  rm -f "/tmp/drc-$t.sql"
done
