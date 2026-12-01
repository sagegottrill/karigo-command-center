import { useEffect, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { CentralDashboard } from "@/components/fleetopsx/central-dashboard";
// The Transport Manager's own Live Operations board — the director's frame,
// fitted to the portal and clickable (owner word, 20 Nov 2026).
import { LiveOpsBoard } from "@/components/fleetopsx/live-ops-board";
import {
  AccountantDashboard,
  EngineerDashboard,
  FleetManagerDashboard,
  FuelManagerDashboard,
  GateDashboard,
  HRDashboard,
  ProcurementDashboard,
} from "@/components/fleetopsx/role-dashboards";
import { FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { authService, dashboardService } from "@/lib/fleetopsx/services";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import { getActiveRole } from "@/lib/fleetopsx/active-role";
import { getActiveRoleHome } from "@/lib/fleetopsx/role-home";
import type {
  AlertItem,
  Driver,
  Expense,
  GateEntry,
  InventoryItem,
  ProcurementRequest,
  Trip,
  TruckHead,
  WorkOrder,
} from "@/lib/fleetopsx/types";

type OverviewPayload = {
  trips: Trip[];
  trucks: TruckHead[];
  drivers: Driver[];
  expenses: Expense[];
  gateEntries: GateEntry[];
  alerts: AlertItem[];
  workOrders: WorkOrder[];
  inventory: InventoryItem[];
  procurement: ProcurementRequest[];
};

const EMPTY_OVERVIEW: OverviewPayload = {
  trips: [],
  trucks: [],
  drivers: [],
  expenses: [],
  gateEntries: [],
  alerts: [],
  workOrders: [],
  inventory: [],
  procurement: [],
};

export const Route = createFileRoute("/workspace/app/")({
  // Live JWT is browser-only — never SSR-fetch (avoids document 500 Unauthorized)
  head: () => ({
    meta: [
      { title: "Overview | FleetOpsX" },
      { name: "description", content: "Fleet overview for Tenant Transport." },
      { property: "og:title", content: "Overview | FleetOpsX" },
      { property: "og:description", content: "Fleet overview for Tenant Transport." },
    ],
  }),
  component: Dashboard,
});

function Dashboard() {
  const navigate = useNavigate();
  const [data, setData] = useState<OverviewPayload>(EMPTY_OVERVIEW);
  const [loading, setLoading] = useState(true);
  const [mounted, setMounted] = useState(false);

  // Every role lands on its own portal home (top of its sidebar) — only roles
  // whose home IS the Central Dashboard render here.
  useEffect(() => {
    const roles = authService.getRoles();
    const active = getActiveRole(roles);
    const home = getActiveRoleHome(roles, active);
    if (home !== "/workspace/app") {
      navigate({ to: home, replace: true });
    }
  }, [navigate]);

  useEffect(() => {
    setMounted(true);
    void dashboardService
      .getOverview()
      .then((overview) => {
        setData({
          trips: overview.trips,
          trucks: overview.trucks,
          drivers: overview.drivers,
          expenses: overview.expenses,
          gateEntries: overview.gateEntries,
          alerts: overview.alerts as AlertItem[],
          workOrders: overview.workOrders,
          inventory: overview.inventory,
          procurement: overview.procurement,
        });
      })
      .finally(() => setLoading(false));
  }, []);

  // Every role's dashboard stays live: 10s poll (+ focus / tab-visible) so new
  // trips, fleet moves and approvals appear without a manual refresh.
  useAutoRefresh(() => {
    /*
     * The Central Dashboard reads /dashboard/overview itself (it owns a 10s
     * poll with the paperwork, tails and pump ledgers that hang off it). Polling
     * the same 1.8 MB here as well doubled the board's traffic every tick and
     * nothing was reading the copy — that board renders from its own state.
     */
    const roles = authService.getRoles();
    const activeRole = getActiveRole(roles);
    if (activeRole === "Transport Manager" || activeRole === "Platform Admin") return;
    void dashboardService
      .getOverview()
      .then((overview) => {
        setData((prev) => ({
          ...prev,
          trips: overview.trips.length ? overview.trips : prev.trips,
          trucks: overview.trucks,
          drivers: overview.drivers,
          expenses: overview.expenses,
          gateEntries: overview.gateEntries,
          alerts: overview.alerts as AlertItem[],
          workOrders: overview.workOrders,
          inventory: overview.inventory,
          procurement: overview.procurement,
        }));
      })
      .catch(() => {});
  });

  if (!mounted || loading) {
    return (
      <div className="flex w-full flex-col bg-[#F1F2F4] p-[30px] max-md:px-4 max-md:py-5">
        <FigmaLoadingState label="Loading overview…" />
      </div>
    );
  }

  // Department switch (header dropdown) — among the roles assigned to this user.
  const active = getActiveRole(authService.getRoles());
  const has = (r: string) => active === r;
  // THE TRANSPORT MANAGER'S OVERVIEW IS THE LIVE OPERATIONS BOARD (owner word,
  // 20 Nov 2026): the same four desks and trajectory the Fleet Director reads on
  // the wall, with every card opening its rows. The old Central Dashboard stays
  // for the Platform Admin's oversight seat; the TM no longer lands on it.
  if (has("Transport Manager")) return <LiveOpsBoard />;
  if (has("Platform Admin")) return <CentralDashboard data={data} />;
  if (has("Fleet Operations")) return <FleetManagerDashboard {...data} />;
  // FLEET FIELD OPS lands on the registry (role-home) but keeps a dashboard
  // view of the yard when it opens the app root — the same fleet lens, without
  // the dispatch-planning boards it does not work.
  if (has("Fleet Field Ops") || has("Fleet Field Operations")) return <FleetManagerDashboard {...data} />;
  if (has("Diesel")) return <FuelManagerDashboard {...data} />;
  if (has("Accounts")) return <AccountantDashboard {...data} />;
  if (has("Security")) return <GateDashboard {...data} />;
  if (has("HR")) return <HRDashboard {...data} />;
  if (has("Engineering")) return <EngineerDashboard {...data} />;
  // PROCUREMENT rides the same buying desk as the store — one loop, per PRD §5.
  if (has("Parts & Store") || has("Procurement")) return <ProcurementDashboard {...data} />;

  return <CentralDashboard data={data} />;
}
