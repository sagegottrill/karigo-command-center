/**
 * WHO MAY OPEN WHICH BOARD.
 *
 * This is the app's ONE access check, and it lives in the shell because the
 * shell is the only layer that is guaranteed to ship. Every page used to carry
 * its own `beforeLoad` guard; those are still there as documentation, but the
 * bundler drops route options from the client build, so in production nothing
 * was checked at all — a store login could open the Maintenance Queue by typing
 * its address, and the page happily rendered inside the store's own chrome.
 *
 * So the rule is stated once, by AREA, and enforced where the outlet renders.
 * The Transport Manager and the Platform Admin keep their existing oversight of
 * every board. Each department keeps its own. Nobody else gets in.
 *
 * Deliberately NOT listable: unknown addresses fall through as allowed. A page
 * we have not classified must never become a wall between staff and their work.
 */

/** Roles that read every board — the manager's oversight lane. */
const MANAGER = /^(transport manager|platform admin)$/i;

/**
 * THE DIRECTOR'S SEAT READS THE STORE, NOT THE STORE'S DESK (22 Nov 2026).
 *
 * The Fleet Director lives on the wall and has no sidebar, so the store had no
 * door for that seat at all — even the Store & Inventory page's own guard
 * admitting them was moot, because this map is the layer production enforces
 * and `/store/*` named only the storehouse. The Director reads valuation and
 * spend; the store's working queues (parts request, issue history) stay shut.
 */
const DIRECTOR = /^fleet director$/i;

/** The workshop floor and its head: the Maintenance portal. */
const ENGINEERING = /engineering|maintenance/i;

/**
 * The storehouse's own seats.
 *
 * The shell hands an "Inventory Manager" the Parts & Inventory portal, so the
 * page map must admit every spelling that shell opens for — the old pattern
 * named only `^inventory$`, `head of inventory` and the store floor, so the
 * manager of that same desk was refused the desk's own pages.
 */
const STORE =
  /parts? (&|and) store|store floor|storehouse|^inventory$|inventory (manager|& store|and store)|head of inventory|parts inventory|stock ?keeper/i;

/** The buying desk. */
const PROCUREMENT = /procurement|purchasing|^buyer$|head of procurement/i;

/** Dispatch planning, the yard and everything the fleet moves through. */
const FLEET_OPS = /^fleet (operations|ops)$/i;
const FIELD_OPS = /field op/i;
const TRACKING = /tracking/i;
const LOADING = /loading/i;

/** The diesel desk. */
const LUBRICANT = /lubricant|fuel manager/i;

const GATE = /security|^gate$/i;
const HR = /^hr$|personnel/i;
const ACCOUNTS = /accounts|accountant/i;
const DRIVER = /^driver$/i;

type Rule = {
  /** How the address starts, under /workspace/app. */
  path: RegExp;
  /** Role patterns; a session matching ANY of them may open the page. */
  roles: RegExp[];
  /** What the page belongs to, for the refusal copy. */
  label: string;
};

/**
 * The map. First match wins, so put the narrowest addresses first.
 * `/parts` must be tested before `/part-inventory`? They are distinct paths —
 * order only matters for overlapping prefixes.
 */
const RULES: Rule[] = [
  // ---- the workshop -------------------------------------------------------
  {
    path: /^\/workspace\/app(\/engineering|\/engineering-hub|\/engineering-requests|\/repair-spend)/,
    roles: [ENGINEERING, MANAGER],
    label: "the Maintenance portal",
  },
  // ---- the storehouse -----------------------------------------------------
  {
    path: /^\/workspace\/app\/(parts|part-inventory|inventory-desk)(\/|$)/,
    roles: [STORE, PROCUREMENT, MANAGER],
    label: "the Store and Parts Inventory portal",
  },
  // The Director's read of the store — this ONE page, tested before the store
  // rule below so it cannot fall through to the storehouse's pattern.
  {
    path: /^\/workspace\/app\/store\/inventory(\/|$)/,
    roles: [DIRECTOR, STORE, PROCUREMENT, MANAGER],
    label: "the Store and Parts Inventory portal",
  },
  {
    path: /^\/workspace\/app\/store(\/|$)/,
    roles: [STORE, PROCUREMENT, MANAGER],
    label: "the Store and Parts Inventory portal",
  },
  // ---- the buying desk ----------------------------------------------------
  {
    path: /^\/workspace\/app\/procurement(\/|$)/,
    roles: [PROCUREMENT, MANAGER],
    label: "the Procurement portal",
  },
  // ---- fuel and lubricant -------------------------------------------------
  // The FIELD OPS rail's Notifications item opens this board (it is the desk
  // that answers a draw they raised), so field ops must be able to open it —
  // the `/lubricant` rule below never named them.
  {
    path: /^\/workspace\/app\/lubricant-notifications(\/|$)/,
    roles: [LUBRICANT, STORE, FIELD_OPS, MANAGER],
    label: "the fuel desk's notifications",
  },
  {
    path: /^\/workspace\/app\/lubricant/,
    roles: [LUBRICANT, STORE, MANAGER],
    label: "the Lubricant portal",
  },
  {
    path: /^\/workspace\/app\/(fuel-pricing|fuel-request)(\/|$)/,
    // The store raises its own diesel and oil draws — they go to the TM. So do
    // the fleet's field seats: the page's own guard already admits them, and
    // this map was the layer refusing them with "This board is not yours to
    // work" (17 Nov 2026).
    roles: [LUBRICANT, FLEET_OPS, FIELD_OPS, STORE, MANAGER],
    label: "the Fuel desk",
  },
  // ---- dispatch, the yard and the fleet -----------------------------------
  {
    path:
      /^\/workspace\/app\/(dispatch|dispatch-history|active-dispatch|live-tracking|fleet|fleet-registry|analytics|truck-availability|field-reports|field-returning|new-request|request)(\/|$)/,
    roles: [FLEET_OPS, FIELD_OPS, TRACKING, LOADING, ENGINEERING, MANAGER],
    label: "the Fleet Operations portal",
  },
  // ---- the gate -----------------------------------------------------------
  // Matches the page's own guard exactly (TM, Security, Platform Admin): the
  // map used to admit field ops to a board whose guard then turned them away.
  {
    path: /^\/workspace\/app\/gate(\/|$)/,
    roles: [GATE, MANAGER],
    label: "the Gate Security portal",
  },
  // ---- people -------------------------------------------------------------
  // Fleet Ops reads the driver register here; the page guard has always let
  // them in and this map refused them.
  {
    path: /^\/workspace\/app\/hr(\/|$)/,
    roles: [HR, FLEET_OPS, MANAGER],
    label: "the HR portal",
  },
  // ---- money --------------------------------------------------------------
  {
    path: /^\/workspace\/app\/(disbursal|disbursal-voucher)(\/|$)/,
    roles: [ACCOUNTS, MANAGER],
    label: "the Accounts portal",
  },
  // ---- the partners' request board ----------------------------------------
  // The TRACKING rail's "Requests" item opens this board, and the board's own
  // guard admits Tracking and Fleet Ops. It sat inside the manager-only rule
  // below, so the tracking desk clicked its own sidebar item and was told the
  // board was not theirs.
  {
    path: /^\/workspace\/app\/partner-requests(\/|$)/,
    roles: [TRACKING, FLEET_OPS, MANAGER],
    label: "the Partner Requests board",
  },
  // ---- administration -----------------------------------------------------
  {
    path:
      /^\/workspace\/app\/(accounts|add-account|manage-account|add-partner|manage-partner|audit-trail)(\/|$)/,
    roles: [MANAGER],
    label: "the administration boards",
  },
  // ---- driver -------------------------------------------------------------
  {
    path: /^\/workspace\/app\/(account-type|deleteaccount)(\/|$)/,
    roles: [DRIVER, MANAGER],
    label: "the driver boards",
  },
];

/** The rule that governs an address, or null when it is open to everyone. */
export function accessRuleFor(pathname: string): Rule | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  return RULES.find((rule) => rule.path.test(path)) ?? null;
}

/**
 * May this session open this address?
 *
 * A session holding ANY role that admits the page may open it — the same rule
 * the per-page guards used, so an account with two departments keeps both doors.
 */
export function canOpenWorkspacePath(pathname: string, roles: string[]): boolean {
  const rule = accessRuleFor(pathname);
  if (!rule) return true;
  const held = roles.map((r) => String(r).trim()).filter(Boolean);
  if (!held.length) return false;
  return held.some((role) => rule.roles.some((pattern) => pattern.test(role)));
}

/** Where a refused session is told the page belongs — for the refusal copy. */
export function accessLabelFor(pathname: string): string | null {
  return accessRuleFor(pathname)?.label ?? null;
}
