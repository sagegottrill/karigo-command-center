import { Link, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  Droplets,
  History,
  LayoutGrid,
  List,
  ListTree,
  LogOut,
  MessageSquare,
  MoreVertical,
  Package,
  PackageSearch,
  PackageCheck,
  Receipt,
  Truck,
  Users,
  Wallet,
  Wrench,
} from "lucide-react";
import { useEffect, useState } from "react";
import { authService } from "@/lib/fleetopsx/services";
import { hardLogout } from "@/lib/fleetopsx/session";
import { isActiveRoute } from "./department-nav-route";
import {
  STORE_HOME,
  STORE_ISSUE_HISTORY,
  STORE_PARTS_REQUEST,
  STORE_PROCUREMENT,
  STORE_PAGES,
} from "@/lib/fleetopsx/store-routes";
import { cn } from "@/lib/utils";
import { Route as RootRoute } from "../../routes/__root";
import { useLiveBadges } from "@/lib/fleetopsx/use-live-badges";

import { SidebarCollapseButton } from "./sidebar-collapse-button";
/**
 * The department portals that own their own record instead of borrowing the
 * Transport Manager's admin sidebar.
 *
 * HR and Engineering used to fall through to the TM shell: their pages existed
 * and their roles landed on the right URL, but the sidebar, the header and the
 * nav were the manager's — so an HR login read "Transport Manager Portal" with
 * the manager's account menus on screen. A department is its own department; the
 * TM gets a glimpse of the data, not the department's desk.
 */
export type DepartmentKey =
  | "hr"
  | "engineering"
  | "inventory"
  | "parts"
  | "procurement"
  | "accounts"
  // The CAUGHT-NOTHING lane: a role no portal claims and the manager seats do
  // not own. It used to fall through to the Transport Manager's chrome — the
  // leak this portal exists to stop — and now gets its own minimal workspace
  // instead: notifications, messages, its overview, nothing of the manager's.
  | "generic";

type DepartmentNavItem = {
  label: string;
  to: string;
  icon: typeof Users;
  /**
   * The notification modules whose waiting work THIS item opens.
   *
   * A department is one desk under several spellings — the Engineering seat is
   * `Engineering`, the alert says "Head of Engineering" — so the number must be
   * the department's queue (the server's family-matched module count), never a
   * count of rows that spell this login's role exactly. Without this the rail
   * carried no number at all while the queue on the page behind it was full.
   */
  modules?: string[];
};

type DepartmentPortal = {
  /** Sidebar group heading. */
  heading: string;
  /** Header title + one-line description of what the portal is for. */
  title: string;
  subtitle: string;
  items: DepartmentNavItem[];
};

const DEPARTMENTS: Record<DepartmentKey, DepartmentPortal> = {
  // A department is more than one page: each module below is its own board, the
  // way Fleet Operation splits dispatch, fleet and history.
  /*
   * TWO PAGES — the register it works, and what has arrived.
   *
   * Licence & Compliance and Duty Roster were two more boards sitting in this
   * nav. Both asked questions the register itself already answers: every row
   * carries the licence number over its expiry date in red/amber, the headcount
   * above it counts who is expiring, expiring soon and with nothing on file, and
   * the status column says who is on the road. A department is not four places
   * to look for one answer, so the extra boards are gone and the register keeps
   * them.
   */
  hr: {
    heading: "HUMAN RESOURCES",
    title: "HR and Personnel Portal",
    subtitle: "Manage staff records and important documents",
    items: [
      { label: "Staff Record", to: "/workspace/app/hr", icon: Users, modules: ["HR & Personnel"] },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
    ],
  },
  // The STOREHOUSE: inbound stock, handoff queue, count variances. Its own
  // department — never folded into Engineering and never sharing Engineering's
  // nav.
  inventory: {
    heading: "PARTS & INVENTORY",
    title: "Parts & Inventory Portal",
    subtitle: "Inbound stock, handoff queue and shelf variances",
    items: [
      { label: "Inventory Desk", to: "/workspace/app/inventory-desk", icon: PackageCheck, modules: ["Inventory"] },
      { label: "Parts & Store", to: "/workspace/app/parts", icon: Package },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
      { label: "Messages", to: "/workspace/app/messages", icon: MessageSquare },
    ],
  },
  engineering: {
    // The desk is MAINTENANCE; the people at it are maintainers. "Engineering"
    // is the role key the API checks, not what the department is called on
    // screen — two names for one desk is how the workshop and its head got
    // confused.
    heading: "HEAD OF ENGINEERING",
    title: "Head of Engineering Portal",
    subtitle: "Requests, maintenance queues and the fleet report — one page",
    items: [
      {
        label: "Head of Engineering",
        to: "/workspace/app/engineering-requests",
        icon: LayoutGrid,
        modules: ["Engineering"],
      },
      { label: "Truck Availability", to: "/workspace/app/truck-availability", icon: Truck },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
      { label: "Messages", to: "/workspace/app/messages", icon: MessageSquare },
    ],
  },
  /*
   * The ACCOUNTS desk: the half of the money the Transport Manager does not own.
   *
   * He ENDORSES a dispatch's cost sheet; this desk PAYS it, records how the
   * money left (bank transfer or petty cash, the reference, the officer), and
   * issues the voucher for each dispatch it has paid. Two seats at the same
   * table, so they are two portals — the cash is not the manager's to move, and
   * the endorsement is not the accountant's to give.
   */
  accounts: {
    heading: "ACCOUNTS",
    title: "Accounts Portal",
    subtitle: "Capture and manage costs disbursal",
    items: [
      { label: "Dispatch Disbursal", to: "/workspace/app/disbursal", icon: Wallet, modules: ["Accounts"] },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
    ],
  },
  // The caught-nothing lane (see DepartmentKey): a role that no portal claims
  // and the manager seats do not own keeps a minimal workspace of its own —
  // its overview, its notifications, its messages — and never inherits the
  // Transport Manager's sidebar the way the old fall-through showed it.
  generic: {
    heading: "WORKSPACE",
    title: "Workspace",
    subtitle: "Your notifications, messages and overview",
    items: [
      { label: "Overview", to: "/workspace/app", icon: LayoutGrid },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
      { label: "Messages", to: "/workspace/app/messages", icon: MessageSquare },
    ],
  },
  // PROCUREMENT — its own department, its own rail, its own header. The buying
  // desk opens on the desk itself: the inbox, the low-stock POs, receiving,
  // vendors, price history and the receipts it files.
  procurement: {
    heading: "PROCUREMENT",
    title: "Procurement Portal",
    subtitle:
      "Requisitions from every department, purchase receipts and the vendor paper trail.",
    items: [
      {
        label: "Procurement Desk",
        to: "/workspace/app/procurement",
        icon: PackageSearch,
        // Buying work is filed under the Inventory module (out-of-stock asks,
        // restock orders) — the desk's queue, counted by department not by
        // spelling.
        modules: ["Inventory"],
      },
      // The desk own shelf book: unit price and cost on every line, typed
      // here on a new line and editable on the ones already there. The store
      // works the same rows on its own page, without money on it.
      { label: "Inventory", to: "/workspace/app/procurement/inventory", icon: Package },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
      { label: "Messages", to: "/workspace/app/messages", icon: MessageSquare },
    ],
  },
  // The STORE DEPARTMENT as ITS OWN approved portal (Figma · Store Module, 25
  // Oct 2026): five pages, one name — "Store and Parts Inventory Portal". The
  // old combined Parts & Store board is gone for this department: the store
  // now works Parts Request (approved engineering tickets), Store Inventory
  // (the shelf, stock and unit pricing), Procurement Request (the buys it
  // raises), Issue History (the dispense record) and the Notification center.
  parts: {
    heading: "STORE INVENTORY",
    title: "Store and Parts Inventory Portal",
    subtitle:
      "Manage the lifecycle of every inventory item within the company to maintain data integrity.",
    items: [
      // The store pages' addresses come from [store-routes.ts] — the one
      // registry the nav, the role landings and the unit check share. Labels
      // in the rail's approved order: the request queue first, then the shelf.
      { label: "Parts Request", to: STORE_PARTS_REQUEST, icon: List, modules: ["Inventory"] },
      { label: "Store Inventory", to: STORE_HOME, icon: Package },
      { label: "Procurement Request", to: STORE_PROCUREMENT, icon: ListTree },
      { label: "Issue History", to: STORE_ISSUE_HISTORY, icon: History },
      // Diesel, gas and oils are the store's other ask — the TM authorizes
      // those, not the Head of Engineering (only repairs go to him).
      {
        label: "Fuel & Oil Request",
        to: "/workspace/app/fuel-request",
        icon: Droplets,
        modules: ["Fuel & Lubricant"],
      },
      { label: "Notifications", to: "/workspace/app/notifications", icon: Bell },
      // The store's own inbox. Every other desk keeps Messages in its rail; the
      // store had none, so a store officer could never read (or print) the
      // thread the badge was counting.
      { label: "Messages", to: "/workspace/app/messages", icon: MessageSquare },
    ],
  },
};

export function departmentPortal(key: DepartmentKey) {
  return DEPARTMENTS[key];
}

/**
 * The same shell, named for the seat reading it.
 *
 * Engineering's portal is shared by the workshop, the Engineering Manager and
 * the Head of Engineering. Only the Head's seat is called "Head of Engineering";
 * a maintainer opening the same page reads "Maintenance", which is whose
 * department it is.
 */
export function departmentPortalFor(key: DepartmentKey, roles: string[]) {
  const portal = DEPARTMENTS[key];
  if (key !== "engineering") return portal;
  if (roles.some((r) => /^head of engineering$/i.test(String(r).trim()))) return portal;
  return {
    ...portal,
    heading: "MAINTENANCE",
    title: "Maintenance Portal",
    items: portal.items.map((item) =>
      item.to === "/workspace/app/engineering-requests"
        ? { ...item, label: "Maintenance" }
        : item,
    ),
  };
}

/** The roles that ARE this department. Spellings are the ones the API issues. */
const DEPARTMENT_ROLES: Record<DepartmentKey, RegExp> = {
  hr: /^(hr|hr & personnel|hr and personnel|personnel)$/i,
  // The ENGINEERING MANAGER rides the same department shell — his one seat on
  // the board is the HOE review desk, but the chrome around it is this too.
  engineering:
    /^(engineering( manager)?|head of engineering|engineering and maintenance|engineering & maintenance)$/i,
  // The STOREHOUSE desk: Inventory, its head, and the floor attendants.
  inventory:
    /^(inventory|head of inventory|store floor attendant|inventory & store|inventory manager)$/i,
  // The STORE DEPARTMENT: a Parts & Store login gets ITS OWN portal, never
  // Engineering's shell and never the manager's dashboard. Parts & Inventory
  // is its own department — the thing the brief has said three times.
  parts: /^(parts & store|parts and store|parts|store|storehouse)$/i,
  // PROCUREMENT IS ITS OWN DEPARTMENT (PRD §1–7, Nov 2026): the buying desk
  // receives every desk's request, buys it, files the proof of purchase and
  // owns the price trail. It is deliberately NOT the store floor — the store
  // keeps the shelf, procurement keeps the money.
  procurement:
    /^(procurement( officer| manager| clerk| lead)?|head of procurement|purchasing( officer| manager)?|buyer|supply officer)$/i,
  // Never true: the generic lane is assigned by the shell picker, not by a role
  // spelling. Its ROLES entry exists only to satisfy the record.
  generic: /\bneverassigned\b/i,
  // The money desk. `Accountant` is the same department's second seat, and the
  // API issues both spellings.
  accounts: /^(accounts|accountant|accounts officer|accounts clerk|finance|finance officer)$/i,
};

/**
 * Does this session belong in the department's own portal?
 *
 * The Transport Manager (and the Platform Admin who supervises every tenant) is
 * deliberately excluded: they read these records as an audit, and the shell they
 * get is the manager's. So is anyone holding another department's role — Fleet
 * Ops has its own portal and must not be pulled into HR's.
 */
export function shouldUseDepartmentShell(roles: string[], key: DepartmentKey) {
  if (roles.includes("Transport Manager") || roles.includes("Platform Admin")) return false;
  if (roles.includes("Fleet Operations")) return false;
  if (roles.some((r) => /tracking|security|gate|loading|lubricant|fuel/i.test(r))) return false;
  return roles.some((r) => DEPARTMENT_ROLES[key].test(r));
}

export function shouldUseHrShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "hr");
}

export function shouldUseEngineeringShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "engineering");
}

export function shouldUseInventoryShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "inventory");
}

export function shouldUsePartsStoreShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "parts");
}

/** The buying desk's own portal — never the store's, never the manager's. */
export function shouldUseProcurementShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "procurement");
}

/**
 * The Accounts desk's own portal.
 *
 * A person who holds Accounts AND another department is already excluded by
 * `shouldUseDepartmentShell` from riding into a department that is not theirs.
 */
export function shouldUseAccountsShell(roles: string[]) {
  return shouldUseDepartmentShell(roles, "accounts");
}

function useBadges() {
  const { unreadNotifications, unreadMessages, moduleUnread } = useLiveBadges();
  return { unreadNotifications, unreadMessages, moduleUnread };
}

/**
 * How much of THIS department's work is waiting, from the server's own
 * per-module split (already family-matched: an alert addressed to
 * "Head of Engineering" counts for the Engineering seat, a "Procurement" row
 * for the buying desk). Zero when the item opens no queue of its own.
 */
function departmentBadge(
  item: DepartmentNavItem,
  moduleUnread: Record<string, number>,
) {
  return (item.modules ?? []).reduce((n, m) => n + (moduleUnread[m] ?? 0), 0);
}

export function DepartmentSidebar({
  department,
  collapsed,
  onToggle,
}: {
  department: DepartmentKey;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const portal = departmentPortalFor(department, authService.getRoles());
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navItems = portal.items;
  const itemTos = navItems.map((i) => i.to);
  const { tenantName, tenantLogo } = RootRoute.useRouteContext();
  const [showLogout, setShowLogout] = useState(false);
  const [mounted, setMounted] = useState(false);
  const { unreadNotifications, unreadMessages, moduleUnread } = useBadges();

  useEffect(() => {
    setMounted(true);
  }, []);

  const currentUser = authService.getCurrentUser();
  const userName = mounted && currentUser?.name ? currentUser.name : "";
  const userEmail = mounted && currentUser?.email ? currentUser.email : "";
  const userInitials = mounted && currentUser?.initials ? currentUser.initials : "";
  const logoSrc = tenantLogo || "/figma/petroline-logo.png";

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
        <Link
          to="/workspace/account-type"
          className={cn(
            "flex w-full items-end px-5 py-2",
            collapsed ? "justify-center px-2" : "justify-end",
          )}
        >
          <img
            src={logoSrc}
            alt={tenantName || "Petroline"}
            className={cn("object-contain", collapsed ? "h-10 w-10" : "h-[60px] w-[107px]")}
          />
        </Link>

        <nav className="sleek-scrollbar flex flex-1 flex-col items-center overflow-y-auto py-5">
          <div
            className={cn(
              "flex w-full flex-col gap-[5px]",
              collapsed ? "items-center px-2" : "w-[224px]",
            )}
          >
            {!collapsed && (
              <span className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-white/70">
                {portal.heading}
              </span>
            )}
            {navItems.map((item) => {
              const active = isActiveRoute(pathname, item.to, itemTos);
              const Icon = item.icon;
              // Only the Inbox items carry a count — a badge on "Staff Records"
              // advertised unread notifications and told the reader nothing.
              const isMessages = item.to.includes("messages");
              const isNotifications = item.to.includes("notifications");
              const badgeCount = isMessages
                ? unreadMessages
                : isNotifications
                  ? unreadNotifications
                  : departmentBadge(item, moduleUnread);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  title={collapsed ? item.label : undefined}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-8 items-center gap-2 overflow-hidden rounded p-2",
                    collapsed ? "w-8 justify-center" : "w-full",
                    active ? "bg-[#ED351D]" : "hover:bg-white/5",
                  )}
                >
                  <Icon className="size-4 shrink-0 text-white" strokeWidth={1.5} />
                  {!collapsed && (
                    <>
                      <span className="flex-1 truncate text-[14px] font-normal leading-5 tracking-[0.4px] text-white">
                        {item.label}
                      </span>
                      {badgeCount > 0 && (
                        <span
                          className={cn(
                            "grid h-5 min-w-5 shrink-0 place-items-center rounded-[10px] px-1 text-[12px] tracking-[0.4px]",
                            active ? "bg-white text-[#ED351D]" : "bg-[#ED351D] text-white",
                          )}
                        >
                          {badgeCount}
                        </span>
                      )}
                    </>
                  )}
                </Link>
              );
            })}
          </div>
        </nav>

        <div className="w-full p-2">
          {showLogout && (
            <button
              type="button"
              onClick={() => hardLogout("/workspace/login")}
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
            {/* Same tile as the TM sidebar: dark grey on the navy rail, not light. */}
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

/**
 * The department's modules as a tab strip, for the top of every module page.
 *
 * The department's own people find these in their sidebar; the Transport Manager
 * (who borrows his own admin sidebar and holds no link to them) reaches the rest
 * of the department here. Inbox items stay out — they are not a module.
 */
export function DepartmentTabs({ department }: { department: DepartmentKey }) {
  const portal = departmentPortalFor(department, authService.getRoles());
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const modules = portal.items.filter(
    (item) => !item.to.includes("/notifications") && !item.to.includes("/messages"),
  );
  if (modules.length < 2) return null;
  const moduleTos = modules.map((i) => i.to);

  return (
    <div className="flex w-full items-center gap-1 overflow-x-auto border-b border-[#E2E5E9] bg-white px-5 max-md:px-2">
      {modules.map((item) => {
        const active = isActiveRoute(pathname, item.to, moduleTos);
        const Icon = item.icon;
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-[14px] tracking-[0.4px] transition-colors",
              active
                ? "border-[#ED351D] font-medium text-[#ED351D]"
                : "border-transparent text-[#5C6470] hover:text-[#1B2432]",
            )}
          >
            <Icon className="size-4 shrink-0" strokeWidth={1.5} />
            <span className="whitespace-nowrap">{item.label}</span>
          </Link>
        );
      })}
    </div>
  );
}

/**
 * A department's boards as a tab strip, driven by state instead of routes.
 *
 * `DepartmentTabs` above reads the path — it serves departments whose modules
 * are separate pages. Some departments (Accounts) hold their boards on ONE
 * page and switch views on it, the way the reader sees it: tabs across the
 * top, active one underlined red. Same visual language, no URLs involved.
 */
export function DepartmentTabStrip({
  items,
  active,
  onSelect,
}: {
  items: Array<{ label: string; icon: typeof Users }>;
  active: string;
  onSelect: (label: string) => void;
}) {
  return (
    <div className="flex w-full items-center gap-1 overflow-x-auto border-b border-[#E2E5E9] bg-white px-5 max-md:px-2">
      {items.map((item) => {
        const activeTab = item.label === active;
        const Icon = item.icon;
        return (
          <button
            key={item.label}
            type="button"
            onClick={() => onSelect(item.label)}
            className={cn(
              "flex h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-[14px] tracking-[0.4px] transition-colors",
              activeTab
                ? "border-[#ED351D] font-medium text-[#ED351D]"
                : "border-transparent text-[#5C6470] hover:text-[#1B2432]",
            )}
          >
            <Icon className="size-4 shrink-0" strokeWidth={1.5} />
            <span className="whitespace-nowrap">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function DepartmentMobileNav({ department }: { department: DepartmentKey }) {
  const portal = departmentPortalFor(department, authService.getRoles());
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { unreadNotifications, unreadMessages, moduleUnread } = useBadges();
  const portalItemsTos = portal.items.map((i) => i.to);

  return (
    <nav className="fixed inset-x-0 bottom-0 z-40 flex h-[74px] items-stretch bg-[#1B2432] px-5 py-1 shadow-[0px_4px_4px_rgba(0,0,0,0.15),0px_1px_1.5px_rgba(0,0,0,0.3)] md:hidden">
      {portal.items.map((item) => {
        const active = isActiveRoute(pathname, item.to, portalItemsTos);
        const Icon = item.icon;
        const isMessages = item.to.includes("messages");
        const isNotifications = item.to.includes("notifications");
        const badgeCount = isMessages
          ? unreadMessages
          : isNotifications
            ? unreadNotifications
            : departmentBadge(item, moduleUnread);
        const shortLabel = item.label === "Notifications" ? "Notification" : item.label;
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative flex flex-1 flex-col items-center justify-center gap-1 px-0.5",
              active ? "border-b-[5px] border-white text-white" : "text-white/70",
            )}
          >
            <span className="relative">
              <Icon className="size-[22px]" strokeWidth={1.5} />
              {badgeCount > 0 && (
                <span className="absolute -right-3 -top-1 grid h-4 min-w-4 place-items-center rounded-[10px] bg-[#ED351D] px-0.5 text-[10px] font-medium text-white">
                  {badgeCount}
                </span>
              )}
            </span>
            <span className="w-full text-center text-[10px] font-medium leading-tight">
              {shortLabel}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
