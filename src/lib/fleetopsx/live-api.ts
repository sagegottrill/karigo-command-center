/**
 * Live API mappers + calls for Hetzner FleetOpsX backend.
 */
import { api, allowMockFallback, setToken, clearSession, setStoredUser } from "./apiClient";
import { enrichDriver, enrichTruckHead, humanCode } from "./display-ids";
import type {
  AuditLog,
  Conversation,
  Driver,
  Expense,
  ExpenseStatus,
  FuelRequisition,
  FuelRequest,
  GateEntry,
  InventoryItem,
  InventoryMovement,
  InventoryRequisition,
  LoginReport,
  Notification,
  PlatformTenant,
  ProcurementRequest,
  Trip,
  TripStatus,
  TruckHead,
  TruckTail,
  User,
  WorkOrder,
  WorkOrderStatus,
} from "./types";

export type LoginResponse = {
  token: string;
  user: User & { roles?: string[]; role?: string };
};

export function asList(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)) {
    return (raw as { data: Record<string, unknown>[] }).data;
  }
  return [];
}

export function mapTruckHead(t: Record<string, unknown>): TruckHead {
  const statusRaw = String(t["status"] ?? "Available");
  const status: TruckHead["status"] =
    statusRaw === "Active" || statusRaw === "Available"
      ? "Available"
      : statusRaw === "In Transit" // legacy rows written before the rename
        ? "Out of Yard"
        : statusRaw === "Out of Service" // pre-rename label for a crashed truck
          ? "Accident"
          : statusRaw === "Assigned" ||
              statusRaw === "Out of Yard" ||
              statusRaw === "Check Up" ||
              statusRaw === "Maintenance" ||
              statusRaw === "Accident" ||
              statusRaw === "Blocked"
            ? (statusRaw as TruckHead["status"])
            : "Accident";

  const cabCode = humanCode(
    t["cabId"] != null ? String(t["cabId"]) : undefined,
    t["capNumber"] != null ? String(t["capNumber"]) : undefined,
    t["number"] != null ? String(t["number"]) : undefined,
  );
  const mapped: TruckHead = {
    id: String(t["id"] ?? t["cabId"] ?? ""),
    number: cabCode || String(t["cabId"] ?? t["number"] ?? t["id"] ?? ""),
    registration: String(t["registration"] ?? ""),
    make: String(t["category"] ?? t["make"] ?? "Unknown"),
    type: String(t["body"] ?? t["type"] ?? t["category"] ?? "Trailer"),
    year: Number(t["year"] ?? 2024),
    status,
    location: String(t["destination"] ?? t["location"] ?? "Depot"),
    odometer: Number(t["odometer"] ?? 0),
    standardEfficiency: Number(t["standardEfficiency"] ?? 0),
    lat: Number(t["lat"] ?? 6.5244),
    lng: Number(t["lng"] ?? 3.3792),
  };
  if (cabCode) mapped.capNumber = cabCode;
  if (t["holdReason"]) mapped.holdReason = String(t["holdReason"]);
  if (t["expectedReadyAt"]) mapped.expectedReadyAt = String(t["expectedReadyAt"]);
  return enrichTruckHead(mapped);
}

/** Tail rows from the live /tails API → UI TruckTail shape. */
export function mapTail(t: Record<string, unknown>): TruckTail {
  const statusRaw = String(t["status"] ?? "Available");
  const status: TruckTail["status"] =
    statusRaw === "Active" || statusRaw === "Available"
      ? "Available"
      : statusRaw === "In Transit" // legacy rows written before the rename
        ? "Out of Yard"
        : statusRaw === "Assigned" ||
            statusRaw === "Out of Yard" ||
            statusRaw === "Check Up" ||
            statusRaw === "Maintenance"
          ? statusRaw
          : statusRaw === "Out of Service" || statusRaw === "Accident"
            ? "Accident"
            : statusRaw === "Blocked"
              ? "Blocked"
              : "Available";
  return {
    id: String(t["id"] ?? ""),
    number: String(t["number"] ?? t["id"] ?? ""),
    registration: String(t["registration"] ?? t["number"] ?? ""),
    type: String(t["type"] ?? "Trailer"),
    status,
    location: String(t["destination"] ?? t["location"] ?? "Depot"),
    lat: Number(t["lat"] ?? 6.5244),
    lng: Number(t["lng"] ?? 3.3792),
    ...(t["holdReason"] ? { holdReason: String(t["holdReason"]) } : {}),
    ...(t["expectedReadyAt"] ? { expectedReadyAt: String(t["expectedReadyAt"]) } : {}),
  };
}

export function mapDriver(d: Record<string, unknown>): Driver {
  const name = String(d["name"] ?? "");
  const statusRaw = String(d["status"] ?? "Available");
  // The API writes BOTH words: the register seeds "Active" (68 of 107 live),
  // while the claim/release helpers historically wrote "Available". Either
  // means the man is free to be assigned — mapping them apart would make the
  // same driver read busy on one screen and free on another.
  const status: Driver["status"] =
    statusRaw === "Active" || statusRaw === "Available"
      ? "Available"
      : statusRaw === "On Trip" || statusRaw === "Off Duty" || statusRaw === "Suspended"
        ? statusRaw
        : "Available";

  const salary = humanCode(
    d["salaryNumber"] != null ? String(d["salaryNumber"]) : undefined,
    d["employeeId"] != null ? String(d["employeeId"]) : undefined,
    d["staffId"] != null ? String(d["staffId"]) : undefined,
  );
  const mapped: Driver = {
    id: String(d["id"] ?? d["employeeId"] ?? d["staffId"] ?? ""),
    name,
    employeeId: salary || String(d["employeeId"] ?? d["staffId"] ?? d["id"] ?? ""),
    phone: String(d["phone"] ?? ""),
    /*
     * Department from what we already know: this IS the drivers table — the
     * rows Fortune's Driver Staff List seeded and HR's driver onboarding
     * grows, the rows trips are assigned against — so a row with no recorded
     * department is still a driver, and the register used to print "—"
     * against all 107 of them. A department the backend carries (or HR files
     * later) always wins over the default.
     */
    department: String(d["department"] ?? "") || "Driver",
    dateJoined: String(d["dateJoined"] ?? d["createdAt"] ?? ""),
    licenseNumber: String(d["licenseNumber"] ?? d["license"] ?? ""),
    /*
     * No invented class. This used to read "Professional" whenever the column
     * was empty, which is a fact nobody recorded — and worse, the staff editor
     * loaded that word into its field, so opening a record and saving a phone
     * number wrote "Professional" into a licence class that had never been
     * filled in. Empty stays empty; every screen already prints "—" for it.
     */
    licenseCategory: String(d["licenseCategory"] ?? d["category"] ?? ""),
    licenseExpiry: String(d["licenseExpiry"] ?? ""),
    compliance: (d["compliance"] as Driver["compliance"]) || "Valid",
    experienceYears: Number(d["experienceYears"] ?? 0),
    status,
    assignedTruck:
      d["truckReg"] || d["assignedTruck"] ? String(d["truckReg"] ?? d["assignedTruck"]) : null,
    // The tail HR paired with the head — a separate live column (truckReg2).
    assignedTail: d["truckReg2"] ? String(d["truckReg2"]) : null,
    // HR's own filing: who stands for the man, and what licence document is on
    // file. `department` used to be invented as "Transport Operations" when the
    // field was empty, which read as a fact nobody had recorded.
    guarantorName: d["guarantorName"] ? String(d["guarantorName"]) : undefined,
    guarantorPhone: d["guarantorPhone"] ? String(d["guarantorPhone"]) : undefined,
    guarantor2Name: d["guarantor2Name"] ? String(d["guarantor2Name"]) : undefined,
    guarantor2Phone: d["guarantor2Phone"] ? String(d["guarantor2Phone"]) : undefined,
    licenseDocName: d["licenseDocName"] ? String(d["licenseDocName"]) : undefined,
    hasLicenseDoc: Boolean(d["hasLicenseDoc"]),
    currentTripId: d["currentTripId"] ? String(d["currentTripId"]) : null,
    tripsCompleted: Number(d["tripsCompleted"] ?? 0),
    safetyScore: Number(d["safetyScore"] ?? 100),
    initials:
      name
        .split(" ")
        .map((p) => p[0])
        .join("")
        .slice(0, 2)
        .toUpperCase() || "—",
  };
  if (salary) mapped.salaryNumber = salary;
  return enrichDriver(mapped);
}

export function mapTrip(t: Record<string, unknown>): Trip {
  // Preserve the live status verbatim — only fall back when missing. Collapsing
  // unknown statuses (e.g. backend default "Draft") to "Scheduled" hid trips from
  // every filtered list: they rendered as Scheduled on pages that never show
  // Scheduled, or disappeared from Requested/Awaiting queues entirely.
  const statusRaw =
    t.status != null && String(t.status).trim() !== "" ? String(t.status) : "Requested";
  const status = statusRaw as TripStatus;
  const loadingSite = t.loadingSite;
  const partnerCompany =
    t.customer != null && String(t.customer).trim() !== ""
      ? String(t.customer)
      : status === "Requested"
        ? "Customer Portal"
        : String(t.customerConsignee ?? "Petroline Partner");
  return {
    id: String(t.id ?? ""),
    customer: partnerCompany,
    customerConsignee: t.customerConsignee ? String(t.customerConsignee) : undefined,
    cargo: String(t.cargo ?? ""),
    pickup: String(t.pickup ?? ""),
    loadingSite: Array.isArray(loadingSite)
      ? loadingSite.map(String)
      : loadingSite
        ? [String(loadingSite)]
        : undefined,
    loadingRoutingType: (t.loadingRoutingType as Trip["loadingRoutingType"]) || "Single",
    dropoff: String(t.dropoff ?? ""),
    dropoffAddress: String(t.dropoffAddress ?? ""),
    headId: t.headId ? String(t.headId) : undefined,
    tailId: t.tailId ? String(t.tailId) : undefined,
    requestedTruckType: t.requestedTruckType ? String(t.requestedTruckType) : null,
    tailType: t.tailType ? String(t.tailType) : undefined,
    tailNumber: t.tailNumber ? String(t.tailNumber) : undefined,
    truckReg: t.truckReg ? String(t.truckReg) : undefined,
    driverId: t.driverId ? String(t.driverId) : undefined,
    driverName: t.driverName ? String(t.driverName) : undefined,
    directCosts: (t.directCosts as Trip["directCosts"]) || undefined,
    status,
    createdAt: t.createdAt ? String(t.createdAt) : undefined,
    dispatchedAt: t.dispatchedAt ? String(t.dispatchedAt) : null,
    // The clock the TM reads: when Fleet Ops sent it to him, not when the row
    // was first typed. Older rows fall back to createdAt where the column was
    // never stamped.
    tmRequestedAt: t.tmRequestedAt ? String(t.tmRequestedAt) : null,
    approvedAt: t.approvedAt ? String(t.approvedAt) : null,
    assignedAt: t.assignedAt ? String(t.assignedAt) : null,
    updatedAt: t.updatedAt ? String(t.updatedAt) : null,
    sendBackReason: t.sendBackReason ? String(t.sendBackReason) : null,
    partnerNote: t.partnerNote ? String(t.partnerNote) : null,
    priority: (t.priority as Trip["priority"]) || "Normal",
    distanceKm: Number(t.distanceKm ?? 0),
    durationLabel: String(t.durationLabel ?? "—"),
    scheduledDate: String(t.scheduledDate ?? t.createdAt ?? new Date().toISOString()),
    startTime: String(t.startTime ?? ""),
    gateOutBy: t.gateOutBy ? String(t.gateOutBy) : null,
    gateInBy: t.gateInBy ? String(t.gateInBy) : null,
    estimatedDate:
      t.estimatedDate != null && String(t.estimatedDate).trim() !== ""
        ? String(t.estimatedDate)
        : null,
    estimatedDays:
      t.estimatedDays != null &&
      String(t.estimatedDays).trim() !== "" &&
      !Number.isNaN(Number(t.estimatedDays))
        ? Number(t.estimatedDays)
        : null,
    eta: String(t.eta ?? "—"),
    progress: Number(t.progress ?? 4),
    lat: Number(t.lat ?? 6.5244),
    lng: Number(t.lng ?? 3.3792),
    revenue: Number(t.revenue ?? 0),
    totalCosts: t.totalCosts != null ? Number(t.totalCosts) : undefined,
    grossMargin: t.grossMargin != null ? Number(t.grossMargin) : undefined,
  };
}

export function tripToApi(input: Partial<Trip>): Record<string, unknown> {
  return {
    driverName: input.driverName || "Unassigned",
    truckReg: input.truckReg || input.headId || "TBD",
    requestedTruckType: input.requestedTruckType || input.tailType || null,
    tailType: input.tailType || null,
    pickup: input.pickup || "",
    dropoff: input.dropoff || "",
    dropoffAddress: input.dropoffAddress || null,
    // Partner company (portal) — separate from consignee person/name on the form
    customer: input.customer || null,
    customerConsignee: input.customerConsignee || input.customer || "Petroline Partner",
    cargo: input.cargo || "",
    loadingSite: Array.isArray(input.loadingSite)
      ? input.loadingSite.join(", ")
      : input.loadingSite || null,
    revenue: input.revenue ?? 0,
    status: input.status || "Requested",
    directCosts: input.directCosts || null,
  };
}

/** Partial patch — only send fields the caller actually set (avoids wiping trip on status-only updates). */
export function tripPatchToApi(input: Partial<Trip>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input.driverName !== undefined) out.driverName = input.driverName;
  if (input.truckReg !== undefined || input.headId !== undefined) {
    out.truckReg = input.truckReg || input.headId || "TBD";
  }
  // Requested truck type is owned by the requester — the assignment patch below
  // writes `tailType` and must never clobber what was asked for.
  if (input.requestedTruckType !== undefined) {
    out.requestedTruckType = input.requestedTruckType || null;
  }
  if (input.tailType !== undefined) out.tailType = input.tailType || null;
  if (input.pickup !== undefined) out.pickup = input.pickup;
  if (input.dropoff !== undefined) out.dropoff = input.dropoff;
  // Optional — an emptied address clears the column instead of leaving "".
  if (input.dropoffAddress !== undefined) out.dropoffAddress = input.dropoffAddress || null;
  if (input.customer !== undefined) out.customer = input.customer || null;
  if (input.customerConsignee !== undefined) out.customerConsignee = input.customerConsignee;
  if (input.cargo !== undefined) out.cargo = input.cargo;
  if (input.loadingSite !== undefined) {
    out.loadingSite = Array.isArray(input.loadingSite)
      ? input.loadingSite.join(", ")
      : input.loadingSite || null;
  }
  if (input.revenue !== undefined) out.revenue = input.revenue;
  if (input.status !== undefined) out.status = input.status;
  if (input.directCosts !== undefined) out.directCosts = input.directCosts || null;
  if (input.sendBackReason !== undefined) out.sendBackReason = input.sendBackReason || null;
  // The TM's estimated dispatch date, and the gate stamp Security writes on
  // departure — both stored as text (ISO / the stamp as typed at the gate).
  if (input.estimatedDate !== undefined) out.estimatedDate = input.estimatedDate || null;
  // Trip duration in days — 0 is not a duration, so an emptied field clears it.
  if (input.estimatedDays !== undefined) {
    out.estimatedDays =
      input.estimatedDays === null ||
      (input.estimatedDays as unknown) === "" ||
      Number(input.estimatedDays) <= 0
        ? null
        : Number(input.estimatedDays);
  }
  if (input.startTime !== undefined) out.startTime = input.startTime || null;
  // The return stamp — written when the truck is back and the trip closes.
  if (input.eta !== undefined) out.eta = input.eta || null;
  // WHO stamped the gate — the Guard Activity Ledger's accountability pair.
  if (input.gateOutBy !== undefined) out.gateOutBy = input.gateOutBy || null;
  if (input.gateInBy !== undefined) out.gateInBy = input.gateInBy || null;
  if (input.partnerNote !== undefined) out.partnerNote = input.partnerNote || null;
  return out;
}

export function mapExpense(e: Record<string, unknown>): Expense {
  const typeRaw = String(e.type ?? e.category ?? "Other");
  const typeMap: Record<string, Expense["type"]> = {
    Toll: "Toll",
    Allowance: "Allowance",
    Fuel: "Fuel",
    Repairs: "Repairs",
    Logistics: "Logistics",
    Other: "Other",
    "Direct Cost": "Logistics",
    "Indirect Cost": "Other",
  };
  return {
    id: String(e.id ?? ""),
    type: typeMap[typeRaw] || "Other",
    requester: String(e.requester ?? ""),
    amount: Number(e.amount ?? 0),
    standardRate: Number(e.standardRate ?? e.amount ?? 0),
    tripId: String(e.tripId ?? ""),
    description: String(e.description ?? ""),
    status: (e.status as ExpenseStatus) || "Pending",
    approvalLevel: String(e.approvalLevel ?? e.department ?? "Accounts"),
    date: String(e.date ?? e.createdAt ?? ""),
    documents: Array.isArray(e.documents) ? e.documents.map(String) : [],
  };
}

export const WORK_ORDER_STATUSES: WorkOrderStatus[] = [
  "Reported",
  "Diagnosing",
  "Awaiting Parts",
  "Repairing",
  "Testing",
  "Completed",
  "Cancelled",
];

/**
 * A work order's status, healed.
 *
 * The old engineering service advanced jobs through `In Progress` and
 * `Repaired`, neither of which is a state the workshop has — four live rows are
 * still sitting on `Repaired` today. Anything unrecognised is read as the job it
 * most nearly is rather than shown raw on the board.
 */
function workOrderStatus(raw: unknown): WorkOrderStatus {
  const value = String(raw ?? "").trim();
  if ((WORK_ORDER_STATUSES as string[]).includes(value)) return value as WorkOrderStatus;
  switch (value.toLowerCase()) {
    case "in progress":
    case "repairing":
      return "Repairing";
    case "repair":
    case "repaired":
    case "done":
    case "closed":
      return "Completed";
    case "open":
    case "new":
      return "Reported";
    case "cancelled":
    case "canceled":
      return "Cancelled";
    default:
      return "Reported";
  }
}

export function mapWorkOrder(w: Record<string, unknown>): WorkOrder {
  return {
    id: String(w.id ?? ""),
    truckReg: String(w.truckReg ?? ""),
    defect: String(w.defect ?? ""),
    category: String(w.category ?? "General"),
    priority: (w.priority as WorkOrder["priority"]) || "Medium",
    mechanic: String(w.mechanic ?? "Unassigned"),
    status: workOrderStatus(w.status),
    reportedBy: String(w.reportedBy ?? "System"),
    reportedAt: String(w.reportedAt ?? w.createdAt ?? ""),
    cost: Number(w.cost ?? 0),
    notes: String(w.notes ?? ""),
    severity: String(w.severity ?? ""),
    inspectedBy: String(w.inspectedBy ?? ""),
    startedAt: String(w.startedAt ?? ""),
    completedAt: String(w.completedAt ?? ""),
    // Preserved verbatim (an ISO stamp or a YYYY-MM-DD date) — the oversight
    // board parses it, so trimming it here would lose the promised day.
    estimatedReadyAt: String(w.estimatedReadyAt ?? ""),
    odometer: w.odometer === null || w.odometer === undefined ? undefined : Number(w.odometer),
    diagnosis: String(w.diagnosis ?? ""),
    actionTaken: String(w.actionTaken ?? ""),
    qaSignedOff: w.qaSignedOff === true,
    qaBy: String(w.qaBy ?? ""),
    qaAt: String(w.qaAt ?? ""),
  };
}

export function mapGateEntry(g: Record<string, unknown>): GateEntry {
  const type = String(g.type ?? g.direction ?? "Entry");
  const direction: GateEntry["direction"] =
    type === "Exit" || type === "Outgoing" ? "Outgoing" : "Incoming";
  return {
    id: String(g.id ?? ""),
    time: String(g.time ?? g.timestamp ?? ""),
    asset: String(g.asset ?? g.truckReg ?? ""),
    driver: String(g.driver ?? ""),
    direction,
    purpose: String(g.purpose ?? ""),
    yard: String(g.yard ?? "Main Yard"),
    cargo: String(g.cargo ?? "—"),
    officer: String(g.officer ?? "Gate"),
    reference: String(g.reference ?? g.id ?? ""),
  };
}

export function normalizeUser(
  user: User & {
    roles?: string[];
    role?: string;
    passwordResetRequired?: boolean;
    mustChangePassword?: boolean;
    forcePasswordChange?: boolean;
  },
): User {
  const roles = (user.roles?.length ? user.roles : user.role ? [user.role] : []) as User["roles"];
  // Platform Admin should also open the Petroline ops dashboard
  const withOps =
    roles.includes("Platform Admin") && !roles.includes("Transport Manager")
      ? ([...roles, "Transport Manager"] as User["roles"])
      : roles;
  const passwordResetRequired = Boolean(
    user.passwordResetRequired ?? user.mustChangePassword ?? user.forcePasswordChange,
  );
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    username: user.username || user.email,
    phone: user.phone || undefined,
    roles: withOps,
    roleNames: user.roleNames?.length ? user.roleNames : withOps,
    department: user.department || withOps[0] || "Operations",
    status: user.status || "Active",
    passwordResetRequired,
    lastActive: user.lastActive || "Just now",
    initials:
      user.initials ||
      user.name
        .split(" ")
        .map((p) => p[0])
        .join("")
        .slice(0, 2)
        .toUpperCase(),
    companyId: user.companyId || "tnt_001",
    partnerCompanyName: user.partnerCompanyName,
  };
}

export async function liveLogin(username: string, password: string): Promise<LoginResponse> {
  const identifier = username.trim();
  const email = identifier.toLowerCase();
  const body = { email, username: identifier, password };
  try {
    const result = await api.post<LoginResponse>("/auth/login", body);
    return { ...result, user: normalizeUser(result.user) };
  } catch (err) {
    const status =
      err && typeof err === "object" && "status" in err
        ? Number((err as { status: number }).status)
        : 0;
    if (status === 404) {
      const result = await api.post<LoginResponse>("/login", body);
      return { ...result, user: normalizeUser(result.user) };
    }
    throw err;
  }
}

export async function liveListTrucks(): Promise<TruckHead[]> {
  return asList(await api.get("/trucks")).map(mapTruckHead);
}

export async function liveCreateTruck(body: Record<string, unknown>): Promise<TruckHead> {
  const payload = {
    cabId: body.cabId || body.number || `CAB-${Date.now().toString().slice(-6)}`,
    registration: body.registration,
    category: body.category || body.make || null,
    destination: body.destination || body.location || null,
    status: body.status || "Active",
  };
  return mapTruckHead(await api.post("/trucks", payload));
}

export async function liveUpdateTruck(id: string, body: Record<string, unknown>): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (body.registration != null) payload.registration = body.registration;
  if (body.make != null || body.category != null) payload.category = body.category || body.make;
  if (body.location != null || body.destination != null)
    payload.destination = body.destination || body.location;
  if (body.status != null) {
    payload.status = body.status === "Available" ? "Active" : body.status;
  }
  if (body.number != null || body.cabId != null) payload.cabId = body.cabId || body.number;
  await api.patch(`/trucks/${id}`, payload);
}

export async function liveDeleteTruck(id: string): Promise<void> {
  await api.delete(`/trucks/${id}`);
}

export async function liveListDrivers(): Promise<Driver[]> {
  return asList(await api.get("/drivers")).map(mapDriver);
}

export async function liveCreateDriver(body: Record<string, unknown>): Promise<Driver> {
  const payload = {
    staffId: body.staffId || body.employeeId || `PTL-${Date.now().toString().slice(-6)}`,
    name: body.name,
    phone: body.phone || null,
    truckReg: body.truckReg || body.assignedTruck || null,
    truckReg2: body.truckReg2 || null,
    category: body.category || body.licenseCategory || null,
    status: body.status || "Active",
    /*
     * THE LICENCE WAS BEING THROWN AWAY.
     *
     * The form collected a licence number and its expiry, sent both, and this
     * payload named neither — so HR could type a licence into Staff Records and
     * watch it save as nothing. A staff file that cannot hold the licence date
     * cannot answer the one question HR is asked: may this man drive?
     */
    licenseNumber: body.licenseNumber || null,
    licenseExpiry: body.licenseExpiry || null,
    department: body.department || null,
    guarantorName: body.guarantorName || null,
    guarantorPhone: body.guarantorPhone || null,
    guarantor2Name: body.guarantor2Name || null,
    guarantor2Phone: body.guarantor2Phone || null,
  };
  return mapDriver(await api.post("/drivers", payload));
}

export async function liveUpdateDriver(id: string, body: Record<string, unknown>): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (body.name != null) payload.name = body.name;
  if (body.phone != null) payload.phone = body.phone;
  if (body.assignedTruck != null || body.truckReg != null)
    payload.truckReg = body.truckReg || body.assignedTruck;
  if (body.licenseCategory != null || body.category != null)
    payload.category = body.category || body.licenseCategory;
  if (body.status != null) {
    payload.status = body.status === "Available" ? "Active" : body.status;
  }
  if (body.employeeId != null || body.staffId != null)
    payload.staffId = body.staffId || body.employeeId;
  // Same omission as create: the licence columns the form edits were never
  // sent, so an edited licence silently reverted offline.
  if (body.licenseNumber != null) payload.licenseNumber = body.licenseNumber;
  if (body.licenseExpiry != null) payload.licenseExpiry = body.licenseExpiry;
  if (body.department != null) payload.department = body.department;
  if (body.guarantorName != null) payload.guarantorName = body.guarantorName;
  if (body.guarantorPhone != null) payload.guarantorPhone = body.guarantorPhone;
  if (body.guarantor2Name != null) payload.guarantor2Name = body.guarantor2Name;
  if (body.guarantor2Phone != null) payload.guarantor2Phone = body.guarantor2Phone;
  await api.patch(`/drivers/${id}`, payload);
}

export async function liveDeleteDriver(id: string): Promise<void> {
  await api.delete(`/drivers/${id}`);
}

/**
 * The licence document itself, as a data URL.
 *
 * The bytes are only ever sent on their own request, never with a roster load —
 * the server keeps them out of the list response for exactly that reason.
 */
export async function liveAttachDriverLicence(
  id: string,
  fileName: string,
  dataUrl: string,
): Promise<{ licenseDocName?: string | null; licenseDocAt?: string | null }> {
  return api.post(`/drivers/${id}/licence`, { fileName, dataUrl });
}

export async function liveReadDriverLicence(
  id: string,
): Promise<{ fileName: string | null; attachedAt: string | null; dataUrl: string | null }> {
  return api.get(`/drivers/${id}/licence`);
}

export async function liveRemoveDriverLicence(id: string): Promise<void> {
  await api.delete(`/drivers/${id}/licence`);
}

export async function liveListTrips(): Promise<Trip[]> {
  return asList(await api.get("/trips")).map(mapTrip);
}

export async function liveGetTrip(id: string): Promise<Trip | null> {
  // List-first: GET /trips/:id is missing or hangs behind some Vercel→HTTP proxies.
  try {
    const all = await liveListTrips();
    const found = all.find((t) => t.id === id);
    if (found) return found;
  } catch {
    // fall through to direct get
  }
  try {
    return mapTrip((await api.get(`/trips/${id}`)) as Record<string, unknown>);
  } catch (err) {
    const status =
      err && typeof err === "object" && "status" in err
        ? Number((err as { status: number }).status)
        : 0;
    if (status === 404 || status === 405) return null;
    throw err;
  }
}

export async function liveCreateTrip(body: Partial<Trip>): Promise<Trip> {
  return mapTrip(await api.post("/trips", tripToApi(body)));
}

export async function liveUpdateTrip(id: string, body: Partial<Trip>): Promise<Trip> {
  return mapTrip(await api.patch(`/trips/${id}`, tripPatchToApi(body)));
}

export async function liveDeleteTrip(id: string): Promise<void> {
  await api.delete(`/trips/${id}`);
}

export async function liveListExpenses(): Promise<Expense[]> {
  return asList(await api.get("/expenses")).map(mapExpense);
}

export async function liveCreateExpense(body: Record<string, unknown>): Promise<Expense> {
  return mapExpense(
    await api.post("/expenses", {
      requester: body.requester || "Ops",
      department: body.department || body.approvalLevel || "Accounts",
      type: body.type || "Other",
      category: body.category || body.type || "Other",
      amount: Number(body.amount ?? 0),
      description: body.description || `Expense for ${body.tripId || "ops"}`,
      status: body.status || "Pending",
    }),
  );
}

export async function liveUpdateExpense(
  id: string,
  body: Record<string, unknown>,
): Promise<Expense> {
  return mapExpense(await api.patch(`/expenses/${id}`, body));
}

export async function liveListWorkOrders(): Promise<WorkOrder[]> {
  return asList(await api.get("/work-orders")).map(mapWorkOrder);
}

export async function liveCreateWorkOrder(body: Record<string, unknown>): Promise<WorkOrder> {
  return mapWorkOrder(
    await api.post("/work-orders", {
      truckReg: body.truckReg,
      defect: body.defect,
      priority: body.priority || "Medium",
      status: body.status || "Reported",
    }),
  );
}

export async function liveUpdateWorkOrder(
  id: string,
  body: Record<string, unknown>,
): Promise<WorkOrder> {
  return mapWorkOrder(await api.patch(`/work-orders/${id}`, body));
}

export async function liveListGate(): Promise<GateEntry[]> {
  return asList(await api.get("/gate")).map(mapGateEntry);
}

export async function liveCreateGate(entry: Partial<GateEntry>): Promise<GateEntry> {
  return mapGateEntry(
    await api.post("/gate", {
      type: entry.direction === "Outgoing" ? "Exit" : "Entry",
      truckReg: entry.asset || "",
      driver: entry.driver || "",
      purpose: entry.purpose || "",
      status: "Logged",
    }),
  );
}

/* ---------------------------- inventory / parts --------------------------- */
export function mapInventoryItem(i: Record<string, unknown>): InventoryItem {
  return {
    id: String(i.id ?? ""),
    name: String(i.name ?? ""),
    sku: String(i.sku ?? ""),
    category: String(i.category ?? ""),
    stock: Number(i.stock ?? 0),
    reorderLevel: Number(i.reorderLevel ?? 0),
    unitCost: Number(i.unitCost ?? 0),
    // The two prices the shelf now carries (18 Nov 2026). They travel on the
    // payload for cost-visible seats only, and this mapper is the door every
    // screen reads through — it used to drop both, so no board could show them.
    currentWac: Number(i.currentWac ?? 0),
    lastPurchasePrice: Number(i.lastPurchasePrice ?? 0),
    location: String(i.location ?? "Main Store"),
    supplier: String(i.supplier ?? ""),
    vehicleCompatibility: String(i.vehicleCompatibility ?? ""),
    status: (i.status as InventoryItem["status"]) || "In Stock",
  };
}

export function mapInventoryMovement(m: Record<string, unknown>): InventoryMovement {
  return {
    id: String(m.id ?? ""),
    itemId: String(m.itemId ?? ""),
    itemName: String(m.itemName ?? ""),
    sku: String(m.sku ?? ""),
    kind: (m.kind as InventoryMovement["kind"]) || "Adjustment",
    quantity: Number(m.quantity ?? 0),
    unitCost: m.unitCost == null ? null : Number(m.unitCost),
    value: m.value == null ? null : Number(m.value),
    vendor: String(m.vendor ?? ""),
    reference: String(m.reference ?? ""),
    truckReg: String(m.truckReg ?? ""),
    note: String(m.note ?? ""),
    actedBy: String(m.actedBy ?? ""),
    actedAt: String(m.actedAt ?? m.createdAt ?? ""),
  };
}

export function mapInventoryRequisition(r: Record<string, unknown>): InventoryRequisition {
  return {
    id: String(r.id ?? ""),
    workOrder: String(r.workOrder ?? ""),
    truckReg: String(r.truckReg ?? ""),
    mechanic: String(r.mechanic ?? ""),
    part: String(r.part ?? ""),
    itemId: String(r.itemId ?? ""),
    itemSku: r.itemSku == null ? null : String(r.itemSku),
    quantity: Number(r.quantity ?? 0),
    unitCost: Number(r.unitCost ?? 0),
    reason: String(r.reason ?? ""),
    decisionNote: String(r.decisionNote ?? ""),
    requestGroup: String(r.requestGroup ?? ""),
    description: String(r.description ?? ""),
    targetType: String(r.targetType ?? ""),
    reviewedBy: String(r.reviewedBy ?? ""),
    reviewedAt: r.reviewedAt ? String(r.reviewedAt) : null,
    tmApprovedBy: String(r.tmApprovedBy ?? ""),
    tmApprovedAt: r.tmApprovedAt ? String(r.tmApprovedAt) : null,
    status: (r.status as InventoryRequisition["status"]) || "Pending",
    date: String(r.date ?? r.createdAt ?? ""),
    handoffAt: r.handoffAt ? String(r.handoffAt) : null,
    pickedBy: r.pickedBy ? String(r.pickedBy) : null,
    signature: r.signature ? String(r.signature) : null,
    releasedQty: r.releasedQty == null ? null : Number(r.releasedQty),
    releasedValue: r.releasedValue == null ? null : Number(r.releasedValue),
    returnedQty: Number(r.returnedQty ?? 0),
    returnedValue: Number(r.returnedValue ?? 0),
    returnedBy: r.returnedBy ? String(r.returnedBy) : null,
    returnedAt: r.returnedAt ? String(r.returnedAt) : null,
    // Stamped by the API from the truck register, so a card never has to look
    // the cap up itself — and stays right when the register changes.
    capNumber: r.capNumber == null ? null : String(r.capNumber),
    truckLabel: r.truckLabel == null ? "" : String(r.truckLabel),
  };
}

export function mapProcurement(p: Record<string, unknown>): ProcurementRequest {
  return {
    id: String(p.id ?? ""),
    partName: String(p.partName ?? p.part ?? ""),
    quantity: Number(p.quantity ?? 0),
    linkedId: String(p.linkedId ?? p.truckReg ?? ""),
    status: (p.status as ProcurementRequest["status"]) || "Requested",
    date: String(p.date ?? p.createdAt ?? ""),
  };
}

export function mapFuel(f: Record<string, unknown>): FuelRequisition {
  return {
    id: String(f.id ?? ""),
    tripId: String(f.tripId ?? ""),
    truckReg: String(f.truckReg ?? ""),
    driverName: String(f.driverName ?? ""),
    requiredLitres: Number(f.requiredLitres ?? 0),
    approvedLitres: f.approvedLitres == null ? null : Number(f.approvedLitres),
    expectedConsumption: Number(f.expectedConsumption ?? 0),
    standardEfficiency: Number(f.standardEfficiency ?? 0),
    odometer: Number(f.odometer ?? 0),
    status: (f.status as FuelRequisition["status"]) || "Pending",
    date: String(f.date ?? f.createdAt ?? ""),
    cost: Number(f.cost ?? 0),
  };
}

export function mapNotification(n: Record<string, unknown>): Notification {
  return {
    id: String(n.id ?? ""),
    category: (n.category as Notification["category"]) || "System",
    title: String(n.title ?? ""),
    body: String(n.body ?? ""),
    time: String(n.time ?? "Just now"),
    read: Boolean(n.read),
    severity: (n.severity as Notification["severity"]) || "info",
    audience: (n.audience as string | null | undefined) ?? null,
  };
}

export function mapConversation(c: Record<string, unknown>): Conversation {
  return {
    id: String(c.id ?? ""),
    kind: (c.kind as Conversation["kind"]) || "direct",
    name: String(c.name ?? ""),
    subtitle: String(c.subtitle ?? ""),
    unread: Number(c.unread ?? 0),
    lastAt: String(c.lastAt ?? "now"),
    tripId: c.tripId ? String(c.tripId) : undefined,
    participants: Array.isArray(c.participants) ? c.participants.map(String) : [],
    messages: Array.isArray(c.messages) ? (c.messages as Conversation["messages"]) : [],
  };
}

export function mapTenant(t: Record<string, unknown>): PlatformTenant {
  return {
    id: String(t.id ?? ""),
    name: String(t.name ?? ""),
    domain: String(t.domain ?? ""),
    tenantSlug: t.tenantSlug ? String(t.tenantSlug) : undefined,
    logo: t.logo ? String(t.logo) : undefined,
    status: (t.status as PlatformTenant["status"]) || "Active",
    activeTrucks: Number(t.activeTrucks ?? 0),
    totalOrders: Number(t.totalOrders ?? 0),
    joinedAt: String(t.joinedAt ?? "").slice(0, 10),
  };
}

export async function liveListInventory(): Promise<InventoryItem[]> {
  return asList(await api.get("/inventory")).map(mapInventoryItem);
}
export async function liveCreateInventory(body: Record<string, unknown>): Promise<InventoryItem> {
  return mapInventoryItem(await api.post("/inventory", body));
}
export async function liveUpdateInventory(
  id: string,
  body: Record<string, unknown>,
): Promise<InventoryItem> {
  return mapInventoryItem(await api.patch(`/inventory/${id}`, body));
}
export async function liveListInventoryRequisitions(): Promise<InventoryRequisition[]> {
  return asList(await api.get("/inventory-requisitions")).map(mapInventoryRequisition);
}
export async function liveCreateInventoryRequisition(
  body: Record<string, unknown>,
): Promise<InventoryRequisition> {
  return mapInventoryRequisition(await api.post("/inventory-requisitions", body));
}
export async function liveReleaseInventory(
  itemId: string,
  qty: number,
  reqId: string,
): Promise<void> {
  await api.post(`/inventory/${itemId}/release`, { qty, reqId });
}
export async function liveUpdateInventoryRequisition(
  id: string,
  body: Record<string, unknown>,
): Promise<InventoryRequisition> {
  return mapInventoryRequisition(await api.patch(`/inventory-requisitions/${id}`, body));
}

export async function liveListProcurement(): Promise<ProcurementRequest[]> {
  return asList(await api.get("/procurement")).map(mapProcurement);
}
export async function liveCreateProcurement(
  body: Record<string, unknown>,
): Promise<ProcurementRequest> {
  return mapProcurement(await api.post("/procurement", body));
}
export async function liveUpdateProcurement(
  id: string,
  body: Record<string, unknown>,
): Promise<ProcurementRequest> {
  return mapProcurement(await api.patch(`/procurement/${id}`, body));
}

export async function liveListFuel(): Promise<FuelRequisition[]> {
  return asList(await api.get("/fuel")).map(mapFuel);
}
export async function liveCreateFuel(body: Record<string, unknown>): Promise<FuelRequisition> {
  return mapFuel(await api.post("/fuel", body));
}
export async function liveUpdateFuel(
  id: string,
  body: Record<string, unknown>,
): Promise<FuelRequisition> {
  return mapFuel(await api.patch(`/fuel/${id}`, body));
}

/*
 * THE FUEL DESK'S QUEUE — a different feature from the /fuel requisitions above.
 * A requisition is costed against a trip; a fuel request is one tank draw that
 * must reach the attendant at the pump (gate slip, mechanic, Transport Manager).
 */
export function mapFuelRequest(f: Record<string, unknown>): FuelRequest {
  const status = String(f.status ?? "Requested");
  return {
    id: String(f.id ?? ""),
    reference: String(f.reference ?? ""),
    fuelType: String(f.fuelType ?? "Diesel"),
    quantity: Number(f.quantity ?? 0),
    source: f.source === "Walk-In Sale" ? "Walk-In Sale" : "Internal Use",
    requestedBy: String(f.requestedBy ?? ""),
    requestedFor: f.requestedFor == null ? null : String(f.requestedFor),
    purpose: f.purpose == null ? null : String(f.purpose),
    plateNumber: f.plateNumber == null ? null : String(f.plateNumber),
    capNumber: f.capNumber == null ? null : String(f.capNumber),
    truckLabel: f.truckLabel == null ? null : String(f.truckLabel),
    seenBy: f.seenBy == null ? null : String(f.seenBy),
    seenAt: f.seenAt == null ? null : String(f.seenAt),
    note: f.note == null ? null : String(f.note),
    targetType: f.targetType == null ? null : String(f.targetType),
    reviewedBy: (f as any).reviewedBy == null ? null : String((f as any).reviewedBy),
    reviewedAt: (f as any).reviewedAt == null ? null : String((f as any).reviewedAt),
    status:
      status === "HOE Approved" ||
      status === "Authorized" ||
      status === "Dispensed" ||
      status === "Declined"
        ? status
        : "Requested",
    unit: String(f.unit ?? "litres"),
    unitPrice: Number(f.unitPrice ?? 0),
    amount: Number(f.amount ?? 0),
    createdAt: String(f.createdAt ?? ""),
    requestedByEmail: f.requestedByEmail == null ? null : String(f.requestedByEmail),
    buyerPhone: f.buyerPhone == null ? null : String(f.buyerPhone),
    authorizedBy: f.authorizedBy == null ? null : String(f.authorizedBy),
    authorizedAt: f.authorizedAt == null ? null : String(f.authorizedAt),
    dispensedBy: f.dispensedBy == null ? null : String(f.dispensedBy),
    dispensedAt: f.dispensedAt == null ? null : String(f.dispensedAt),
    declinedBy: f.declinedBy == null ? null : String(f.declinedBy),
    declinedAt: f.declinedAt == null ? null : String(f.declinedAt),
    declineReason: f.declineReason == null ? null : String(f.declineReason),
    paymentStatus: String(f.paymentStatus ?? "Unpaid"),
    // WHO RAISED IT SURVIVES THE MAPPING (20 Nov 2026). The desk API marks a
    // partner's own draw with `raisedByPartner` and uses it to route the row to
    // the Transport Manager; this mapper dropped the flag, so every partner
    // draw read as an Engineering one — "Awaiting HOE review", no Authorize
    // button — while the API had already told the screen it was the TM's.
    raisedByPartner: Boolean(f.raisedByPartner),
    updatedAt: String(f.updatedAt ?? ""),
  };
}

export type FuelRequestsResponse = {
  requests: FuelRequest[];
  counts: {
    requested: number;
    authorized: number;
    dispensed: number;
    declined: number;
    walkIn: number;
    internal: number;
  };
  tanks: Record<string, unknown>[];
  prices: Record<string, number>;
};

/** The desk's queue: ?status=Requested,Authorized · ?mine=1 · ?source=Walk-In Sale */
export async function liveListFuelRequests(query: string = ""): Promise<FuelRequestsResponse> {
  // Typed as the WIRE shape: the mapper is what turns the JSON into FuelRequest.
  const raw = (await api.get(`/fuel-requests${query}`)) as {
    requests?: Record<string, unknown>[];
    counts?: FuelRequestsResponse["counts"];
    tanks?: Record<string, unknown>[];
    prices?: Record<string, number>;
  };
  return {
    requests: (Array.isArray(raw?.requests) ? raw.requests : []).map(mapFuelRequest),
    counts: raw.counts ?? {
      requested: 0,
      authorized: 0,
      dispensed: 0,
      declined: 0,
      walkIn: 0,
      internal: 0,
    },
    tanks: Array.isArray(raw.tanks) ? raw.tanks : [],
    prices: raw.prices && typeof raw.prices === "object" ? raw.prices : {},
  };
}

/** Raise a tank draw. The backend answers 201 with the row and its FQ reference. */
export async function liveCreateFuelRequest(body: Record<string, unknown>): Promise<FuelRequest> {
  return mapFuelRequest(await api.post("/fuel-requests", body));
}
/**
 * The Transport Manager withdrawing one of his own raises. The server refuses
 * once the desk has dispensed it - history is corrected on the record, not by
 * a delete.
 */
export async function liveDeleteFuelRequest(id: string): Promise<void> {
  await api.delete(`/fuel-requests/${id}`);
}

export type FuelDesk = {
  /** Requested — raised, still waiting on the attendant's word. */
  waiting: FuelRequest[];
  /** Authorized — cleared to draw, not yet dispensed. */
  cleared: FuelRequest[];
  /** HOE validated — still waiting on the Transport Manager's word. */
  awaitingTm: FuelRequest[];
  /** Internal draws still with the Head of Engineering — not the desk's work. */
  withEngineering: FuelRequest[];
  today: FuelRequest[];
  recent: FuelRequest[];
  counts: {
    waiting: number;
    cleared: number;
    withEngineering: number;
    awaitingTm: number;
    dispensedToday: number;
    litresToday: number;
    salesToday: number;
    unpaid: number;
  };
  tanks: Record<string, unknown>[];
  prices: Record<string, number>;
  generatedAt: string;
};

/**
 * The diesel attendant's own screen in one call: what is waiting, what is
 * cleared and un-dispensed, what moved today, plus the tanks behind it.
 */
export async function liveListFuelDesk(): Promise<FuelDesk> {
  const raw = (await api.get("/fuel-requests/desk")) as {
    waiting?: Record<string, unknown>[];
    cleared?: Record<string, unknown>[];
    awaitingTm?: Record<string, unknown>[];
    withEngineering?: Record<string, unknown>[];
    today?: Record<string, unknown>[];
    recent?: Record<string, unknown>[];
    counts?: FuelDesk["counts"];
    tanks?: Record<string, unknown>[];
    prices?: Record<string, number>;
    generatedAt?: string;
  };
  const rows = (list?: Record<string, unknown>[]) =>
    (Array.isArray(list) ? list : []).map(mapFuelRequest);
  return {
    waiting: rows(raw.waiting),
    cleared: rows(raw.cleared),
    awaitingTm: rows(raw.awaitingTm),
    withEngineering: rows(raw.withEngineering),
    today: rows(raw.today),
    recent: rows(raw.recent),
    counts: raw.counts ?? {
      waiting: 0,
      cleared: 0,
      withEngineering: 0,
      awaitingTm: 0,
      dispensedToday: 0,
      litresToday: 0,
      salesToday: 0,
      unpaid: 0,
    },
    tanks: Array.isArray(raw.tanks) ? raw.tanks : [],
    prices: raw.prices && typeof raw.prices === "object" ? raw.prices : {},
    generatedAt: String(raw.generatedAt ?? ""),
  };
}

/**
 * Pour a desk request: the ONE call that moves the tank. The applied price per
 * litre is the tank's BLEND (weighted average of what went in), read
 * server-side and snapshotted onto the row — no client sends a price, and the
 * body below deliberately has no field for one. Optional quantity covers a
 * part-draw; payment rides along for walk-in sales.
 */
export async function liveDispenseFuelRequest(
  id: string,
  body?: {
    quantity?: number;
    paymentStatus?: "Paid" | "Unpaid" | "Credit";
    paymentRef?: string;
    note?: string;
  },
): Promise<FuelRequest> {
  const payload = Object.fromEntries(
    Object.entries(body ?? {}).filter(([, v]) => v !== undefined && v !== ""),
  );
  return mapFuelRequest(await api.post(`/fuel-requests/${id}/dispense`, payload));
}

/**
 * The raiser correcting his own draw before the pump pours it: quantity,
 * fuel, who it is for, purpose, plate, note. The server refuses once the
 * draw is dispensed. Passing status "Requested" with the fields sends a
 * declined draw back to the desk queue corrected.
 */
export async function liveUpdateFuelRequest(
  id: string,
  body: {
    status?: "Requested";
    fuelType?: string;
    quantity?: number;
    requestedFor?: string | null;
    purpose?: string | null;
    plateNumber?: string | null;
    note?: string | null;
  },
): Promise<FuelRequest> {
  return mapFuelRequest(await api.patch(`/fuel-requests/${id}`, body));
}

/** The desk's word on a draw: Authorize it, push it back, or Decline it. */
export async function liveSetFuelRequestStatus(
  id: string,
  status: "Requested" | "Authorized" | "Declined",
  reason?: string,
): Promise<FuelRequest> {
  return mapFuelRequest(
    await api.patch(`/fuel-requests/${id}`, reason ? { status, reason } : { status }),
  );
}

export type PartnerCompany = { company: string; accounts: number; source: string };

/** The Transport Manager's partner picker: every company the yard hauls for. */
export async function liveListPartnerCompanies(): Promise<PartnerCompany[]> {
  return asList(await api.get("/partners"))
    .map((p) => ({
      company: String(p.company ?? ""),
      accounts: Number(p.accounts ?? 0),
      source: String(p.source ?? ""),
    }))
    .filter((p) => p.company);
}

export async function liveListNotifications(opts?: {
  softAuth?: boolean;
}): Promise<Notification[]> {
  // The bell, the badge poller and the notifications page each read this list;
  // without a cap the route returned every notification ever raised — 3.9 MB on
  // the dashboard's first paint. The newest 200 is what those screens show.
  return asList(
    await api.get(
      "/notifications?limit=200",
      opts?.softAuth ? { softAuth: true } : undefined,
    ),
  ).map(mapNotification);
}
export async function liveMarkAllNotificationsRead(): Promise<void> {
  await api.post("/notifications/mark-all-read");
}
export async function liveToggleNotification(id: string, read: boolean): Promise<void> {
  await api.patch(`/notifications/${id}`, { read });
}

export async function liveListConversations(): Promise<Conversation[]> {
  return asList(await api.get("/conversations")).map(mapConversation);
}
export async function liveSendMessage(
  conversationId: string,
  body: string,
  author?: string,
  role?: string,
): Promise<void> {
  await api.post(`/conversations/${conversationId}/messages`, { body, author, role });
}
export async function liveMarkConversationRead(conversationId: string): Promise<void> {
  await api.patch(`/conversations/${conversationId}`, { unread: 0 });
}

export async function liveListTenants(): Promise<PlatformTenant[]> {
  return asList(await api.get("/tenants")).map(mapTenant);
}
export async function liveGetTenantBySlug(slug: string): Promise<PlatformTenant | null> {
  try {
    return mapTenant((await api.get(`/tenants/slug/${slug}`)) as Record<string, unknown>);
  } catch (err) {
    const status =
      err && typeof err === "object" && "status" in err
        ? Number((err as { status: number }).status)
        : 0;
    if (status === 404) return null;
    throw err;
  }
}
export async function liveCreateTenant(
  name: string,
  domain: string,
  logo?: string,
): Promise<PlatformTenant> {
  return mapTenant(
    await api.post("/tenants", { name, domain, tenantSlug: domain, logo, status: "Active" }),
  );
}
export async function liveUpdateTenant(
  id: string,
  updates: Partial<PlatformTenant>,
): Promise<PlatformTenant> {
  return mapTenant(await api.patch(`/tenants/${id}`, updates));
}
export async function liveDeleteTenant(id: string): Promise<void> {
  await api.delete(`/tenants/${id}`);
}

export async function liveListUsers(): Promise<User[]> {
  return asList(await api.get("/users")).map((u) =>
    normalizeUser(u as unknown as User & { role?: string; roles?: string[] }),
  );
}
export async function liveCreateUser(body: Record<string, unknown>): Promise<User> {
  return normalizeUser(await api.post("/users", body));
}
export async function liveUpdateUser(id: string, body: Record<string, unknown>): Promise<User> {
  return normalizeUser(await api.patch(`/users/${id}`, body));
}
export async function liveDeleteUser(id: string): Promise<void> {
  await api.delete(`/users/${id}`);
}
export async function liveListAudit(): Promise<AuditLog[]> {
  return asList(await api.get("/audit")).map((a) => ({
    id: String(a.id ?? ""),
    timestamp: String(a.timestamp ?? ""),
    user: String(a.user ?? ""),
    module: String(a.module ?? ""),
    action: String(a.action ?? ""),
    record: String(a.record ?? ""),
    device: String(a.device ?? "Web"),
    ip: String(a.ip ?? "—"),
  }));
}
export async function liveListLoginReports(): Promise<LoginReport[]> {
  return asList(await api.get("/login-reports")).map((r) => ({
    id: String(r.id ?? ""),
    userId: String(r.userId ?? ""),
    name: String(r.name ?? ""),
    role: String(r.role ?? ""),
    timestamp: String(r.timestamp ?? ""),
    device: String(r.device ?? "Web"),
    ip: String(r.ip ?? "—"),
    status: (r.status as LoginReport["status"]) || "Success",
  }));
}

export function applyLoginSession(token: string, user: User & { roles?: string[]; role?: string }) {
  const normalized = normalizeUser(user);
  setToken(token);
  setStoredUser(normalized);
  if (typeof window === "undefined") return;
  localStorage.setItem("fleetopsx_user_id", normalized.id);
  localStorage.setItem("fleetopsx_roles", JSON.stringify(normalized.roles));
}

export function logoutLive() {
  clearSession();
}

export { allowMockFallback };
