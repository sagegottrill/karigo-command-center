import { Link, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  Briefcase,
  CircleHelp,
  CirclePlus,
  Droplets,
  FilePlus,
  Fuel,
  LayoutDashboard,
  List,
  LogOut,
  MapPinCheck,
  MessageSquare,
  MoreVertical,
  Navigation,
  Package,
  PackageSearch,
  ShieldCheck,
  Truck,
  Users,
  Wrench,
  CircleDollarSign,
  BarChart3,
  ScrollText,
  History,
} from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { authService } from "@/lib/fleetopsx/services";
import { hardLogout } from "@/lib/fleetopsx/session";
import { Route as RootRoute } from "../../routes/__root";
import { useLiveBadges } from "@/lib/fleetopsx/use-live-badges";

import { SidebarCollapseButton } from "./sidebar-collapse-button";
type AdminNavItem = {
  label: string;
  to: string;
  icon: typeof LayoutDashboard;
  /**
   * Which live badge count drives the orange dot (only rendered when > 0).
   *
   * `module:<name>` counts the unread notifications that department SENT which
   * are a REQUEST to this user (the server names his role as the one to act).
   * Plain news from a desk — a truck out of the gate, a location update — stays
   * in the notification centre and no longer lights the rail.
   */
  liveDot?:
    | "partnerRequests"
    | "fleetDispatch"
    | "passwordRequests"
    | "unread"
    | "messages"
    | "partInventory"
    | "engineeringRequests"
    | `module:${string}`;
  /** Rendered indented beneath the item above — e.g. Internal Request under New Request. */
  sub?: boolean;
};

type AdminNavGroup = {
  label?: string;
  items: AdminNavItem[];
};

/** Figma Admin sidebar — Central Dashboard + circle-outline plus for New Account */
const ADMIN_GROUPS: AdminNavGroup[] = [
  {
    items: [
      // The manager's overview IS the Live Operations board (owner word,
      // 20 Nov 2026) — one screen, four desks, no map.
      { label: "Live Operations", to: "/workspace/app", icon: LayoutDashboard },
      // Petroline's own haulage: a request raised here enters the same lifecycle
      // as a partner's, which is what books the cost against the trip.
      { label: "New Request", to: "/workspace/app/new-request", icon: FilePlus },
      // The Transport Manager's own raise: a tank draw that lands straight in the
      // diesel attendant's waiting queue. Fortune moved it out of DEPARTMENTS to
      // slim the sidebar — it now nests under New Request as "Internal Request".
      { label: "Internal Request", to: "/workspace/app/fuel-request", icon: CirclePlus, sub: true },
    ],
  },
  // INTERNAL FIRST, PARTNER BELOW IT (owner word, 28 Nov 2026: "Internal account,
  // put it before partner. Let partner be down"). The company's own staff seats
  // are the ones this desk is in all day; the partner block sits under them.
  {
    label: "INTERNAL Account",
    items: [
      { label: "New Account", to: "/workspace/app/add-account", icon: CirclePlus },
      { label: "Account Management", to: "/workspace/app/manage-account", icon: Users },
      {
        label: "Password Request",
        to: "/workspace/app/password-request",
        icon: CircleHelp,
        liveDot: "passwordRequests",
      },
    ],
  },
  {
    label: "PARTNER Account",
    items: [
      { label: "New Account", to: "/workspace/app/add-partner", icon: CirclePlus },
      { label: "Account Management", to: "/workspace/app/manage-partner", icon: Users },
      {
        label: "Partner Requests",
        to: "/workspace/app/partner-requests",
        icon: CircleHelp,
        liveDot: "partnerRequests",
      },
    ],
  },
  {
    label: "DEPARTMENTS",
    // THE RAIL FOLLOWS THE OWNER'S NUMBERED LIST (30 Nov 2026, handwritten note):
    // 1 Fleet Operations · 2 Engineering · 3 Procurement · 4 Diesel & Gas ·
    // 5 Accounts · 6 Fuel Pricing · 7 Gate Security · 8 HR & Personnel ·
    // 9 Manage Fleet · 10 Tracking Operations · 11 Live Tracking ·
    // 12 Store & Inventory · 13 Part Inventory. Do not re-sort this block.
    items: [
      {
        label: "Fleet Operation",
        to: "/workspace/app/fleet",
        icon: Truck,
        liveDot: "fleetDispatch",
      },
      // THE ONE ENGINEERING PLACE — the merged board: the authorization desk,
      // the maintenance queues, log and report are sections of one page, so the
      // sidebar names the department once (the live dot reads its queue).
      { label: "Engineering", to: "/workspace/app/engineering-requests", icon: Wrench, liveDot: "engineeringRequests" },
      // The buying desk: requests in, receipts out, the paper trail beside it.
      // The badge is the RECEIPTS WAITING FOR HIM TO CONFIRM (module
      // `Procurement`), not the shelf's stockout count — that is the buying
      // desk's work, and it badged this rail for a job he does not do.
      { label: "Procurement", to: "/workspace/app/procurement", icon: PackageSearch, liveDot: "module:Procurement" },
      // The department's own ledger: litres in the tank, litres dispensed, and
      // what the Transport Manager's rate turned them into. Shown as
      // "Diesel & Gas" — the department used to be labeled "Lubricant".
      {
        label: "Diesel & Gas",
        to: "/workspace/app/lubricant",
        icon: Droplets,
        liveDot: "module:Fuel & Lubricant",
      },
      {
        label: "Accounts",
        to: "/workspace/app/accounts",
        icon: CircleDollarSign,
        liveDot: "module:Accounts",
      },
      { label: "Fuel Pricing", to: "/workspace/app/fuel-pricing", icon: Fuel },
      // The gate house: every departure and return Security logged. The TM reads
      // this log — a truck that has not left, or never came back, is his problem —
      // but the stamps themselves stay with Security.
      {
        label: "Gate Security",
        to: "/workspace/app/gate",
        icon: ShieldCheck,
        liveDot: "module:Gate Security",
      },
      { label: "HR & Personnel", to: "/workspace/app/hr", icon: Users, liveDot: "module:HR & Personnel" },
      // The fleet itself: add a head or tail, correct it, block one off or retire
      // it. Transport Manager's call alone — Fleet Ops works the trucks, it does
      // not decide which trucks exist.
      { label: "Manage Fleet", to: "/workspace/app/fleet-registry", icon: Truck },
      // Tracking Operations board: the TM watches every truck on the road here.
      {
        label: "Tracking Operations",
        to: "/workspace/app/active-dispatch",
        icon: Navigation,
        liveDot: "module:Tracking",
      },
      { label: "Live Tracking", to: "/workspace/app/live-tracking", icon: MapPinCheck },
      // STORE & INVENTORY — the TM's store at a glance: valuation, consumption,
      // reorder watchlist, fast movers, truck spend and dead stock on one page.
      // The working shelf and its queues stay on Part Inventory below it.
      { label: "Store & Inventory", to: "/workspace/app/store/inventory", icon: Package, liveDot: "partInventory" },
      // The TM's own Part Inventory desk per the approved design: procurement
      // authorisation queue + the shelf as card tiles. The store's own working
      // page stays at /parts for the department logins only.
      { label: "Part Inventory", to: "/workspace/app/part-inventory", icon: PackageSearch, liveDot: "partInventory" },
    ],
  },
  {
    label: "OVERSIGHT",
    items: [
      // The TM's end-to-end read of every department at once: requests, cost,
      // litres and destinations in one window, computed from the live truth.
      // Everything the store has issued, read two ways: the tickets as signed,
      // and truck by truck — how many times each part went to which truck. The
      // figures sit in his indirect cost, so he must be able to see them.
      { label: "Store Issues", to: "/workspace/app/store/issue-history", icon: History },
      { label: "Analytics & Reports", to: "/workspace/app/analytics", icon: BarChart3 },
      // The custody record: every write the platform made, every actor, every
      // sign-in — read-only by design, filtered and categorized server-side.
      { label: "Audit Trail", to: "/workspace/app/audit-trail", icon: ScrollText },
    ],
  },
  {
    items: [
      // NO BADGE ON THE TM'S NOTIFICATION ITEM (owner word, 24 Nov 2026: "just
      // remove the notification for TM, it is adding no value"). The count kept
      // advertising alerts he does not act on, and the rail's department items
      // already carry the queues that are his. The bell in the header still
      // opens the centre; this rail item is a link and nothing more.
      { label: "Notification", to: "/workspace/app/notifications", icon: Bell },
      // One operations thread per dispatch — the TM reads the same conversation
      // the partner and every department in the loop are writing in.
      {
        label: "Messages",
        to: "/workspace/app/messages",
        icon: MessageSquare,
        liveDot: "messages",
      },
    ],
  },
];

function isPathActive(pathname: string, to: string) {
  if (to === "/workspace/app")
    return pathname === "/workspace/app" || pathname === "/workspace/app/";
  return pathname === to || pathname.startsWith(`${to}/`);
}

export function TransportAdminSidebar({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { tenantName, tenantLogo } = RootRoute.useRouteContext();
  const [showLogout, setShowLogout] = useState(false);
  const [mounted, setMounted] = useState(false);
  const badges = useLiveBadges();

  const liveDotCount = (dot?: AdminNavItem["liveDot"]) => {
    if (dot?.startsWith("module:")) return badges.moduleAction[dot.slice("module:".length)] ?? 0;
    return dot === "partnerRequests"
      ? badges.partnerRequestsPending
      : dot === "fleetDispatch"
        ? badges.fleetDispatchPending
        : dot === "passwordRequests"
          ? badges.passwordRequestsPending
          : dot === "unread"
            ? badges.unreadNotifications
            : dot === "messages"
              ? badges.unreadMessages
              : dot === "partInventory"
                ? badges.moduleAction.Inventory ?? 0
                : dot === "engineeringRequests"
                  ? badges.moduleAction.Engineering ?? 0
                  : 0;
  };

  useEffect(() => {
    setMounted(true);
  }, []);

  const currentUser = authService.getCurrentUser();
  const userName = mounted && currentUser?.name ? currentUser.name : "";
  const userEmail = mounted && currentUser?.email ? currentUser.email : "";
  const userInitials = mounted && currentUser?.initials ? currentUser.initials : "";
  const logoSrc = tenantLogo || "/figma/petroline-logo.png";
  const [logoBroken, setLogoBroken] = useState(false);
  const displayLogo = logoBroken ? "/figma/petroline-logo.png" : logoSrc;

  const handleLogout = () => {
    hardLogout("/workspace/login");
  };

  return (
    <>
      {!collapsed && (
        <div className="fixed inset-0 z-40 bg-black/50 md:hidden" onClick={onToggle} />
      )}

      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex h-screen shrink-0 flex-col bg-[#1B2432] transition-all duration-300 md:sticky md:top-0",
          collapsed ? "-translate-x-full md:translate-x-0 md:w-[80px]" : "translate-x-0 w-[240px]",
        )}
      >
        {/* Wave-style edge toggle — the circular chevron on the sidebar's right edge */}
        <SidebarCollapseButton collapsed={collapsed} onToggle={onToggle} />
        {/* Logo — Figma 107×60 in 20px padded container */}
        <Link
          to="/workspace/account-type"
          className={cn(
            "flex w-full items-end px-5 py-2",
            collapsed ? "justify-center px-2" : "justify-end",
          )}
        >
          <img
            src={displayLogo}
            alt={tenantName || "Petroline"}
            className={cn("object-contain", collapsed ? "h-10 w-10" : "h-[60px] w-[107px]")}
            onError={() => setLogoBroken(true)}
          />
        </Link>

        <nav className="sleek-scrollbar flex flex-1 flex-col items-center overflow-y-auto py-5">
          <div
            className={cn(
              "flex w-full flex-col gap-5",
              collapsed ? "items-center px-2" : "w-[224px]",
            )}
          >
            {ADMIN_GROUPS.map((group, gi) => (
              <div key={group.label ?? `top-${gi}`} className="flex w-full flex-col gap-[5px]">
                {group.label && !collapsed && (
                  <span className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-white/70">
                    {group.label}
                  </span>
                )}
                {group.items.map((item) => {
                  const active = isPathActive(pathname, item.to);
                  const Icon = item.icon;
                  const dotCount = liveDotCount(item.liveDot);
                  return (
                    <Link
                      key={`${group.label}-${item.label}-${item.to}`}
                      to={item.to}
                      title={collapsed ? item.label : undefined}
                      className={cn(
                        "flex h-8 items-center gap-2 overflow-hidden rounded p-2",
                        collapsed ? "w-8 justify-center" : "w-full",
                        item.sub && !collapsed && "pl-8",
                        active ? "bg-[#ED351D]" : "hover:bg-white/5",
                      )}
                    >
                      <span className="relative shrink-0">
                        <Icon
                          className={cn("size-4 shrink-0", active ? "text-white" : "text-white")}
                          strokeWidth={1.5}
                        />
                        {collapsed && dotCount > 0 && (
                          <span className="absolute -right-1.5 -top-1 size-2 rounded-[10px] bg-[#ED351D] ring-2 ring-[#1B2432]" />
                        )}
                      </span>
                      {!collapsed && (
                        <>
                          <span className="flex-1 truncate text-[14px] font-normal leading-5 tracking-[0.4px] text-white">
                            {item.label}
                          </span>
                          {dotCount > 0 && (
                            <span className="grid h-5 min-w-5 shrink-0 place-items-center rounded-[10px] bg-[#ED351D] px-1 text-[12px] font-medium leading-none tracking-[0.4px] text-white tabular-nums">
                              {dotCount > 9 ? "9+" : dotCount}
                            </span>
                          )}
                        </>
                      )}
                    </Link>
                  );
                })}
              </div>
            ))}
          </div>
        </nav>

        <div className="w-full p-2">
          {showLogout && (
            <button
              type="button"
              onClick={handleLogout}
              className="mb-2 flex h-10 w-full items-center justify-center gap-2 rounded border border-[#ED351D] bg-[#ED351D]/10 text-[14px] font-medium text-[#ED351D]"
            >
              <LogOut className="size-3.5" />
              {!collapsed && "Log Out"}
            </button>
          )}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setShowLogout((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") setShowLogout((v) => !v);
            }}
            className={cn(
              "flex h-12 w-full cursor-pointer items-center gap-2 overflow-hidden rounded p-2 hover:bg-white/5",
              collapsed && "justify-center",
            )}
          >
            {/* The initials tile: a light grey square vanished against the navy
                rail — darkened so it reads as a tile, not a hole. */}
            <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-[#3B4657]">
              <span className="text-[14px] font-semibold tracking-[0.4px] text-white">
                {userInitials}
              </span>
            </div>
            {!collapsed && (
              <>
                <div className="min-w-0 flex-1 text-left">
                  <p className="truncate text-[14px] font-medium leading-[17.5px] tracking-[0.4px] text-white">
                    {userName}
                  </p>
                  <p className="truncate text-[12px] font-normal leading-4 tracking-[0.4px] text-[#5C6470]">
                    {userEmail}
                  </p>
                </div>
                <div className="shrink-0 p-0.5">
                  <MoreVertical className="size-4 text-white/70" />
                </div>
              </>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}

/** Figma Admin mobile bottom tab bar (472:17760) */
const ADMIN_MOBILE_NAV = [
  { label: "Dashboard", to: "/workspace/app", icon: LayoutDashboard, match: ["exact"] as const },
  {
    label: "Partners",
    to: "/workspace/app/manage-partner",
    icon: Briefcase,
    matchPrefixes: [
      "/workspace/app/manage-partner",
      "/workspace/app/add-partner",
      "/workspace/app/partner-requests",
    ],
  },
  {
    label: "Internal Staff",
    to: "/workspace/app/manage-account",
    icon: Users,
    matchPrefixes: [
      "/workspace/app/manage-account",
      "/workspace/app/add-account",
      "/workspace/app/password-request",
    ],
  },
  {
    label: "Department",
    to: "/workspace/app/fleet",
    icon: List,
    matchPrefixes: [
      "/workspace/app/fleet",
      "/workspace/app/hr",
      "/workspace/app/engineering",
      "/workspace/app/fuel-pricing",
      "/workspace/app/fuel-request",
    ],
  },
  {
    label: "Notification",
    to: "/workspace/app/notifications",
    icon: Bell,
    matchPrefixes: ["/workspace/app/notifications"],
  },
  {
    label: "Messages",
    to: "/workspace/app/messages",
    icon: MessageSquare,
    matchPrefixes: ["/workspace/app/messages"],
  },
] as const;

function isMobileNavActive(pathname: string, item: (typeof ADMIN_MOBILE_NAV)[number]) {
  if ("match" in item && item.match?.[0] === "exact") {
    return pathname === "/workspace/app" || pathname === "/workspace/app/";
  }
  if ("matchPrefixes" in item && item.matchPrefixes) {
    return item.matchPrefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  }
  return isPathActive(pathname, item.to);
}

export function TransportAdminMobileNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const badges = useLiveBadges();

  /**
   * Each tab carries ITS OWN count, exactly like the desktop sidebar — the tab
   * bar used to stamp the unread-notification number on all five tabs, so
   * "Internal Staff" advertised 9 unread notifications and told the reader
   * nothing about the password requests it actually leads to.
   */
  const countFor = (label: (typeof ADMIN_MOBILE_NAV)[number]["label"]) =>
    label === "Partners"
      ? badges.partnerRequestsPending
      : label === "Internal Staff"
        ? badges.passwordRequestsPending
        : label === "Department"
          ? badges.fleetDispatchPending
          : label === "Notification"
            ? 0
            : label === "Messages"
              ? badges.unreadMessages
              : 0;

  return (
    <nav className="fixed inset-x-0 bottom-0 z-40 flex h-[74px] items-stretch bg-[#1B2432] px-2 py-1 shadow-[0px_4px_4px_rgba(0,0,0,0.15),0px_1px_1.5px_rgba(0,0,0,0.3)] md:hidden">
      {ADMIN_MOBILE_NAV.map((item) => {
        const active = isMobileNavActive(pathname, item);
        const Icon = item.icon;
        const count = countFor(item.label);
        return (
          <Link
            key={item.to}
            to={item.to}
            className={cn(
              "relative flex flex-1 flex-col items-center justify-center gap-1 px-0.5",
              active ? "border-b-[5px] border-white text-white" : "text-white/70",
            )}
          >
            <span className="relative">
              <Icon className="size-5" strokeWidth={1.5} />
              {count > 0 && (
                <span className="absolute -right-3 -top-1 grid size-4 place-items-center rounded-[10px] bg-[#ED351D] text-[10px] font-medium text-white">
                  {count > 9 ? "9+" : count}
                </span>
              )}
            </span>
            <span className="w-full text-center text-[10px] font-medium leading-tight">
              {item.label}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
