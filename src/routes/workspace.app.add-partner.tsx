import { REQUEST_AUTHORIZE_ROLES } from "@/lib/fleetopsx/engineering-helpers";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { ChevronDown, Copy, Download, Mail, MoreVertical, Upload, X } from "lucide-react";
import { useState, useRef, useEffect } from "react";
import { PortalOverlay, WhatsAppIcon } from "@/components/fleetopsx/portal-overlay";
import {
  ADD_LOADING_SITE_LABEL,
  loadingSiteChoiceGroups,
} from "@/lib/fleetopsx/partner-request-options";
import { adminService, authService, partnerSiteService } from "@/lib/fleetopsx/services";
import { liveListPartnerCompanies } from "@/lib/fleetopsx/live-api";
import { toast } from "sonner";
import { ImportCSVUnavailableModal } from "@/components/fleetopsx/import-CSV-unavailable";

export const Route = createFileRoute("/workspace/app/add-partner")({
  // Partner onboarding creates a /users account — keep it to the roles the API
  // accepts, instead of failing at Save with a 403.
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const allowed = REQUEST_AUTHORIZE_ROLES;
    if (!authService.getRoles().some((r: any) => allowed.includes(r))) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  component: AddPartner,
});

function AddPartner() {
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The loading-site select's wrapper — a click outside it closes the list.
  const siteSelectRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Transport Manager is the highest admin role — always allowed on the admin track
    const roles = authService.getRoles();
    if (!(roles.includes("Platform Admin") || roles.includes("Transport Manager"))) {
      navigate({ to: "/workspace/app/unauthorized", replace: true });
    }
  }, [navigate]);

  const [companyName, setCompanyName] = useState("");
  // Every partner company already on file. A NEW partner typed under an
  // existing company's name joins that company's dashboard — sharing its
  // loading sites and its notification tag. That is right for a second login
  // of the same company, and a trap for a different one, so it is said out loud
  // while the name is still being typed.
  const [knownPartnerCompanies, setKnownPartnerCompanies] = useState<
    { company: string; accounts: number }[]
  >([]);
  const [firstName, setFirstName] = useState("");
  const [surname, setSurname] = useState("");
  const [logo, setLogo] = useState<string | null>(null);
  // What the partner DOES on the platform: raises requests (Requester) or runs
  // a loading site (Loader). Persisted as an extra role on the account, so the
  // Partner-loading-site module can gate on it without a schema change.
  const [partnerType, setPartnerType] = useState<"Requester" | "Loader">("Requester");
  // A Loader's job IS its yard: the site names typed here become the company's
  // loading-site list (the same rows every board matches), so the yard board
  // opens on a real site the day the account starts, not on a seeded guess.
  const [loaderSites, setLoaderSites] = useState<string[]>([]);
  const [loaderSiteDraft, setLoaderSiteDraft] = useState("");
  // QA brief: an account is created COMPANY FIRST, then the loading site it
  // belongs to. As the company name is typed, that company's SAVED yards are
  // fetched, so an existing company's sites (Saba Steel → Babaginda 1) are
  // picked from the live list — a yard not saved yet is added to the same
  // list at save. One account belongs to one site.
  const [savedPartnerSites, setSavedPartnerSites] = useState<string[]>([]);
  const [accountSite, setAccountSite] = useState<string | null>(null);
  // The dropdown itself is the normal picker — list open, pick, close. The
  // typed box only exists when the user chooses "Add a different site".
  const [siteDropdownOpen, setSiteDropdownOpen] = useState(false);
  const [typingNewSite, setTypingNewSite] = useState(false);

  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [createdUsername, setCreatedUsername] = useState("");
  // The loading locations the server set up for this company, so the admin can
  // see the yards that came with the account instead of wondering where the
  // partner's site list will come from.
  const [createdSites, setCreatedSites] = useState<string[]>([]);

  // Company → its saved loading sites, refetched (debounced) as the name is
  // typed. A company rename clears the picked yard — a site belongs to ITS
  // company, never to the one typing moved away from.
  const companyKey = companyName.trim().replace(/\s+/g, " ");

  useEffect(() => {
    let alive = true;
    void liveListPartnerCompanies()
      .then((list) => {
        if (alive) setKnownPartnerCompanies(list.map((p) => ({ company: p.company, accounts: p.accounts })));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // The company this name already resolves to (accounts on file), if any.
  const existingCompany = companyKey
    ? knownPartnerCompanies.find(
        (c) => c.accounts > 0 && c.company.toLowerCase() === companyKey.toLowerCase(),
      ) ?? null
    : null;
  const pickedSiteCompanyRef = useRef("");
  useEffect(() => {
    if (pickedSiteCompanyRef.current !== companyKey) {
      pickedSiteCompanyRef.current = companyKey;
      setAccountSite(null);
    }
    if (!companyKey) {
      setSavedPartnerSites((cur) => (cur.length ? [] : cur));
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      partnerSiteService
        .list(companyKey)
        .then((sites) => {
          if (alive) setSavedPartnerSites(sites);
        })
        .catch(() => {
          if (alive) setSavedPartnerSites([]);
        });
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [companyKey]);

  /**
   * The dropdown's groups, in the portal's shape — the same builder that
   * builds the partner portal's own loading-site selectors. The register's
   * wired yards under their ports, then the company's own saved sites, then
   * yards typed just now (removable before saving), and finally the typed
   * entry for a yard nobody carries yet.
   */
  const siteOptionGroups: { heading: string | null; options: string[] }[] = [
    ...loadingSiteChoiceGroups(savedPartnerSites),
  ];
  {
    const listed = new Set(
      siteOptionGroups.flatMap((g) => g.options.map((o) => o.toLowerCase())),
    );
    const fresh = loaderSites.filter((s) => !listed.has(s.toLowerCase()));
    if (fresh.length > 0) siteOptionGroups.push({ heading: "Added just now", options: fresh });
  }
  siteOptionGroups.push({
    heading: "Add a different site — type it",
    options: [ADD_LOADING_SITE_LABEL],
  });

  /** Register a new yard: it joins the company's list AND becomes the site this account belongs to. */
  const addNewSite = () => {
    const v = loaderSiteDraft.trim().replace(/\s+/g, " ");
    if (v && !loaderSites.some((s) => s.toLowerCase() === v.toLowerCase())) {
      setLoaderSites((cur) => [...cur, v]);
    }
    if (v) setAccountSite(v);
    setLoaderSiteDraft("");
  };

  // The dropdown closes on a click anywhere outside it, like every other
  // select on the admin track.
  useEffect(() => {
    if (!siteDropdownOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!siteSelectRef.current?.contains(e.target as Node)) setSiteDropdownOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [siteDropdownOpen]);

  const generatedUsername =
    firstName && surname
      ? `${firstName.charAt(0).toUpperCase()}.${surname.charAt(0).toUpperCase()}${surname.slice(1).toLowerCase()}`
      : "";
  const [generatedPassword] = useState(() => {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    let body = "";
    for (let i = 0; i < bytes.length; i++) body += alphabet[bytes[i]! % alphabet.length];
    return `Tmp${body}!`;
  });

  const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onloadend = () => {
        setLogo(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSaveAccountClick = (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyName || !firstName || !surname) {
      toast.error("Please fill in all required fields.");
      return;
    }
    // The yard a Loader RUNS must be set at creation — it is what the yard
    // board opens on. A Requester may go without: its trucks load wherever the
    // requests say.
    if (partnerType === "Loader" && !accountSite) {
      toast.error("Pick the loading site this account belongs to — add the yard below if the company has none saved.");
      return;
    }
    setShowConfirmModal(true);
  };

  const handleConfirmAndSend = async () => {
    const currentUser = authService.getCurrentUser();
    const tenantCompanyId = currentUser?.companyId || "tnt_001";
    const emailDomain = `${companyName.toLowerCase().replace(/[^a-z0-9]+/g, "") || "partner"}.com`;

    // Login matches email local-part — keep username === email prefix. Retry on collisions.
    let usernameForLogin = generatedUsername;
    let lastError: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      const suffix = attempt === 0 ? "" : String(attempt + 1);
      usernameForLogin = `${generatedUsername}${suffix}`;
      try {
        const created = (await adminService.createUser({
          firstName,
          surname,
          roles: [
            "Customer Portals (External)",
            partnerType === "Loader" ? "Partner Loader" : "Partner Requester",
          ],
          username: usernameForLogin,
          email: `${usernameForLogin}@${emailDomain}`,
          department: "External Partner",
          companyId: tenantCompanyId,
          // Persisted server-side — drives the sidebar logo + trip customer stamping.
          partnerCompanyName: companyName,
          companyLogo: logo,
          password: generatedPassword,
        })) as { seededLoadingSites?: string[] } | undefined;
        const seeded = Array.isArray(created?.seededLoadingSites)
          ? created.seededLoadingSites
          : loaderSites;
        setCreatedSites(seeded);
        setCreatedUsername(usernameForLogin);
        // The yard's own sites typed at creation join the seeded defaults on the
        // company's list — exactly what the loading-site boards match against.
        if (loaderSites.length) {
          await Promise.all(
            loaderSites.map((site) => partnerSiteService.add(site, companyName).catch(() => null)),
          );
        }
        // A yard picked from the wired list joins the company's own list too, so
        // the account belongs to a filed site on every board, not just here.
        if (
          accountSite &&
          !loaderSites.some((s) => s.toLowerCase() === accountSite.toLowerCase()) &&
          !savedPartnerSites.some((s) => s.toLowerCase() === accountSite.toLowerCase())
        ) {
          await partnerSiteService.add(accountSite, companyName).catch(() => null);
        }
        toast.success("Partner account created.");
        setShowConfirmModal(false);
        setShowShareModal(true);
        return;
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message.toLowerCase() : "";
        const isDuplicate =
          msg.includes("unique") ||
          msg.includes("already") ||
          msg.includes("exist") ||
          msg.includes("duplicate");
        if (!isDuplicate) break;
      }
    }
    toast.error(lastError instanceof Error ? lastError.message : "Failed to create partner.");
  };

  const shareUsername = createdUsername || generatedUsername;
  // SSR renders this component too — window is not defined there, and a bare
  // window.location here faults the server render (the hydration mismatch the
  // production console was showing). Share is only ever used client-side.
  const loginOrigin = typeof window === "undefined" ? "" : window.location.origin;
  const shareText = `Hello ${firstName},\n\nYour Partner account has been created for ${companyName}${accountSite ? `, loading site ${accountSite}` : ""}.\nUsername: ${shareUsername}\nPassword: ${generatedPassword}\nLogin at: ${loginOrigin}/workspace/customer-portal/login`;

  const handleShareWhatsApp = () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(shareText)}`, "_blank");
    handleShareDone();
  };

  const handleShareEmail = () => {
    window.open(
      `mailto:?subject=Your Partner Account Details&body=${encodeURIComponent(shareText)}`,
      "_blank",
    );
    handleShareDone();
  };

  const handleCopyLink = () => {
    void navigator.clipboard.writeText(shareText);
    toast.success("Details copied to clipboard");
    handleShareDone();
  };

  const handleShareDone = () => {
    setShowShareModal(false);
    navigate({ to: "/workspace/app/manage-partner" });
  };

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-[30px] max-md:px-4 max-md:py-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex flex-row justify-between items-center w-full lg:w-auto">
          <div className="flex flex-col gap-[5px]">
            <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">
              Create Partner Account
            </h2>
            <p className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
              create the digital profile of partner company
            </p>
          </div>
          <button className="lg:hidden p-2 text-[#141a1f]">
            <MoreVertical className="w-[20px] h-[20px]" />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setShowImportModal(true)}
          className="hidden lg:flex items-center gap-[8px] px-[16px] py-[8px] text-[#141a1f] hover:bg-gray-200/50 rounded-md transition-colors font-[500] text-[14px]"
        >
          <Download className="w-[18px] h-[18px]" />
          Import CSV
        </button>
      </div>

      <form
        onSubmit={handleSaveAccountClick}
        className="w-full rounded-[10px] border border-[#e2e5e9] bg-[#ffffff] pt-[24px] lg:pt-[32px] pb-[24px] lg:pb-[32px] px-[20px] lg:px-[40px] shadow-sm lg:shadow-[0px_10px_40px_rgba(0,0,0,0.04)]"
      >
        <h3 className="text-[18px] lg:text-[20px] font-[600] leading-[28px] text-[#141a1f] mb-[16px] lg:mb-[24px]">
          Partner Information
        </h3>
        <div className="w-full h-[1px] bg-[#f1f2f4] -mx-[20px] lg:-mx-[40px] px-[40px] lg:px-[80px] mb-[24px] lg:mb-[32px]"></div>

        <div className="flex flex-col gap-[20px] lg:gap-[24px] max-w-[800px]">
          {/* Company Name */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              Company name <span className="text-[#e3351d]">*</span>
            </label>
            <input
              type="text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="example: Saba Steel"
              className="flex flex-row items-center py-[10px] px-[16px] rounded-[4px] border-[1px] border-[#e2e5e9] bg-[#ffffff] h-[44px] outline-none focus:border-[#141a1f] text-[15px] font-[400] text-[#141a1f]"
            />
            {existingCompany && (
              <p className="rounded-[4px] border border-[#F99E1F] bg-[#FFF7E8] px-[12px] py-[8px] text-[12px] leading-[17px] text-[#7A4B00]">
                <strong>{existingCompany.company}</strong> already has{" "}
                {existingCompany.accounts === 1
                  ? "a partner account"
                  : `${existingCompany.accounts} partner accounts`}{" "}
                on file. This new account will join that company — it will share its
                loading sites and receive its notifications. Use a different company
                name if this is a separate partner.
              </p>
            )}
          </div>

          {/* First Name */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              First name <span className="text-[#e3351d]">*</span>
            </label>
            <input
              type="text"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              placeholder="example: Joe"
              className="flex flex-row items-center py-[10px] px-[16px] rounded-[4px] border-[1px] border-[#e2e5e9] bg-[#ffffff] h-[44px] outline-none focus:border-[#141a1f] text-[15px] font-[400] text-[#141a1f]"
            />
          </div>

          {/* Surname */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              Surname <span className="text-[#e3351d]">*</span>
            </label>
            <input
              type="text"
              value={surname}
              onChange={(e) => setSurname(e.target.value)}
              placeholder="example: Doe"
              className="flex flex-row items-center py-[10px] px-[16px] rounded-[4px] border-[1px] border-[#e2e5e9] bg-[#ffffff] h-[44px] outline-none focus:border-[#141a1f] text-[15px] font-[400] text-[#141a1f]"
            />
          </div>

          {/* Account Type */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              Account type{" "}
              <span className="text-[#8e95a1] font-[400]">
                — what this partner does on the platform
              </span>
            </label>
            <div className="flex gap-[12px]">
              {(["Requester", "Loader"] as const).map((t) => {
                const selected = partnerType === t;
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setPartnerType(t)}
                    className={
                      "flex-1 flex flex-col items-start gap-[2px] rounded-[4px] border-[1px] px-[16px] py-[10px] text-left transition-colors " +
                      (selected
                        ? "border-[#e3351d] bg-[#e3351d]/5"
                        : "border-[#e2e5e9] bg-[#ffffff] hover:border-[#141a1f]")
                    }
                  >
                    <span
                      className={
                        "text-[14px] font-[600] " + (selected ? "text-[#e3351d]" : "text-[#141a1f]")
                      }
                    >
                      {t}
                    </span>
                    <span className="text-[12px] leading-4 text-[#8e95a1]">
                      {t === "Requester"
                        ? "Raises loading and fuel requests from their portal"
                        : "Runs a loading site — trucks load at their yard"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {/* Company → Loading site: the yard this account belongs to. A
              normal dropdown — the same list and grouping the partner portal's
              selectors run; typing is reserved for a yard nobody has yet. */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              Loading site{" "}
              <span className="text-[#8e95a1] font-[400]">
                {partnerType === "Loader"
                  ? "— the yard this account runs"
                  : "— the yard this account's trucks load at"}
              </span>
            </label>
            {typingNewSite ? (
              <div className="flex flex-col gap-[8px]">
                <div className="flex items-center gap-[8px]">
                  <input
                    type="text"
                    autoFocus
                    value={loaderSiteDraft}
                    onChange={(e) => setLoaderSiteDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addNewSite();
                        setTypingNewSite(false);
                      }
                    }}
                    placeholder={companyKey ? "example: Babaginda 1" : "example: Saba Steel Ikeja"}
                    className="flex flex-row items-center py-[10px] px-[16px] rounded-[4px] border-[1px] border-[#e2e5e9] bg-[#ffffff] h-[44px] flex-1 outline-none focus:border-[#141a1f] text-[15px] font-[400] text-[#141a1f]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      addNewSite();
                      setTypingNewSite(false);
                    }}
                    className="flex h-[44px] items-center rounded-[4px] border-[1px] border-[#141a1f] px-[16px] text-[14px] font-[500] text-[#141a1f] hover:bg-[#f6f7f9]"
                  >
                    Add site
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setTypingNewSite(false)}
                  className="self-start text-[13px] font-medium text-[#e3351d]"
                >
                  ← Back to the saved sites list
                </button>
              </div>
            ) : (
              <div ref={siteSelectRef} className="relative w-full">
                <button
                  type="button"
                  onClick={() => setSiteDropdownOpen((o) => !o)}
                  className={
                    "flex h-[44px] w-full items-center justify-between gap-3 py-[10px] px-[16px] rounded-[4px] border-[1px] bg-[#ffffff] text-[15px] font-[400] " +
                    (siteDropdownOpen ? "border-[#141a1f]" : "border-[#e2e5e9]")
                  }
                >
                  <span className={accountSite ? "text-[#141a1f]" : "text-[#8e95a1]"}>
                    {accountSite ?? "Select"}
                  </span>
                  <ChevronDown
                    className={
                      "size-4 shrink-0 text-[#8e95a1] transition-transform " +
                      (siteDropdownOpen ? "rotate-180" : "")
                    }
                  />
                </button>
                {siteDropdownOpen ? (
                  // Opens downward for the same reason the partner's own edit
                  // form does: a list rendered above the top of a scrollable
                  // panel cannot be scrolled to, so the field looked dead.
                  <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[260px] overflow-y-auto overscroll-contain rounded border border-[#e2e5e9] bg-white shadow-[0px_4px_16px_rgba(0,0,0,0.1)]">
                    {siteOptionGroups.map((group, gi) => (
                      <div key={group.heading ?? `group-${gi}`}>
                        {group.heading ? (
                          <p className="sticky top-0 bg-[#f1f2f4] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.4px] text-[#8e95a1]">
                            {group.heading}
                          </p>
                        ) : null}
                        {group.options.map((opt) => {
                          const isAddEntry = opt === ADD_LOADING_SITE_LABEL;
                          const isFresh =
                            !isAddEntry &&
                            loaderSites.some((s) => s.toLowerCase() === opt.toLowerCase());
                          const picked =
                            Boolean(accountSite) && accountSite!.toLowerCase() === opt.toLowerCase();
                          return (
                            <div key={opt} className="flex items-stretch">
                              <button
                                type="button"
                                onClick={() => {
                                  if (isAddEntry) {
                                    setSiteDropdownOpen(false);
                                    setTypingNewSite(true);
                                    return;
                                  }
                                  setAccountSite(opt);
                                  setSiteDropdownOpen(false);
                                }}
                                className={
                                  "flex-1 px-3 py-2.5 text-left text-[14px] " +
                                  (picked
                                    ? "bg-[#e3351d] text-white"
                                    : "text-[#141a1f] hover:bg-[#f1f2f4]")
                                }
                              >
                                {opt}
                                {picked ? " ✓" : ""}
                              </button>
                              {isFresh ? (
                                <button
                                  type="button"
                                  aria-label={`Remove ${opt} before saving`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setLoaderSites((cur) =>
                                      cur.filter((s) => s.toLowerCase() !== opt.toLowerCase()),
                                    );
                                    if (picked) setAccountSite(null);
                                  }}
                                  className="px-3 text-[14px] text-[#e3351d] hover:opacity-70"
                                >
                                  ×
                                </button>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
            {!typingNewSite && !accountSite ? (
              <p className="text-[11px] tracking-[0.4px] text-[#8e95a1]">
                {companyKey
                  ? `Pick the site this account belongs to — the register's wired yards first, then ${savedPartnerSites.length} saved for ${companyKey}. A yard nobody has yet is typed from the bottom of the list.`
                  : "Type the company name first — its saved loading sites will appear in this list. The register's yards are always on it."}
              </p>
            ) : null}
            {accountSite ? (
              <p className="text-[12px] font-[500] text-[#1b2432]">
                This account belongs to: <span className="text-[#e3351d]">{accountSite}</span>
              </p>
            ) : null}
          </div>

          {/* Logo Upload */}
          <div className="flex flex-col gap-[8px] w-full">
            <label className="text-[14px] font-[600] leading-[20px] text-[#141a1f]">
              Attach Company Logo{" "}
              <span className="text-[#8e95a1] font-[400]">(optional · max. 10mb)</span>
            </label>
            <div
              className="flex items-center justify-center w-full h-[48px] border-[1px] border-[#e3351d] rounded-[4px] bg-[#ffffff] cursor-pointer hover:bg-[#e3351d]/5 transition-colors"
              onClick={() => fileInputRef.current?.click()}
            >
              {logo ? (
                <span className="text-[14px] font-[500] text-[#e3351d]">
                  Logo Selected (Click to change)
                </span>
              ) : (
                <div className="flex items-center gap-[8px]">
                  <Upload className="w-[18px] h-[18px] text-[#e3351d]" />
                  <span className="text-[14px] font-[500] text-[#e3351d]">Upload Image</span>
                </div>
              )}
              <input
                type="file"
                ref={fileInputRef}
                className="hidden"
                accept="image/*"
                onChange={handleLogoUpload}
              />
            </div>
          </div>

          <button
            type="submit"
            className="flex items-center justify-center py-[12px] px-[24px] rounded-[4px] bg-[#e3351d] hover:bg-[#d62e19] transition-colors self-end mt-[16px]"
          >
            <span className="text-[14px] font-[500] text-[#ffffff]">Save Account</span>
          </button>
        </div>
      </form>
      {/* Confirm Modal */}
      {showConfirmModal && (
        <PortalOverlay onBackdropClick={() => setShowConfirmModal(false)}>
          <div
            className="relative flex w-full max-w-[540px] flex-col rounded-[10px] bg-white shadow-[0px_20px_60px_rgba(0,0,0,0.15)]"
            onClick={(e) => e.stopPropagation()}
            style={{ maxHeight: "calc(100vh - 48px)" }}
          >
            <div
              className="overflow-y-auto px-6 pt-6 pb-6 lg:px-10 lg:pt-10 lg:pb-8"
              style={{ maxHeight: "calc(100vh - 48px)" }}
            >
              <h3 className="mb-4 text-[20px] font-semibold text-[#141A1F] lg:mb-6 lg:text-[24px]">
                Confirm Partner Details
              </h3>
              <div className="mb-4 h-px w-full bg-[#F1F2F4] lg:mb-6" />

              <div className="flex flex-col gap-5">
                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">Company</label>
                  <input
                    type="text"
                    value={companyName}
                    disabled
                    className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">First Name</label>
                  <input
                    type="text"
                    value={firstName}
                    disabled
                    className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">Last Name</label>
                  <input
                    type="text"
                    value={surname}
                    disabled
                    className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">Account Type</label>                  <input
                    type="text"
                    value={`${partnerType} — ${partnerType === "Loader" ? "runs a loading site" : "raises loading and fuel requests"}`}
                    disabled

                    className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">Loading Site</label>
                  <input
                    type="text"
                    value={accountSite || "Not set yet"}
                    disabled
                    className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="text-[14px] font-semibold text-[#141A1F]">Company Logo</label>
                  {logo ? (
                    <div className="flex size-20 items-center justify-center rounded border border-[#E2E5E9] bg-white p-2">
                      <img
                        src={logo}
                        alt="Company Logo"
                        className="max-h-full max-w-full object-contain"
                      />
                    </div>
                  ) : (
                    <div className="flex h-11 items-center rounded border border-[#ED351D] px-4 text-[15px] text-[#8E95A1]">
                      No Logo Attached
                    </div>
                  )}
                </div>

                <div className="my-2 h-px w-full bg-[#F1F2F4]" />

                <div className="flex gap-6">
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <label className="whitespace-nowrap text-[13px] font-semibold text-[#141A1F] lg:text-[14px]">
                      Assigned Username
                    </label>
                    <input
                      type="text"
                      value={generatedUsername}
                      disabled
                      className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                    />
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <label className="whitespace-nowrap text-[13px] font-semibold text-[#141A1F] lg:text-[14px]">
                      Default Password
                    </label>
                    <input
                      type="text"
                      value={generatedPassword}
                      disabled
                      className="h-11 rounded border-0 bg-[#F6F7F9] px-4 text-[15px] text-[#8E95A1] outline-none"
                    />
                  </div>
                </div>

                <div className="mt-6 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setShowConfirmModal(false)}
                    className="text-[15px] font-medium text-[#ED351D] hover:underline"
                  >
                    Go Back
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmAndSend}
                    className="rounded bg-[#ED351D] px-6 py-3 text-[15px] font-medium text-white hover:bg-[#d62e19]"
                  >
                    Confirm and Send
                  </button>
                </div>
              </div>
            </div>
          </div>
        </PortalOverlay>
      )}

      {/* Share Modal */}
      {showShareModal && (
        <PortalOverlay onBackdropClick={handleShareDone}>
          <div
            className="relative flex w-full max-w-[360px] flex-col rounded-[10px] bg-white shadow-[0px_20px_60px_rgba(0,0,0,0.15)]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleShareDone}
              className="absolute top-5 right-5 text-[#5C6470] hover:text-[#141A1F]"
            >
              <X className="size-5" />
            </button>
            <div className="px-8 pt-8 pb-5">
              <h3 className="text-[18px] font-semibold text-[#ED351D]">Share Sign In Details</h3>
              {createdSites.length > 0 ? (
                <p className="mt-3 text-[12px] leading-5 tracking-[0.4px] text-[#5C6470]">
                  Loading locations set up for {companyName}:{" "}
                  <span className="font-medium text-[#1B2432]">{createdSites.join(" · ")}</span>
                </p>
              ) : null}
            </div>
            <div className="mb-2 h-px w-full bg-[#F1F2F4]" />

            <div className="flex items-center justify-between px-10 py-8">
              <button
                type="button"
                className="flex flex-col items-center gap-3 hover:opacity-80"
                onClick={handleShareWhatsApp}
              >
                <WhatsAppIcon className="size-7" />
                <span className="text-[13px] font-medium text-[#8E95A1]">WhatsApp</span>
              </button>
              <button
                type="button"
                className="flex flex-col items-center gap-3 hover:opacity-80"
                onClick={handleShareEmail}
              >
                <Mail className="size-7 text-[#5C6470]" />
                <span className="text-[13px] font-medium text-[#8E95A1]">Gmail</span>
              </button>
              <button
                type="button"
                className="flex flex-col items-center gap-3 hover:opacity-80"
                onClick={handleCopyLink}
              >
                <Copy className="size-7 text-[#5C6470]" />
                <span className="text-[13px] font-medium text-[#8E95A1]">Copy</span>
              </button>
            </div>
          </div>
        </PortalOverlay>
      )}
      <ImportCSVUnavailableModal
        open={showImportModal}
        onClose={() => setShowImportModal(false)}
        entityLabel="partners"
        onImport={async (rows) => {
          const currentUser = authService.getCurrentUser();
          const tenantCompanyId = currentUser?.companyId || "tnt_001";

          let successCount = 0;
          for (const row of rows) {
            const rowCompany = row["company name"] || row["company"];
            const rowFirst = row["first name"] || row["firstname"] || "Partner";
            const rowLast = row["last name"] || row["surname"] || "User";

            if (!rowCompany) continue;

            const emailDomain = `${rowCompany.toLowerCase().replace(/[^a-z0-9]+/g, "")}.com`;
            const generatedUsername = `${rowFirst.charAt(0).toUpperCase()}.${rowLast.charAt(0).toUpperCase()}${rowLast.slice(1).toLowerCase()}`;

            let usernameForLogin = generatedUsername;
            for (let attempt = 0; attempt < 3; attempt++) {
              const suffix = attempt === 0 ? "" : String(attempt + 1);
              usernameForLogin = `${generatedUsername}${suffix}`;
              try {
                await adminService.createUser({
                  firstName: rowFirst,
                  surname: rowLast,
                  roles: [
                    "Customer Portals (External)",
                    String(row["account type"] || row["type"] || "")
                      .toLowerCase()
                      .includes("loader")
                      ? "Partner Loader"
                      : "Partner Requester",
                  ],
                  username: usernameForLogin,
                  email: `${usernameForLogin}@${emailDomain}`,
                  department: "External Partner",
                  companyId: tenantCompanyId,
                  partnerCompanyName: rowCompany,
                  companyLogo: row["logo"] || null,
                  password: "ChangeMe123!",
                });
                successCount++;
                break;
              } catch (err) {
                const msg = err instanceof Error ? err.message.toLowerCase() : "";
                if (!(msg.includes("unique") || msg.includes("already") || msg.includes("exist")))
                  break;
              }
            }
          }

          if (successCount === 0 && rows.length > 0) {
            throw new Error("Failed to import any partners. Please check your CSV format.");
          }
        }}
      />
    </div>
  );
}
