import { REQUEST_AUTHORIZE_ROLES } from "@/lib/fleetopsx/engineering-helpers";
import { createFileRoute, redirect, useNavigate, Link } from "@tanstack/react-router";
import { PAGE_SIZE } from "@/lib/fleetopsx/pagination";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ListFilter,
  MoreVertical,
  Search,
  X,
} from "lucide-react";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { RowActionMenu } from "@/components/fleetopsx/row-action-menu";
import { ADMIN_DEPARTMENTS } from "@/lib/fleetopsx/admin-departments";
import { humanCode } from "@/lib/fleetopsx/display-ids";
import { adminService, authService, loadingSiteService } from "@/lib/fleetopsx/services";
import { displayStaffDepartment, isManageableStaffUser } from "@/lib/fleetopsx/staff-accounts";
import type { User } from "@/lib/fleetopsx/types";
import { csvRow } from "@/lib/fleetopsx/csv";
import { PortalOverlay, WhatsAppIcon } from "@/components/fleetopsx/portal-overlay";

export const Route = createFileRoute("/workspace/app/manage-account")({
  // Admin track only (matches the in-page check and the API's /users roles) —
  // another department deep-linking here used to render the table and then 403
  // on every row action.
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = REQUEST_AUTHORIZE_ROLES;
    if (!authService.getRoles().some((r: any) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: AdminManageAccount,
});

// Rows per page — the shared portal setting (lib/fleetopsx/pagination).

type ConfirmKind = "password" | "suspend" | "activate" | "delete";

/** Spec: "Report tells you when a user logged in" — readable last-login label. */
function formatLastLogin(value?: string | null): string {
  if (!value || value === "Never" || value === "Just now")
    return value === "Just now" ? "Just now" : "Never";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A Loading officer loads at a yard — that yard is a setting on the account. */
function holdsLoading(user: User) {
  const roles = user.roles?.length ? user.roles : [user.department];
  return roles.some((r) => /loading/i.test(String(r)));
}

function staffIdLabel(user: User) {
  const code = humanCode(user.id, user.username);
  return code ? `ID:${code}` : "ID:—";
}

function displayUsername(user: User) {
  const raw = (user.username || "").trim();
  if (!raw) return "—";
  if (raw.includes("@")) return raw.split("@")[0] || raw;
  return raw;
}

function AdminManageAccount() {
  const navigate = useNavigate();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  const [deptFilter, setDeptFilter] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [detailUser, setDetailUser] = useState<User | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ type: ConfirmKind; userId: string } | null>(
    null,
  );
  const [showShareModal, setShowShareModal] = useState(false);
  // Binding a Loading account to the yard it runs — the list the loading board
  // (and the phone) reads before it offers a "Mark as Loaded" button.
  const [siteUser, setSiteUser] = useState<User | null>(null);
  const [siteOptions, setSiteOptions] = useState<string[]>([]);
  const [sitePicked, setSitePicked] = useState("");
  const [siteBusy, setSiteBusy] = useState(false);
  const [sharedCredentials, setSharedCredentials] = useState({ username: "", password: "" });
  const filterRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Transport Manager is the highest admin role — always allowed on the admin track
    const roles = authService.getRoles();
    if (!(roles.includes("Platform Admin") || roles.includes("Transport Manager"))) {
      navigate({ to: "/workspace/app/unauthorized", replace: true });
      return;
    }
    void adminService
      .users()
      .then(setUsers)
      .catch((err) => toast.error(err instanceof Error ? err.message : "Failed to load staff"))
      .finally(() => setLoading(false));
  }, [navigate]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (filterRef.current && !filterRef.current.contains(t)) setFilterOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const openSiteDialog = async (user: User) => {
    setMenuFor(null);
    setSiteUser(user);
    setSitePicked(user.loadingSites?.[0] ?? "");
    try {
      setSiteOptions(await loadingSiteService.allSites());
    } catch (err) {
      setSiteOptions([]);
      toast.error(err instanceof Error ? err.message : "Could not read the loading sites");
    }
  };

  const saveLoadingSite = async () => {
    if (!siteUser) return;
    setSiteBusy(true);
    try {
      const next = sitePicked ? [sitePicked] : [];
      await adminService.editUser(siteUser.id, { loadingSites: next });
      setUsers((prev) => prev.map((u) => (u.id === siteUser.id ? { ...u, loadingSites: next } : u)));
      toast.success(
        sitePicked
          ? `${siteUser.name} now loads at ${sitePicked}.`
          : `${siteUser.name} is no longer bound to a loading site.`,
      );
      setSiteUser(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the loading site");
    } finally {
      setSiteBusy(false);
    }
  };

  const listing = users.filter(isManageableStaffUser);
  const filtered = listing.filter((u) => {
    // Multi-role: show every department the person holds, e.g. "Fleet Operation, HR & Personnel".
    const depts = Array.from(
      new Set((u.roles?.length ? u.roles : [u.department]).map((r) => displayStaffDepartment(r))),
    );
    const dept = depts[0] ?? "";
    const deptLabel = depts.join(", ");
    const hay =
      `${u.name} ${u.username ?? ""} ${u.id} ${deptLabel} ${staffIdLabel(u)}`.toLowerCase();
    const matchesQuery = !query || hay.includes(query.toLowerCase());
    const matchesDept =
      !deptFilter ||
      u.department === deptFilter ||
      displayStaffDepartment(u.department) === deptFilter ||
      depts.includes(deptFilter) ||
      displayStaffDepartment(deptFilter) === dept;
    return matchesQuery && matchesDept;
  });

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const slice = filtered.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE);
  const from = filtered.length === 0 ? 0 : currentPage * PAGE_SIZE + 1;
  const to = Math.min(filtered.length, currentPage * PAGE_SIZE + slice.length);

  const exportCSV = () => {
    // Same order as the table — the Staff ID closes the data columns.
    const header = "S/N,Name,Department,Username,Staff ID,Status,Last Login";
    const csv = filtered
      .map((u, i) =>
        csvRow([
          i + 1,
          u.name,
          Array.from(
            new Set(
              (u.roles?.length ? u.roles : [u.department]).map((r) => displayStaffDepartment(r)),
            ),
          ).join(" "),
          displayUsername(u),
          staffIdLabel(u),
          u.status,
          formatLastLogin(u.lastActive),
        ]),
      )
      .join("\n");
    return header + "\n" + csv;
  };

  const handleConfirmAction = async () => {
    if (!confirmAction) return;
    switch (confirmAction.type) {
      case "password": {
        const res: any = await adminService.resetPassword(confirmAction.userId);
        const pwd = typeof res?.tempPassword === "string" ? res.tempPassword : "";
        const user = users.find((u) => u.id === confirmAction.userId);
        setSharedCredentials({ username: user?.username || user?.email || "", password: pwd });
        toast.success(pwd ? `Temporary password: ${pwd}` : "Password reset initiated.", {
          duration: 12_000,
        });
        setConfirmAction(null);
        setShowShareModal(true);
        break;
      }
      case "suspend":
        await adminService.suspendUser(confirmAction.userId);
        toast.warning("Account suspended.");
        setConfirmAction(null);
        void adminService.users().then(setUsers);
        break;
      case "activate":
        await adminService.activateUser(confirmAction.userId);
        toast.success("Account activated.");
        setConfirmAction(null);
        void adminService.users().then(setUsers);
        break;
      case "delete":
        await adminService.deleteUser(confirmAction.userId);
        toast.error("Account deleted — the email is free to use again.");
        setConfirmAction(null);
        void adminService.users().then(setUsers);
        break;
      default: {
        const _exhaustive: never = confirmAction.type;
        return _exhaustive;
      }
    }
  };

  const shareText = `Hello,\n\nYour Transport Manager Portal account is ready.\nUsername: ${sharedCredentials.username || "(see your administrator)"}\nTemporary password: ${sharedCredentials.password || "(see your administrator)"}\nLogin at: ${window.location.origin}`;

  return (
    <>
      {/* Figma 93:1637 */}
      <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-[30px] max-md:px-4 max-md:py-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-[5px]">
            <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">
              Manage Staff Account
            </h2>
            <p className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
              manage listing of internal staff
            </p>
          </div>
          <div className="flex w-full flex-col items-stretch gap-2.5 sm:w-[235px] sm:shrink-0 sm:items-end">
            <Link
              to="/workspace/app/add-account"
              className="flex h-10 w-full items-center justify-center rounded bg-[#ED351D] px-3 text-[14px] font-medium leading-5 tracking-[0.4px] whitespace-nowrap text-white hover:bg-[#d62e19] sm:w-[235px]"
            >
              + Add New Staff Account
            </Link>
            <ExportMenu
              csv={exportCSV}
              rows={filtered.length}
              title="Staff Accounts"
              fileNameBase="staff_accounts"
            />
          </div>
        </div>

        <div className="flex w-full flex-col items-start gap-2.5">
          <div className="flex w-full items-center justify-start gap-3 sm:gap-5">
            <div className="flex h-10 w-full max-w-[540px] items-center gap-2.5 rounded border border-[rgba(92,100,112,0.6)] px-3 shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
              <Search className="size-5 shrink-0 text-[#5C6470]" strokeWidth={1.5} />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(0);
                }}
                placeholder="Search"
                className="w-full min-w-0 bg-transparent text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#5C6470]"
              />
            </div>
            <div ref={filterRef} className="relative">
              <button
                type="button"
                onClick={() => setFilterOpen((v) => !v)}
                className="grid size-10 shrink-0 place-items-center rounded bg-[#ED351D]"
                aria-label="Filter staff"
              >
                <ListFilter className="size-5 text-white" />
              </button>
              {filterOpen && (
                <div className="absolute top-12 right-0 z-40 w-64 rounded border border-[#E2E5E9] bg-white py-2 shadow-[0px_4px_16px_rgba(0,0,0,0.1)]">
                  <button
                    type="button"
                    onClick={() => {
                      setDeptFilter(null);
                      setPage(0);
                      setFilterOpen(false);
                    }}
                    className="flex w-full px-4 py-2 text-left text-[14px] text-[#5C6470] hover:bg-[#F1F2F4]"
                  >
                    All departments
                  </button>
                  {ADMIN_DEPARTMENTS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => {
                        setDeptFilter(d);
                        setPage(0);
                        setFilterOpen(false);
                      }}
                      className={`flex w-full px-4 py-2 text-left text-[14px] hover:bg-[#F1F2F4] ${
                        deptFilter === d ? "font-medium text-[#ED351D]" : "text-[#5C6470]"
                      }`}
                    >
                      {d}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {deptFilter ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-8 items-center gap-3.5 rounded bg-[#ED351D] hover:bg-[#d62e19] px-[7px] py-[5px]">
                <span className="text-[12px] font-normal tracking-[0.4px] text-white">
                  {deptFilter}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setDeptFilter(null);
                    setPage(0);
                  }}
                  className="grid size-3 place-items-center text-white/90 hover:text-white"
                  aria-label={`Remove ${deptFilter}`}
                >
                  <X className="size-3" strokeWidth={2.5} />
                </button>
              </span>
              <button
                type="button"
                onClick={() => {
                  setDeptFilter(null);
                  setPage(0);
                }}
                className="text-[12px] font-medium tracking-[0.4px] text-[#ED351D] hover:underline"
              >
                Clear all
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex w-full flex-col gap-2.5">
          {loading && <FigmaLoadingState label="Loading staff accounts…" />}
          {!loading && filtered.length === 0 && (
            <FigmaEmptyState
              title={query || deptFilter ? "No matching staff accounts" : "No staff accounts yet"}
              body={
                query || deptFilter
                  ? "Try a different name, department, or staff ID."
                  : "Create internal staff from New Account — portal login accounts (gate, fleet, manager…) stay off this list."
              }
              action={
                !query && !deptFilter ? (
                  <Link
                    to="/workspace/app/add-account"
                    className="flex h-10 items-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-4 text-[14px] font-medium text-white"
                  >
                    + Add New Staff Account
                  </Link>
                ) : undefined
              }
            />
          )}

          {!loading && filtered.length > 0 && (
            <>
              {/* Mobile cards — Figma Staff-Card-1 `134:3253` */}
              <div className="flex flex-col gap-2.5 md:hidden">
                {slice.map((u, i) => (
                  <div
                    key={u.id}
                    className="relative flex flex-col gap-2 rounded-md border border-[#E2E5E9] bg-white px-3.5 py-2.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="rounded bg-[#F1F2F4] px-2 py-0.5 text-[11px] font-semibold text-[#5C6470]">
                        #{currentPage * PAGE_SIZE + i + 1}
                      </span>
                      <RowActionMenu
                        open={menuFor === u.id}
                        onOpenChange={(o) => setMenuFor(o ? u.id : null)}
                        label="Account options"
                        width={176}
                        items={[
                          { label: "View details", onSelect: () => setDetailUser(u) },
                          // Departments are editable after creation — one person can hold
                          // two, and adding a second must not need a brand-new account.
                          {
                            label: "Edit departments",
                            onSelect: () =>
                              navigate({
                                to: "/workspace/app/add-account",
                                search: { userId: u.id },
                              }),
                          },
                          ...(holdsLoading(u)
                            ? [
                                {
                                  label: "Set loading site",
                                  onSelect: () => void openSiteDialog(u),
                                },
                              ]
                            : []),
                          {
                            label: "Reset password",
                            onSelect: () => setConfirmAction({ type: "password", userId: u.id }),
                          },
                          u.status === "Suspended"
                            ? {
                                label: "Activate",
                                onSelect: () =>
                                  setConfirmAction({ type: "activate", userId: u.id }),
                              }
                            : {
                                label: "Suspend",
                                onSelect: () => setConfirmAction({ type: "suspend", userId: u.id }),
                              },
                          {
                            label: "Delete",
                            onSelect: () => setConfirmAction({ type: "delete", userId: u.id }),
                            danger: true,
                          },
                        ]}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[16px] font-semibold tracking-[0.4px] text-[#344256]">
                        {u.name}
                      </p>
                      {u.status === "Suspended" ? (
                        <span className="inline-flex h-[18px] items-center rounded bg-[#ED351D] hover:bg-[#d62e19] px-2.5 text-[10px] font-medium text-white">
                          Suspended
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-col gap-[5px] text-[12px]">
                      <div className="flex gap-2">
                        <span className="w-20 shrink-0 font-medium text-[#5C6470]">
                          Departments:
                        </span>
                        <span className="min-w-0 flex-1 text-[#344256]">
                          {Array.from(
                            new Set(
                              (u.roles?.length ? u.roles : [u.department]).map((r) =>
                                displayStaffDepartment(r),
                              ),
                            ),
                          ).join(", ")}
                        </span>
                      </div>
                      <div className="flex gap-2">
                        <span className="w-20 shrink-0 font-medium text-[#5C6470]">Username:</span>
                        <span className="min-w-0 flex-1 text-[#344256]">{displayUsername(u)}</span>
                      </div>
                      {/* The ID closes the card, exactly like the table's last column. */}
                      <div className="flex gap-2">
                        <span className="w-20 shrink-0 font-medium text-[#5C6470]">Staff ID:</span>
                        <span className="min-w-0 flex-1 font-semibold text-[#ED351D]">
                          {staffIdLabel(u)}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table — Figma Account Listing `124:3133` / Manage Account `93:1637` */}
              <div className="hidden w-full overflow-x-auto rounded-[10px] border border-[#E2E5E9] bg-white md:block">
                <div className="min-w-[640px] w-full">
                  <div className="grid grid-cols-[40px_minmax(0,1.35fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_auto] items-center gap-x-3 border-b border-[#E2E5E9] px-4 py-3 xl:gap-x-4 xl:px-5">
                    <span className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      S/N
                    </span>
                    <span className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      Name
                    </span>
                    <span className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      Department
                    </span>
                    <span className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      Username
                    </span>
                    {/* The ID closes the row — the reference you quote once the person
                    you were looking for is found. */}
                    <span className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      Staff ID
                    </span>
                    <span className="w-5" />
                  </div>
                  {slice.map((u, i) => (
                    <div
                      key={u.id}
                      className="relative z-0 grid grid-cols-[40px_minmax(0,1.35fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_auto] items-center gap-x-3 border-b border-[#E2E5E9] px-4 py-3 last:border-b-0 data-[open=true]:z-20 xl:gap-x-4 xl:px-5"
                      data-open={menuFor === u.id ? "true" : "false"}
                    >
                      <span className="text-[14px] text-[#5C6470]">
                        {currentPage * PAGE_SIZE + i + 1}
                      </span>
                      <span className="truncate text-[14px] tracking-[0.4px] text-[#1B2432]">
                        {u.name}
                      </span>
                      <span
                        className="truncate text-[14px] tracking-[0.4px] text-[#5C6470]"
                        title={Array.from(
                          new Set(
                            (u.roles?.length ? u.roles : [u.department]).map((r) =>
                              displayStaffDepartment(r),
                            ),
                          ),
                        ).join(", ")}
                      >
                        {Array.from(
                          new Set(
                            (u.roles?.length ? u.roles : [u.department]).map((r) =>
                              displayStaffDepartment(r),
                            ),
                          ),
                        ).join(", ")}
                      </span>
                      <span className="truncate text-[14px] tracking-[0.4px] text-[#5C6470]">
                        {displayUsername(u)}
                      </span>
                      <span className="truncate text-[14px] font-semibold tracking-[0.4px] text-[#5C6470]">
                        {staffIdLabel(u)}
                      </span>
                      <div className="flex w-[92px] shrink-0 items-center justify-end gap-2">
                        {/* Fixed-width status slot: a Suspended badge can't shift the columns. */}
                        <span className="inline-flex h-[22px] min-w-[64px] shrink-0 items-center justify-center rounded px-2 text-[10px] font-medium text-white">
                          {u.status === "Suspended" ? (
                            <span className="bg-[#ED351D] px-2.5 py-0.5 rounded">Suspended</span>
                          ) : null}
                        </span>
                        <RowActionMenu
                          open={menuFor === u.id}
                          onOpenChange={(o) => setMenuFor(o ? u.id : null)}
                          label="Staff options"
                          width={176}
                          items={[
                            { label: "View details", onSelect: () => setDetailUser(u) },
                            {
                              label: "Edit departments",
                              onSelect: () =>
                                navigate({
                                  to: "/workspace/app/add-account",
                                  search: { userId: u.id },
                                }),
                            },
                            {
                              label: "Reset password",
                              onSelect: () => setConfirmAction({ type: "password", userId: u.id }),
                            },
                            ...(holdsLoading(u)
                              ? [
                                  {
                                    label: "Set loading site",
                                    onSelect: () => void openSiteDialog(u),
                                  },
                                ]
                              : []),
                            u.status === "Suspended"
                              ? {
                                  label: "Activate",
                                  onSelect: () =>
                                    setConfirmAction({ type: "activate", userId: u.id }),
                                }
                              : {
                                  label: "Suspend",
                                  onSelect: () =>
                                    setConfirmAction({ type: "suspend", userId: u.id }),
                                },
                            {
                              label: "Delete",
                              onSelect: () => setConfirmAction({ type: "delete", userId: u.id }),
                              danger: true,
                            },
                          ]}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-2.5 pt-2">
                <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  {from} - {to}
                </span>
                <span className="text-[16px] font-semibold tracking-[0.4px] text-[#1B2432]">
                  of {filtered.length}
                </span>
                <div className="ml-2 flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={currentPage === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
                    aria-label="Previous page"
                  >
                    <ChevronLeft className="size-[18px] text-[#627084]" />
                  </button>
                  <button
                    type="button"
                    disabled={currentPage >= pageCount - 1}
                    onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                    className="grid size-8 place-items-center rounded-[2px] border border-[#627084] disabled:opacity-40"
                    aria-label="Next page"
                  >
                    <ChevronRight className="size-[18px] text-[#627084]" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {detailUser && (
        <PortalOverlay onBackdropClick={() => setDetailUser(null)}>
          <div
            className="relative w-full max-w-[440px] rounded-[10px] bg-white p-6 shadow-[0px_10px_40px_rgba(0,0,0,0.08)]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setDetailUser(null)}
              className="absolute top-5 right-5 text-[#8E95A1]"
            >
              <X className="size-4" />
            </button>
            <h3 className="mb-1 text-[18px] font-semibold tracking-[0.4px] text-[#ED351D]">
              Staff Account
            </h3>
            <p className="mb-5 text-[12px] tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
              Read-only account details
            </p>
            <div className="flex flex-col gap-3">
              {(
                [
                  ["Name", detailUser.name],
                  [
                    "Departments",
                    Array.from(
                      new Set(
                        (detailUser.roles?.length ? detailUser.roles : [detailUser.department]).map(
                          (r) => displayStaffDepartment(r),
                        ),
                      ),
                    ).join(", "),
                  ],
                  ["Staff ID", staffIdLabel(detailUser)],
                  ["Username", displayUsername(detailUser)],
                  ["Email", detailUser.email],
                  ["Status", detailUser.status],
                  ["Last Login", formatLastLogin(detailUser.lastActive)],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="flex flex-col gap-1">
                  <span className="text-[12px] font-medium tracking-[0.4px] text-[#5C6470]">
                    {label}
                  </span>
                  <div className="rounded border border-[#E2E5E9] bg-[rgba(226,229,233,0.5)] px-3 py-2.5 text-[14px] text-[#1B2432]">
                    {value}
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setDetailUser(null)}
              className="mt-6 flex h-10 w-full items-center justify-center rounded bg-[#ED351D] hover:bg-[#d62e19] text-[14px] font-medium text-white"
            >
              Close
            </button>
          </div>
        </PortalOverlay>
      )}

      {confirmAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141A1F]/75 p-4">
          <div className="flex w-full max-w-[440px] flex-col items-center rounded-[10px] bg-white p-8 shadow-[0px_10px_40px_rgba(0,0,0,0.08)]">
            <div className="mb-5 flex size-14 items-center justify-center rounded-full border-[3px] border-[#ED351D]">
              <AlertCircle className="size-7 text-[#ED351D]" />
            </div>
            <p className="mb-8 whitespace-pre-line text-center text-[16px] text-[#5C6470]">
              {confirmAction.type === "password" &&
                "Are you sure you want to\nsend a new password?"}
              {confirmAction.type === "suspend" &&
                "Are you sure you want to\nsuspend this account?"}
              {confirmAction.type === "activate" &&
                "Are you sure you want to\nactivate this account?"}
              {confirmAction.type === "delete" &&
                "Permanently remove this account?\nThe person is gone and their email can be used again."}
            </p>
            <div className="flex w-full items-center justify-between gap-6">
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                className="text-[14px] font-medium text-[#ED351D]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmAction}
                className="flex-1 rounded bg-[#ED351D] py-2.5 text-[14px] font-medium text-white hover:bg-[#d62e19]"
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {siteUser && (
        <PortalOverlay onBackdropClick={() => (siteBusy ? null : setSiteUser(null))}>
          <div
            className="relative w-full max-w-[420px] rounded-[10px] bg-white p-6 shadow-[0px_10px_40px_rgba(0,0,0,0.08)]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setSiteUser(null)}
              className="absolute top-5 right-5 text-[#8E95A1]"
              aria-label="Close"
            >
              <X className="size-4" />
            </button>
            <h3 className="mb-1 text-[18px] font-semibold tracking-[0.4px] text-[#ED351D]">
              Loading site
            </h3>
            <p className="mb-5 text-[12px] tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
              {siteUser.name} can only mark a load at this yard.
            </p>
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium tracking-[0.4px] text-[#5C6470]">
                Yard
              </span>
              <select
                value={sitePicked}
                onChange={(e) => setSitePicked(e.target.value)}
                className="h-10 rounded border border-[#E2E5E9] bg-white px-3 text-[14px] text-[#1B2432] outline-none"
              >
                <option value="">No loading site</option>
                {siteOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <div className="mt-6 flex items-center justify-between gap-6">
              <button
                type="button"
                onClick={() => setSiteUser(null)}
                className="text-[14px] font-medium text-[#ED351D]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={siteBusy}
                onClick={() => void saveLoadingSite()}
                className="flex-1 rounded bg-[#ED351D] py-2.5 text-[14px] font-medium text-white hover:bg-[#d62e19] disabled:opacity-60"
              >
                {siteBusy ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </PortalOverlay>
      )}

      {showShareModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141A1F]/75 p-4">
          <div className="relative w-[360px] rounded-[10px] bg-white shadow-[0px_10px_40px_rgba(0,0,0,0.08)]">
            <button
              type="button"
              onClick={() => setShowShareModal(false)}
              className="absolute top-5 right-5 text-[#8E95A1]"
            >
              <X className="size-4" />
            </button>
            <div className="px-6 pt-6 pb-4">
              <h3 className="text-[16px] font-semibold text-[#ED351D]">Share Password</h3>
            </div>
            <div className="h-px bg-[#E2E5E9]" />
            <div className="flex justify-between px-10 py-8">
              <button
                type="button"
                className="flex flex-col items-center gap-2"
                onClick={() => {
                  window.open(`https://wa.me/?text=${encodeURIComponent(shareText)}`, "_blank");
                  setShowShareModal(false);
                }}
              >
                <WhatsAppIcon className="size-6" />
                <span className="text-[12px] font-medium text-[#5C6470]">WhatsApp</span>
              </button>
              <button
                type="button"
                className="flex flex-col items-center gap-2"
                onClick={() => {
                  window.open(
                    `mailto:?subject=Password Reset&body=${encodeURIComponent(shareText)}`,
                    "_blank",
                  );
                  setShowShareModal(false);
                }}
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path
                    d="M2 5V19H22V5H2ZM20 7V7.12L12 11.95L4 7.12V7H20ZM4 17V9.45L11.48 13.97C11.64 14.07 11.82 14.12 12 14.12C12.18 14.12 12.36 14.07 12.52 13.97L20 9.45V17H4Z"
                    fill="#141A1F"
                  />
                </svg>
                <span className="text-[12px] font-medium text-[#5C6470]">Gmail</span>
              </button>
              <button
                type="button"
                className="flex flex-col items-center gap-2"
                onClick={() => {
                  void navigator.clipboard.writeText(shareText);
                  toast.success("Details copied to clipboard");
                  setShowShareModal(false);
                }}
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path
                    d="M19 21H8V7H19M19 5H8C6.9 5 6 5.9 6 7V21C6 22.1 6.9 23 8 23H19C20.1 23 21 22.1 21 21V7C21 5.9 20.1 5 19 5ZM16 1H4C2.9 1 2 1.9 2 3V17H4V3H16V1Z"
                    fill="#141A1F"
                  />
                </svg>
                <span className="text-[12px] font-medium text-[#5C6470]">Copy</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
