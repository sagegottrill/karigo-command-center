import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Check, ChevronDown, Eye, EyeOff, KeyRound, UserRound } from "lucide-react";
import { authService } from "@/lib/fleetopsx/services";
import { setActiveRole } from "@/lib/fleetopsx/active-role";
import { ADMIN_DEPARTMENTS, roleForDepartment } from "@/lib/fleetopsx/admin-departments";
import { getRoleHome } from "@/lib/fleetopsx/role-home";
import { stashPendingLoginPassword } from "@/lib/fleetopsx/password-policy";
import {
  clearPortalSession,
  enterAuthenticatedApp,
  hasLiveSession,
  installSessionGuards,
  isPartnerSession,
} from "@/lib/fleetopsx/session";
import { Route as RootRoute } from "./__root";

export const Route = createFileRoute("/workspace/login")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    if (!hasLiveSession()) return;
    // Partner JWT must not skip Internal Sign In — drop it and show the form.
    if (isPartnerSession()) {
      clearPortalSession();
      return;
    }
    throw redirect({ to: "/workspace/app" });
  },
  head: (args: any) => {
    const ctx = args.routeContext || args.context;
    const tenantName = ctx?.tenantName || "Workspace";

    return {
      meta: [
        { title: `Sign in | ${tenantName}` },
        { name: "description", content: `Sign in to your ${tenantName} workspace.` },
      ],
    };
  },
  component: LoginPage,
});

function LoginPage() {
  const { tenantName, tenantLogo } = RootRoute.useRouteContext();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [keepSignedIn, setKeepSignedIn] = useState(true);
  const [loginError, setLoginError] = useState(false);
  const [pendingRoles, setPendingRoles] = useState<string[] | null>(null);
  const [selectedRole, setSelectedRole] = useState("");
  const [department, setDepartment] = useState("");
  const [deptOpen, setDeptOpen] = useState(false);
  const [deptError, setDeptError] = useState("");
  const deptRef = useRef<HTMLDivElement>(null);
  const logoSrc = tenantLogo || "/figma/petroline-logo.png";

  useEffect(() => installSessionGuards(), []);

  // Close the department menu on outside click / Escape.
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!deptRef.current?.contains(e.target as Node)) setDeptOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDeptOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const canSubmit = Boolean(username && password);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(false);
    setDeptError("");
    try {
      const user = await authService.login(username, password, department || undefined);
      if (!user) {
        setLoginError(true);
        toast.error("Invalid credentials or suspended account.");
        return;
      }
      authService.setRoles(user.roles ?? []);
      // The department picked on the form must be one this account actually holds.
      // Resolve it to a REAL assigned role — never activate a label the user lacks.
      const assignedRoles = (user.roles ?? []).filter(Boolean);
      const chosenRole = department ? roleForDepartment(department, assignedRoles) : null;
      if (department && !chosenRole) {
        authService.logout();
        setDeptError(
          `This account is not assigned to ${department}. Pick the department on your credentials, or leave it blank and we will detect it.`,
        );
        toast.error(`Not assigned to ${department}.`);
        return;
      }
      toast.success(`Welcome back, ${user?.name}`);
      if (user.passwordResetRequired) {
        stashPendingLoginPassword(password);
        window.location.replace("/workspace/forgot-password");
        return;
      }
      void keepSignedIn;
      // Department chosen → open that portal straight away, no second picker.
      if (chosenRole) {
        setActiveRole(chosenRole);
        enterAuthenticatedApp(getRoleHome(chosenRole));
        return;
      }
      // Partner accounts never pick a department: their portal is decided by the
      // tags on the account (a Loader opens its yard, a Requester its dashboard).
      // Being shown "Partner / Partner Loader" was the wrong-flow complaint.
      const roles = (user.roles ?? []).filter(Boolean);
      if (roles.includes("Customer Portals (External)")) {
        const yardOnly = roles.includes("Partner Loader") && !roles.includes("Partner Requester");
        setActiveRole(yardOnly ? "Partner Loader" : "Customer Portals (External)");
        enterAuthenticatedApp(
          yardOnly ? "/workspace/customer-portal/loading-site" : "/workspace/customer-portal/dashboard",
        );
        return;
      }
      // Multi-role users pick the department to open first (switchable later in the header)
      if (roles.length > 1) {
        setPendingRoles(roles);
        setSelectedRole(roles[0]);
        return;
      }
      // Single-role users land directly on their department's portal home.
      const only = roles[0] ?? "";
      if (only) setActiveRole(only);
      enterAuthenticatedApp(getRoleHome(only));
    } catch (err) {
      setLoginError(true);
      toast.error(err instanceof Error ? err.message : "Sign-in failed. Check API connectivity.");
    }
  };

  const handleRoleContinue = () => {
    if (!selectedRole) return;
    setActiveRole(selectedRole);
    // Enter on the chosen department's own portal home (top of its sidebar).
    enterAuthenticatedApp(getRoleHome(selectedRole));
  };

  if (pendingRoles) {
    return (
      <div className="flex min-h-screen bg-[#1B2432] lg:bg-[#ffffff] w-full font-['Inter',sans-serif]">
        <div className="flex flex-col justify-center items-center bg-[#1B2432] lg:bg-[#ffffff] w-full h-screen px-[24px] lg:px-0">
          <div
            className="w-full max-w-[500px] border border-[#e2e5e9] rounded-[10px] bg-[#ffffff] flex flex-col pt-[24px] pb-[24px] gap-[24px]"
            style={{ boxShadow: "0px 4px 16px rgba(12,12,13,0.1), 0px 4px 4px rgba(12,12,13,0.05)" }}
          >
            <div className="flex flex-col gap-[14px] w-full px-[24px]">
              <h1 className="text-[24px] font-[600] leading-[32px] text-[#141a1f] tracking-[0.4px]">Select Role</h1>
              <p className="text-[14px] font-[400] leading-[20px] text-[#5c6470] tracking-[0.4px]">
                You are assigned multiple departments. Choose which one to open — you can switch anytime from the header.
              </p>
            </div>
            <div className="flex flex-col gap-[12px] px-[24px]">
              {pendingRoles.map((role) => {
                const active = role === selectedRole;
                return (
                  <button
                    key={role}
                    type="button"
                    onClick={() => setSelectedRole(role)}
                    className={`flex h-[44px] w-full items-center gap-[10px] rounded-[4px] border px-[12px] text-left text-[14px] font-[500] tracking-[0.4px] transition-colors ${
                      active
                        ? "border-[#ed351d] bg-[#fdf2f1] text-[#141a1f]"
                        : "border-[#e2e5e9] bg-white text-[#1b2432] hover:border-[#5c6470]"
                    }`}
                  >
                    <span
                      className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
                        active ? "border-[#ed351d]" : "border-[#e2e5e9]"
                      }`}
                    >
                      {active ? <span className="h-2 w-2 rounded-full bg-[#ed351d]" /> : null}
                    </span>
                    {role}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-col gap-[16px] px-[24px]">
              <button
                type="button"
                disabled={!selectedRole}
                onClick={handleRoleContinue}
                className={`flex h-[36px] w-full items-center justify-center rounded-[4px] text-[14px] font-[500] leading-[20px] text-white tracking-[0.4px] transition-colors ${
                  selectedRole ? "bg-[#ed351d] hover:bg-[#d62e19]" : "bg-[rgba(237,53,29,0.4)] cursor-not-allowed"
                }`}
              >
                Continue
              </button>
              <button
                type="button"
                onClick={() => {
                  authService.logout();
                  setPendingRoles(null);
                  setUsername("");
                  setPassword("");
                }}
                className="text-center text-[14px] font-[400] text-[#5c6470] hover:underline"
              >
                Sign in as a different user
              </button>
            </div>
            <div className="mx-[24px] h-px bg-[#e2e5e9]" />
            <p className="px-[24px] text-center text-[11.41px] font-[400] uppercase tracking-[0.4px] text-[#5c6470]">
              POWERED BY FORAH TECHNOLOGY
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[#1B2432] lg:bg-[#ffffff] w-full font-['Inter',sans-serif]">
      <div className="relative hidden lg:flex flex-col bg-[#1B2432] w-[720px] pt-[68px] pb-[68px] px-[67px] text-[#ffffff] h-screen justify-between shrink-0">
        <div className="flex flex-col w-full gap-[85px]">
          <img src={logoSrc} alt={tenantName || "Petroline Transport Ltd"} className="w-[178px] h-[100px] object-contain object-left" />
          <div className="flex flex-col gap-[18px]">
            <h2 className="text-[24px] font-[500] leading-[32px] text-[#ffffff]">
              Welcome to {tenantName || "Petroline"} Portal
            </h2>
            <h1 className="text-[50px] font-[700] leading-[58px] text-[#ffffff] max-w-[359px] font-['Space_Grotesk',sans-serif] tracking-[-0.9px]">
              Enterprise Fleet Operation Portal
            </h1>
            <p className="text-[20px] font-[400] leading-[28px] text-[#fafafa] max-w-[586px]">
              Centralized portal for {tenantName || "Petroline"} Personnel and Authorized Partners. Access is restricted to registered users.
            </p>
          </div>
        </div>
        <p className="text-[11.41px] font-[400] leading-normal text-white/70 uppercase tracking-[0.4px]">
          {(tenantName || "PETROLINE").toUpperCase()} FLEET OPERATION PORTAL | POWERED BY FORAH TECHNOLOGY
        </p>
      </div>

      <div className="flex flex-col justify-center items-center bg-[#1B2432] lg:bg-[#ffffff] w-full h-screen px-[24px] lg:px-0">
        <div className="lg:hidden flex justify-center mb-[40px]">
          <img src={logoSrc} alt={tenantName || "Petroline"} className="w-[178px] h-[60px] object-contain" />
        </div>

        <div
          className="w-full max-w-[500px] border border-[#e2e5e9] rounded-[10px] bg-[#ffffff] flex flex-col pt-[24px] pb-[24px] gap-[24px]"
          style={{ boxShadow: "0px 4px 16px rgba(12,12,13,0.1), 0px 4px 4px rgba(12,12,13,0.05)" }}
        >
          <div className="flex flex-col gap-[14px] w-full px-[24px]">
            <h1 className="text-[24px] font-[600] leading-[32px] text-[#141a1f] tracking-[0.4px]">Internal Portal Sign In</h1>
            <p className="text-[14px] font-[400] leading-[20px] text-[#5c6470] max-w-[307px] tracking-[0.4px]">
              Enter your provisioned credentials to continue.
            </p>
          </div>

          <form className="flex flex-col gap-[24px] px-[24px]" onSubmit={handleLogin}>
            {/* Department this account signs into — validated against the roles it actually holds. */}
            <div className="relative flex flex-col gap-[12px] w-full" ref={deptRef}>
              <div className="flex items-center justify-between">
                <label className="text-[14px] font-[500] leading-[14px] text-[#141a1f] tracking-[0.4px]">Select Department</label>
                <span className="text-[11.41px] font-[400] uppercase tracking-[0.4px] text-[#5c6470]">Optional</span>
              </div>
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={deptOpen}
                onClick={() => setDeptOpen((o) => !o)}
                className="flex h-[36px] w-full items-center justify-between rounded-[4px] border border-[#e2e5e9] bg-white px-[12px] text-left shadow-[0px_4px_10px_rgba(0,0,0,0.05)]"
              >
                <span className={`text-[14px] font-[400] tracking-[0.4px] ${department ? "text-[#141a1f]" : "text-[#5c6470]"}`}>
                  {department || "Select"}
                </span>
                <ChevronDown className={`h-4 w-4 shrink-0 text-[#5c6470] transition-transform ${deptOpen ? "rotate-180" : ""}`} />
              </button>
              {deptOpen ? (
                <div
                  role="listbox"
                  className="absolute left-0 right-0 top-[68px] z-20 max-h-[260px] overflow-y-auto rounded-[6px] border border-[#e2e5e9] bg-white p-[10px]"
                  style={{ boxShadow: "0px 4px 8px rgba(0,0,0,0.15), 0px 1px 3px rgba(0,0,0,0.3)" }}
                >
                  {ADMIN_DEPARTMENTS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      role="option"
                      aria-selected={department === d}
                      onClick={() => {
                        setDepartment(d);
                        setDeptOpen(false);
                        setDeptError("");
                      }}
                      className={`flex h-[36px] w-full items-center justify-between rounded-[4px] px-[14px] text-left text-[14px] font-[500] leading-[20px] tracking-[0.4px] hover:bg-[#f6f7f9] ${
                        department === d ? "text-[#141a1f]" : "text-[rgba(92,100,112,0.8)]"
                      }`}
                    >
                      {d}
                      {department === d ? <Check className="h-4 w-4 shrink-0 text-[#ed351d]" /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
              {deptError ? (
                <p className="text-[12px] font-[400] leading-[16px] text-[#ed351d]">{deptError}</p>
              ) : (
                <span className="text-[11px] font-[400] leading-[16px] text-[#5c6470]">
                  The department issued with your credentials — it opens that portal directly. Leave blank and we detect it for you.
                </span>
              )}
            </div>


            {loginError && (
              <div className="flex w-full items-center p-[16px] gap-[10px] rounded-[4px] border border-[#ed351d] bg-[#fdf2f1]">
                <p className="text-[14px] font-[400] leading-[20px] text-[#ed351d]">
                  Invalid username or password. Please contact the Transport Manager.
                </p>
              </div>
            )}

            <div className="flex flex-col gap-[12px] w-full">
              <label className="text-[14px] font-[500] leading-[14px] text-[#141a1f] tracking-[0.4px]">Username</label>
              <div className="flex h-[36px] items-center gap-[10px] rounded-[4px] border border-[#e2e5e9] bg-white px-[12px] shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
                <UserRound className="h-4 w-4 shrink-0 text-[#5c6470]" />
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="example: J.Doe"
                  className="w-full bg-transparent border-none outline-none text-[14px] font-[400] text-[#141a1f] placeholder-[#5c6470] tracking-[0.4px]"
                />
              </div>
            </div>

            <div className="flex flex-col gap-[12px] w-full">
              <label className="text-[14px] font-[500] leading-[14px] text-[#141a1f] tracking-[0.4px]">Password</label>
              <div className="flex h-[36px] items-center gap-[10px] rounded-[4px] border border-[#e2e5e9] bg-white px-[12px] shadow-[0px_4px_10px_rgba(0,0,0,0.05)]">
                <KeyRound className="h-4 w-4 shrink-0 text-[#5c6470]" />
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="*********"
                  className="w-full bg-transparent border-none outline-none text-[14px] font-[400] text-[#141a1f] placeholder-[#5c6470] tracking-[0.4px]"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((v) => !v)}
                  className="shrink-0 text-[#5c6470] hover:text-[#141a1f]"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between w-full">
              <button type="button" className="flex items-center gap-[10px]" onClick={() => setKeepSignedIn(!keepSignedIn)}>
                <span
                  className={`grid h-4 w-4 place-items-center rounded-[4px] border ${
                    keepSignedIn ? "border-[#ed351d] bg-[#ed351d]" : "border-[#e2e5e9] bg-white"
                  }`}
                >
                  {keepSignedIn ? (
                    <svg width="10" height="8" viewBox="0 0 10 8" fill="none" aria-hidden>
                      <path d="M1 4L3.5 6.5L9 1" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                </span>
                <span className="text-[14px] font-[400] text-[#1b2432]">Keep me signed in</span>
              </button>
              <Link
                to="/workspace/forgot-password"
                search={{ mode: "request" }}
                className="text-[14px] font-[400] text-[#1b2432] hover:underline"
              >
                Forgot Password?
              </Link>
            </div>

            <button
              type="submit"
              disabled={!canSubmit}
              className={`flex h-[36px] w-full items-center justify-center rounded-[4px] text-[14px] font-[500] leading-[20px] text-white tracking-[0.4px] transition-colors ${
                canSubmit ? "bg-[#ed351d] hover:bg-[#d62e19]" : "bg-[rgba(237,53,29,0.4)] cursor-not-allowed"
              }`}
            >
              Sign In
            </button>
          </form>

          <div className="mx-[24px] h-px bg-[#e2e5e9]" />
          <p className="px-[24px] text-center text-[11.41px] font-[400] uppercase tracking-[0.4px] text-[#5c6470]">
            POWERED BY FORAH TECHNOLOGY
          </p>
        </div>
      </div>
    </div>
  );
}
