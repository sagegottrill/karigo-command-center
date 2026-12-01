#!/bin/bash
# Count COPY data rows per table in plain/gzipped SQL dumps.
count_in() {  # $1=table  stdin=dump text
  awk -v t="public.\"$1\"" '
    BEGIN { f=0; n=0 }
    $0 ~ "^COPY "t" " { f=1; next }
    f && /^\\\.$/ { f=0; next }
    f { n++ }
    END { print n+0 }'
}
for D in /root/backups/daily/fleetopsx-2026-09-28_183007.sql.gz /root/fleetopsx_pre_e2e.sql.gz /root/backups/fleetopsx-pre-golive-2026-09-16T08-18-39.sql; do
  echo "=== $D ==="
  if [[ $D == *.gz ]]; then
    pipe() { zcat "$D"; }
  else
    pipe() { cat "$D"; }
  fi
  for t in InventoryItem InventoryRequisition ProcurementRequest FuelRequisition InventoryMovement GateEntry WorkOrder Expense FuelPrice Truck Driver Trip; do
    echo "$t => $(pipe | count_in "$t") rows"
  done
done
