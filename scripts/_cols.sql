\pset pager off
select table_name, string_agg(column_name, ', ' order by ordinal_position) as cols
from information_schema.columns
where table_name in ('WorkOrder','InventoryRequisition','Truck','Tail')
group by 1;
select count(*) filter (where status = 'Completed') as completed, count(*) as total from "WorkOrder";
select "truckReg", "defect", "severity", "mechanic", "notes", "reportedAt", "completedAt", "status"
from "WorkOrder" order by "createdAt" desc;
