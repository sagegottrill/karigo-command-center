import { authService } from "@/lib/fleetopsx/services";
import { displayHeadCap } from "@/lib/fleetopsx/display-ids";
import type { TruckHead, TruckTail, WorkOrder, WorkOrderStatus } from "@/lib/fleetopsx/types";

/**
 * Shared by every Engineering & Maintenance page (Work Orders, Truck
 * Availability, Repair Spend) so the three cannot disagree about which truck a
 * job belongs to or what a status looks like.
 */

/**
 * Who works the department's boards, and who may only read them.
 *
 * Engineering & Maintenance owns the workshop; the Transport Manager reads the
 * same work orders, costs and truck verdicts as oversight — a glimpse of the
 * department, not its desk.
 */
export const ENGINEERING_OWNER_ROLES = [
  "Engineering",
  "Engineering & Maintenance",
  "Engineering and Maintenance",
  "Platform Admin",
  // The ENGINEERING MANAGER audits the same boards as oversight — he does not
  // raise requests or file inspections himself; those stay with the workshop.
  "Head of Engineering",
  "Engineering Manager",
  // FLEET FIELD OPS files the maintenance report on a truck it inspects at the
  // yard (the physical check the return stamps demand) — it raises the report;
  // the workshop verdict stays Engineering's.
  "Fleet Field Ops",
  "Fleet Field Operations",
];

/** Who may open the boards at all: the department itself plus its supervisor. */
export const ENGINEERING_ACCESS_ROLES = [...ENGINEERING_OWNER_ROLES, "Transport Manager", "Fleet Operations"];

/**
 * The ENGINEERING MANAGER's own seats — a separate account from the workshop.
 *
 * He approves what Engineering raises (spare-part groups, lubricant draws).
 * The workshop role does NOT hold these, so raising and approving are two
 * different accounts, as the approval chain intends.
 */
export const ENGINEERING_MANAGER_ROLES = ["Head of Engineering", "Engineering Manager"];

/**
 * THE DESK THAT AUTHORIZES A REQUEST — stated ONCE, like the server's copy.
 *
 * The parts/lubricant chain is raise → HOE validates → Transport Manager
 * authorizes the spend → store executes. This list is the authorization step
 * and nothing else. It used to be retyped on each screen ("Transport Manager",
 * "Platform Admin") so a screen could authorize what another refused; screens
 * now ask this helper, and the API asks `canAuthorizeRequest` for the same rule.
 */
export const REQUEST_AUTHORIZE_ROLES = ["Transport Manager", "Platform Admin"];

export function rolesCanAuthorizeRequests() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => REQUEST_AUTHORIZE_ROLES.includes(r));
}

export function isEngineeringManager() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => ENGINEERING_MANAGER_ROLES.includes(r));
}

/**
 * Who may REVIEW what Engineering raised — validate the parts group or the
 * tank draw, or decline it with a reason.
 *
 * The department's managers, plus the Platform Admin as the department's
 * supervisor — exactly the server's `isEngineeringReviewer`. The Transport
 * Manager is NOT here: he authorises what the review has cleared, and offering
 * him both controls turned the two-step chain into one hand. Screens ask this
 * helper so the button and the API cannot disagree.
 */
export const ENGINEERING_REVIEW_ROLES = [...ENGINEERING_MANAGER_ROLES, "Platform Admin"];

export function rolesCanReviewEngineering() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => ENGINEERING_REVIEW_ROLES.includes(r));
}

/**
 * Who may RAISE a part / lubricant request.
 *
 * The Head of Engineering and the Engineering Manager decide the requests, so
 * they do not raise the ones they sign off — the server refuses their create
 * calls. The board must not offer them the button either: it used to, and the
 * submit died as a 403 with nothing landing on the HOE desk (or any other).
 */
export const ENGINEERING_RAISE_ROLES = [
  "Engineering",
  "Engineering & Maintenance",
  "Engineering and Maintenance",
  "Platform Admin",
  "Transport Manager",
  "Fleet Operations",
  "Fleet Field Ops",
  "Fleet Field Operations",
  // The desks that can open the Parts & Inventory board raise through it too —
  // their ask walks the same HOE → TM → store chain.
  "Parts & Store",
  "Parts and Store",
  "Inventory",
  "Procurement",
];

export function rolesCanRaiseRequests() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => ENGINEERING_RAISE_ROLES.includes(r));
}

export function rolesCanWorkOnTrucks() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => ENGINEERING_OWNER_ROLES.includes(r));
}

/**
 * Who may put a returning truck through a check-up.
 *
 * Walking a returning truck is the SHOP FLOOR's work. The Head of Engineering
 * oversees the workshop — he decides what gets fixed and when the truck is
 * ready — but inspecting the vehicle itself is not his job, so he is not in
 * this list and the Check-up Queue is not shown on his portal. The Transport
 * Manager stays absent for the same reason: oversight reads the verdict, it
 * does not produce one.
 */
export const ENGINEERING_INSPECT_ROLES = [
  "Engineering",
  "Engineering & Maintenance",
  "Engineering and Maintenance",
  "Engineering Manager",
  "Fleet Field Ops",
  "Fleet Field Operations",
  "Platform Admin",
];

export function rolesCanInspectTrucks() {
  if (typeof window === "undefined") return false;
  return authService.getRoles().some((r: any) => ENGINEERING_INSPECT_ROLES.includes(r));
}

/** Status → its pill, in the portal's own tones. */
export function statusPillClass(status: WorkOrderStatus) {
  switch (status) {
    case "Reported":
      return "bg-[#627084] text-white";
    case "Diagnosing":
      return "bg-[#2F6BD8] text-white";
    case "Awaiting Parts":
      return "bg-[#F99E1F] text-white";
    case "Repairing":
      return "bg-[#ED351D] text-white";
    case "Testing":
      return "bg-[#1B2432] text-white";
    case "Completed":
      return "bg-[#34C759] text-white";
    case "Cancelled":
      return "bg-[#E2E5E9] text-[#5C6470]";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function priorityPillClass(priority: WorkOrder["priority"]) {
  switch (priority) {
    case "Low":
      return "bg-[#E2E5E9] text-[#5C6470]";
    case "Medium":
      return "bg-[#2F6BD8]/10 text-[#2F6BD8]";
    case "High":
      return "bg-[#F99E1F]/15 text-[#B26A00]";
    case "Critical":
      return "bg-[#ED351D] text-white";
    default:
      return "bg-[#E2E5E9] text-[#5C6470]";
  }
}

export function truckStatusPillClass(status: TruckHead["status"]) {
  switch (status) {
    case "Available":
      return "bg-[#34C759] text-white";
    case "Assigned":
      return "bg-[#2F6BD8] text-white";
    case "Out of Yard":
      // Yellow (dark text), matching the registry — one word, one colour
      // everywhere (the client asked for yellow over the grey it wore here).
      return "bg-[#F2C200] text-[#1B2432]";
    case "Check Up":
      return "bg-[#2F6BD8] text-white";
    case "Maintenance":
      return "bg-[#F99E1F] text-white";
    case "Accident":
      return "bg-[#ED351D] text-white";
    case "Blocked":
      return "bg-[#1B2432] text-white";
    default:
      return "bg-[#E2E5E9] text-[#5C6470]";
  }
}

/** `P073 (APP857YL)` — the truck as every other board in the portal names it. */
export function truckLabel(head: TruckHead) {
  const cap = displayHeadCap(head) || head.number;
  return head.registration ? `${cap} (${head.registration})` : cap;
}

/**
 * Which truck a work order is for.
 *
 * Jobs raised from these pages store the PLATE (so the Transport Manager's fleet
 * audit can match them), but legacy rows carry a cap label — `P073 (APP857YL)`
 * or just `P073` — so every shape is resolved back to a registry row.
 */
export function workOrderKeys(order: WorkOrder) {
  const raw = String(order.truckReg ?? "").trim();
  const inParens = /\(([^)]+)\)/.exec(raw)?.[1];
  const cap = raw.split(/[\s(]/)[0] ?? "";
  return {
    plate: (inParens ?? raw).trim().toLowerCase(),
    head: cap.trim().toLowerCase(),
  };
}

export function headKeys(head: TruckHead) {
  return {
    plate: String(head.registration ?? "")
      .trim()
      .toLowerCase(),
    head: [head.capNumber, head.number].filter(Boolean).map((v) => String(v).trim().toLowerCase()),
  };
}
/**
 * THE TRUCK A TICKET IS FOR — resolved from whatever the row stored.
 *
 * Requests carry the plate ("MUS10XB"), legacy rows a cap label
 * ("P073 (APP857YL)") and fuel rows a cap alone. Every shape resolves back to
 * the registry head, so a card can name the truck the yard knows it by — cap
 * number first, plate in brackets — instead of a bare plate nobody can place.
 */
export function resolveTruckHead(
  reg: string | null | undefined,
  heads: TruckHead[],
): TruckHead | undefined {
  const raw = String(reg ?? "").trim();
  if (!raw || /^workshop$/i.test(raw)) return undefined;
  const { plate, head } = workOrderKeys({ truckReg: raw } as WorkOrder);
  return heads.find((h) => {
    const k = headKeys(h);
    if (plate && k.plate === plate) return true;
    if (k.head.includes(head)) return true;
    return Boolean(plate) && k.head.includes(plate);
  });
}

/** `P038 (RJA344XA)` for a ticket's truck — the raw code when it is unknown. */
export function truckRefLabel(reg: string | null | undefined, heads: TruckHead[]): string {
  const raw = String(reg ?? "").trim();
  if (!raw) return "—";
  if (/^workshop$/i.test(raw)) return "Workshop";
  const head = resolveTruckHead(raw, heads);
  return head ? truckLabel(head) : raw;
}

/**
 * THE ASSET ON THE PAPER — the head's cap number or the tail's number, never
 * the plate.
 *
 * The store issues to a head or a tail, and the workshop floor knows them by the
 * cap painted on the cab and the number on the tail; a plate (AAA333YP) means
 * nothing on the tyre wall. Both sides file their plate as `truckReg`, so the
 * ticket's target type decides which half of the register to read.
 */
export function assetLabel(
  reg: string | null | undefined,
  targetType: string | null | undefined,
  heads: TruckHead[],
  tails: TruckTail[] = [],
): string {
  const raw = String(reg ?? "").trim();
  const kind = String(targetType ?? "")
    .trim()
    .toLowerCase();
  if (!raw || /^workshop$/i.test(raw) || kind === "workshop") return "Workshop";
  // Renovating is the fourth target (owner, 30 Nov 2026): no truck, so the
  // paper names the work, not a cap number.
  if (/^renovat/i.test(kind) || /^renovation$/i.test(raw)) return "Renovating";
  const want = raw.toLowerCase();
  const tail = tails.find(
    (t) =>
      String(t.number ?? "")
        .trim()
        .toLowerCase() === want ||
      String(t.registration ?? "")
        .trim()
        .toLowerCase() === want,
  );
  const head = resolveTruckHead(raw, heads);
  if (/tail/.test(kind)) {
    return tail ? `Tail ${tail.number}` : head ? `Tail ${displayHeadCap(head) || head.number}` : raw;
  }
  if (head) return `Head ${displayHeadCap(head) || head.number}`;
  if (tail) return `Tail ${tail.number}`;
  return raw;
}

export function resolveTruck(order: WorkOrder, heads: TruckHead[]): TruckHead | undefined {
  const keys = workOrderKeys(order);
  return heads.find((h) => {
    const hk = headKeys(h);
    if (keys.plate && hk.plate && keys.plate === hk.plate) return true;
    return keys.head && hk.head.includes(keys.head);
  });
}

/**
 * The trucks that need Engineering come first, in the order the yard asks: a
 * truck that just came back through the gate is waiting on us, a truck out on a
 * job is not.
 */
export const TRUCK_RANK: Record<string, number> = {
  "Check Up": 0,
  Maintenance: 1,
  Accident: 2,
  Available: 3,
  Assigned: 4,
  "Out of Yard": 5,
  Blocked: 6,
};

/** Latest job per truck, and the open one — keyed by plate (or cap for legacy). */
export function indexWorkOrdersByTruck(orders: WorkOrder[]) {
  const latest = new Map<string, WorkOrder>();
  const open = new Map<string, WorkOrder>();
  for (const order of orders) {
    const keys = workOrderKeys(order);
    const key = keys.plate || keys.head;
    if (!key) continue;
    const current = latest.get(key);
    if (!current || new Date(order.reportedAt || 0) > new Date(current.reportedAt || 0)) {
      latest.set(key, order);
    }
    if (order.status !== "Completed" && order.status !== "Cancelled" && !open.has(key))
      open.set(key, order);
  }
  return { latest, open };
}

export function lookupForTruck<T>(map: Map<string, T>, head: TruckHead): T | undefined {
  const hk = headKeys(head);
  const byPlate = map.get(hk.plate);
  if (byPlate) return byPlate;
  for (const key of hk.head) {
    const hit = map.get(key);
    if (hit) return hit;
  }
  return undefined;
}
