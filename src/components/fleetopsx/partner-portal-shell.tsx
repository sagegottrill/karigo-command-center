import { Link, Outlet, useLocation, useNavigate, useRouterState } from "@tanstack/react-router";
import { NotificationPopover } from "@/components/fleetopsx/notification-popover";
import {
  ArrowLeft,
  ArrowLeftRight,
  Bell,
  Fuel,
  LayoutDashboard,
  LogOut,
  MoreVertical,
  PackageCheck,
  PackageSearch,
  Truck,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { authService, notificationService, tenantService } from "@/lib/fleetopsx/services";
import { getTenantSlug } from "@/lib/fleetopsx/hostname";
import { setActiveRole } from "@/lib/fleetopsx/active-role";
import { getRoleHome } from "@/lib/fleetopsx/role-home";
import { displayStaffDepartment } from "@/lib/fleetopsx/staff-accounts";
import { hardLogout } from "@/lib/fleetopsx/session";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import { cn } from "@/lib/utils";
import { Route as RootRoute } from "../../routes/__root";

/** Shared Figma Partner Portal chrome — desktop sidebar + mobile header + bottom nav */
export function PartnerPortalShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { tenantLogo, tenantName } = RootRoute.useRouteContext();
  const [mounted, setMounted] = useState(false);
  const [showLogout, setShowLogout] = useState(false);
  // The account's second half: a partner created as a Loader runs a loading
  // site, so the shell offers its yard board beside the requesting tabs.
  const [isLoader, setIsLoader] = useState(false);
  // A LOADER works a yard, it raises no request and reads no partner's dispatch
  // list: an account tagged only "Partner Loader" gets the yard board alone.
  // A partner that both requests and loads keeps the requesting tabs.
  const [yardOnly, setYardOnly] = useState(false);
  const [logoSrc, setLogoSrc] = useState(tenantLogo || "/figma/petroline-logo.png");
  const [companyName, setCompanyName] = useState("Partner");
  const [userEmail, setUserEmail] = useState("");
  const [userInitials, setUserInitials] = useState("PT");
  const [unread, setUnread] = useState(0);
  // Departments this person ALSO holds — the partner portal is not a one-way door
  // for our own staff who run a partner account alongside their day job.
  const [otherRoles, setOtherRoles] = useState<string[]>([]);

  const switchToDepartment = (role: string) => {
    setActiveRole(role);
    window.dispatchEvent(new Event("fleetopsx:role-switched"));
    void navigate({ to: getRoleHome(role) });
  };

  useEffect(() => {
    setMounted(true);
    const roles = authService.getRoles();
    setIsLoader(roles.includes("Partner Loader"));
    setYardOnly(roles.includes("Partner Loader") && !roles.includes("Partner Requester"));
    const currentUser = authService.getCurrentUser();
    setCompanyName(currentUser?.partnerCompanyName || currentUser?.name || "Partner");
    setUserEmail(currentUser?.email || "");
    setUserInitials(currentUser?.initials || "PT");
    setOtherRoles(
      authService
        .getRoles()
        // "Partner Requester" / "Partner Loader" are account-type tags stamped
        // at partner creation, not departments — never offer them as switches.
        .filter((r: string) => r !== "Customer Portals (External)" && !r.startsWith("Partner ")),
    );
    // Uploaded partner company logo (persisted at account creation) takes
    // priority over the tenant logo in the side menu.
    if (currentUser?.companyLogo) setLogoSrc(currentUser.companyLogo);

    const slug = getTenantSlug();
    if (slug && slug !== "localhost" && slug !== "fleetopsx" && !currentUser?.companyLogo) {
      void tenantService
        .getBySlug(slug)
        .then((t) => {
          if (t?.logo) setLogoSrc(t.logo);
        })
        .catch(() => undefined);
    }

    let cancelled = false;
    void notificationService
      .getUnreadCount()
      .then((count) => {
        if (!cancelled && count !== null) setUnread(count);
      })
      .catch(() => {
        /* a failed poll keeps the last count — it is not "nothing waiting" */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Bell stays live: 10s poll (+ focus / tab-visible) instead of mount-only.
  useAutoRefresh(() => {
    void notificationService
      .getUnreadCount()
      .then((count) => {
        if (count !== null) setUnread(count);
      })
      .catch(() => {});
  });

  const handleLogout = () => {
    // Do not use authService.logout() — that hard-replaces to Internal login.
    hardLogout("/workspace/customer-portal/login");
  };

  const loadingSiteActive = pathname.includes("/loading-site");
  const dashActive =
    pathname.includes("/dashboard") ||
    (!pathname.endsWith("/request") &&
      !pathname.includes("/login") &&
      !pathname.includes("/fuel") &&
      !pathname.endsWith("/store") &&
      !loadingSiteActive &&
      pathname.includes("/customer-portal/"));
  const requestActive = pathname.endsWith("/request");
  const fuelActive = pathname.endsWith("/fuel");
  const storeActive = pathname.endsWith("/store");
  // A yard-only account has no dashboard to go back to — the board IS its home.
  const showBack =
    !yardOnly && !pathname.includes("/dashboard") && !pathname.includes("/login");

  const displayInitials = mounted ? userInitials : "PT";
  const displayCompany = mounted ? companyName : "Partner";
  const displayEmail = mounted ? userEmail : "";
  const displayLogo = mounted ? logoSrc : tenantLogo || "/figma/petroline-logo.png";

  return (
    <div className="flex min-h-screen w-full bg-[#F1F2F4]">
      <aside className="sticky top-0 hidden h-screen w-[240px] shrink-0 flex-col bg-[#1B2432] lg:flex">
        <Link to="/workspace/account-type" className="flex w-full items-end justify-end px-5 py-2">
          <img
            src={displayLogo}
            alt={tenantName || "Petroline"}
            className="h-[60px] w-[107px] object-contain"
          />
        </Link>
        <nav className="flex flex-1 flex-col items-center py-5">
          <div className="flex w-[224px] flex-col gap-[5px]">
            {!yardOnly ? (
              <>
                <span className="text-[11.4px] uppercase tracking-[0.4px] text-white/70">
                  Transport Request
                </span>
                <Link
                  to="/workspace/customer-portal/dashboard"
                  className={cn(
                    "flex h-8 items-center gap-2 rounded p-2",
                    dashActive ? "bg-[#ED351D]" : "hover:bg-white/5",
                  )}
                >
                  <LayoutDashboard className="size-4 text-white" strokeWidth={1.5} />
                  <span className="text-[14px] tracking-[0.4px] text-white">Dashboard</span>
                </Link>
                <Link
                  to="/workspace/customer-portal/request"
                  className={cn(
                    "flex h-8 items-center gap-2 rounded p-2",
                    requestActive ? "bg-[#ED351D]" : "hover:bg-white/5",
                  )}
                >
                  <Truck className="size-4 text-white" strokeWidth={1.5} />
                  <span className="text-[14px] tracking-[0.4px] text-white">New Request</span>
                </Link>
                {/* The partner's own diesel: asked here, authorised by the
                    Transport Manager, dispensed at our desk. */}
                <Link
                  to="/workspace/customer-portal/fuel"
                  className={cn(
                    "flex h-8 items-center gap-2 rounded p-2",
                    fuelActive ? "bg-[#ED351D]" : "hover:bg-white/5",
                  )}
                >
                  <Fuel className="size-4 text-white" strokeWidth={1.5} />
                  <span className="text-[14px] tracking-[0.4px] text-white">Diesel Request</span>
                </Link>
                {/* Spare parts, lubricants and tyres off our own shelf: the TM
                    approves, the store hands over on a delivery note. */}
                <Link
                  to="/workspace/customer-portal/store"
                  className={cn(
                    "flex h-8 items-center gap-2 rounded p-2",
                    storeActive ? "bg-[#ED351D]" : "hover:bg-white/5",
                  )}
                >
                  <PackageSearch className="size-4 text-white" strokeWidth={1.5} />
                  <span className="text-[14px] tracking-[0.4px] text-white">Store Request</span>
                </Link>
              </>
            ) : (
              <span className="text-[11.4px] uppercase tracking-[0.4px] text-white/70">
                Loading Site
              </span>
            )}
            {isLoader ? (
              <Link
                to="/workspace/customer-portal/loading-site"
                className={cn(
                  "flex h-8 items-center gap-2 rounded p-2",
                  loadingSiteActive ? "bg-[#ED351D]" : "hover:bg-white/5",
                )}
              >
                <PackageCheck className="size-4 text-white" strokeWidth={1.5} />
                <span className="text-[14px] tracking-[0.4px] text-white">Loading Site</span>
              </Link>
            ) : null}
          </div>
        </nav>
        <div className="p-2">
          {showLogout && (
            <button
              type="button"
              onClick={handleLogout}
              className="mb-2 flex h-10 w-full items-center justify-center gap-2 rounded border border-[#ED351D] bg-white text-[14px] font-medium text-[#ED351D]"
            >
              <LogOut className="size-3.5" />
              Log Out
            </button>
          )}
          {/* One person, two sides of the counter: someone who also holds a staff
              department can leave the partner portal without signing out. Hidden
              for a pure partner login, which has nowhere else to go. */}
          {otherRoles.length > 0 ? (
            <div className="mb-2 flex flex-col gap-1">
              {otherRoles.map((role) => (
                <button
                  key={role}
                  type="button"
                  onClick={() => switchToDepartment(role)}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded border border-white/20 text-[13px] font-medium text-white hover:bg-white/10"
                >
                  <ArrowLeftRight className="size-3.5" />
                  Switch to {displayStaffDepartment(role)}
                </button>
              ))}
            </div>
          ) : null}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setShowLogout((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") setShowLogout((v) => !v);
            }}
            className="flex h-12 w-full cursor-pointer items-center gap-2 rounded p-2 hover:bg-white/5"
          >
            <div className="grid size-8 shrink-0 place-items-center rounded-md bg-[#F1F2F4] text-[14px] text-[#5C6470]">
              {displayInitials}
            </div>
            <div className="min-w-0 flex-1 text-left">
              <p className="truncate text-[14px] font-medium text-white">{displayCompany}</p>
              <p className="truncate text-[12px] text-[#5C6470]">{displayEmail}</p>
            </div>
            <div className="shrink-0 p-0.5">
              <MoreVertical className="size-4 text-white/70" />
            </div>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-x-hidden">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-[#344256] bg-[#1B2432] px-4 py-3.5 lg:hidden">
          <div className="flex items-center gap-2">
            {showBack ? (
              <button
                type="button"
                onClick={() => navigate({ to: "/workspace/customer-portal/dashboard" })}
                className="grid size-6 place-items-center"
                aria-label="Back to dashboard"
              >
                <ArrowLeft className="size-6 text-white" strokeWidth={1.75} />
              </button>
            ) : (
              <Link to="/workspace/account-type" className="grid size-6 place-items-center">
                <img src={displayLogo} alt="" className="size-6 object-contain" />
              </Link>
            )}
            <span className="text-[20px] font-semibold tracking-[0.4px] text-white">
              Partner Portal
            </span>
          </div>
          <div className="flex items-center gap-4">
            <NotificationPopover triggerClassName="relative grid size-8 place-items-center rounded-md bg-[#344256] text-white">
              <Bell className="size-4" />
            </NotificationPopover>
            <button
              type="button"
              onClick={() => setShowLogout((v) => !v)}
              className="grid size-8 place-items-center rounded-md bg-[#ED351D] text-[14px] text-white"
            >
              {displayInitials}
            </button>
          </div>
        </header>
        {showLogout && (
          <div className="border-b border-[#E2E5E9] bg-white px-4 py-2 lg:hidden">
            <button
              type="button"
              onClick={handleLogout}
              className="flex h-10 w-full items-center justify-center rounded border border-[#ED351D] text-[14px] font-medium text-[#ED351D]"
            >
              Log Out
            </button>
          </div>
        )}

        <header className="sticky top-0 z-30 hidden w-full flex-col bg-white px-5 pb-2.5 pt-5 shadow-[0px_1px_2px_0px_rgba(0,0,0,0.3),0px_2px_6px_2px_rgba(0,0,0,0.15)] lg:flex">
          <div className="flex w-full items-center justify-between">
            <div>
              <h1 className="text-[24px] font-medium leading-8 text-[#1B2432]">Partner Portal</h1>
              <p className="text-[11.4px] uppercase tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
                MANAGE the lifecycle of every account within the company to maintain data integrity.
              </p>
            </div>
            <NotificationPopover triggerClassName="relative grid size-10 place-items-center rounded-full border border-[#E2E5E9] bg-white text-[#5C6470]">
              <Bell className="size-5" />
            </NotificationPopover>
          </div>
        </header>

        <div className="min-w-0 flex-1 pb-24 lg:pb-0">{children}</div>

        <nav className="fixed inset-x-0 bottom-0 z-40 flex h-[64px] items-stretch border-t border-[#344256] bg-[#1B2432] lg:hidden">
          {yardOnly ? null : (
            <Link
              to="/workspace/customer-portal/dashboard"
              className={cn(
                "relative flex flex-1 flex-col items-center justify-center gap-0.5",
                dashActive ? "text-white" : "text-white/50",
              )}
            >
              <LayoutDashboard className="size-5" strokeWidth={1.5} />
              <span className="text-[10px] font-medium">Dashboard</span>
              {dashActive ? <span className="absolute bottom-1 h-0.5 w-8 rounded bg-white" /> : null}
            </Link>
          )}
          {yardOnly || isLoader ? (
            <Link
              to="/workspace/customer-portal/loading-site"
              className={cn(
                "relative flex flex-1 flex-col items-center justify-center gap-0.5",
                loadingSiteActive ? "text-white" : "text-white/50",
              )}
            >
              <PackageCheck className="size-5" strokeWidth={1.5} />
              <span className="text-[10px] font-medium">Loading Site</span>
              {loadingSiteActive ? <span className="absolute bottom-1 h-0.5 w-8 rounded bg-white" /> : null}
            </Link>
          ) : null}
          {yardOnly ? null : (
            <Link
              to="/workspace/customer-portal/request"
              className={cn(
                "relative flex flex-1 flex-col items-center justify-center gap-0.5",
                requestActive ? "text-white" : "text-white/50",
              )}
            >
              <Truck className="size-5" strokeWidth={1.5} />
              <span className="text-[10px] font-medium">New Request</span>
              {requestActive ? (
                <span className="absolute bottom-1 h-0.5 w-8 rounded bg-white" />
              ) : null}
            </Link>
          )}
          {yardOnly ? null : (
            <Link
              to="/workspace/customer-portal/fuel"
              className={cn(
                "relative flex flex-1 flex-col items-center justify-center gap-0.5",
                fuelActive ? "text-white" : "text-white/50",
              )}
            >
              <Fuel className="size-5" strokeWidth={1.5} />
              <span className="text-[10px] font-medium">Diesel</span>
              {fuelActive ? <span className="absolute bottom-1 h-0.5 w-8 rounded bg-white" /> : null}
            </Link>
          )}
          {yardOnly ? null : (
            <Link
              to="/workspace/customer-portal/store"
              className={cn(
                "relative flex flex-1 flex-col items-center justify-center gap-0.5",
                storeActive ? "text-white" : "text-white/50",
              )}
            >
              <PackageSearch className="size-5" strokeWidth={1.5} />
              <span className="text-[10px] font-medium">Store</span>
              {storeActive ? (
                <span className="absolute bottom-1 h-0.5 w-8 rounded bg-white" />
              ) : null}
            </Link>
          )}
        </nav>
      </div>
    </div>
  );
}
