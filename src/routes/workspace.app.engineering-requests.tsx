import { createFileRoute } from "@tanstack/react-router";
import { ArrowLeft, ChevronLeft, ChevronRight, Download, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import {
  GroundingDialog,
  InspectionDialog,
  InspectionReportCard,
  MaintenanceCompleteDialog,
  type CheckAsset,
} from "@/components/fleetopsx/eng-checkup";
import { MaintenanceLog } from "@/components/fleetopsx/eng-maintenance-log";
import {
  EditRequestDialog,
  GroupReviewDialog,
  PartsRequestDialog,
  LubricantRequestDialog,
} from "@/components/fleetopsx/eng-requests";
import { ExportMenu } from "@/components/fleetopsx/export-menu";
import {
  DecisionButtons,
  FuelDrawCard,
  FuelReviewDialog,
  engineeringDraws,
  printRequestSlip,
  qtyChipLabel,
} from "@/components/fleetopsx/fuel-draws";
import {
  authService,
  engineeringService,
  fleetService,
  formatNairaFull,
  inventoryService,
  lubricantService,
} from "@/lib/fleetopsx/services";
import { liveListFuelRequests, liveSetFuelRequestStatus } from "@/lib/fleetopsx/live-api";
import {
  hoeReviewableFuel,
  fuelBadge,
  groupRequisitions,
  tmAuthorizableFuel,
  type RequestGroup,
} from "@/lib/fleetopsx/request-status";
import { REQUEST_AUTHORIZE_ROLES,
  indexWorkOrdersByTruck,
  // ONE RULE FOR WHO AUTHORIZES — shared with the API's canAuthorizeRequest.
  rolesCanAuthorizeRequests,
  // ONE RULE FOR WHO REVIEWS — shared with the API's isEngineeringReviewer.
  rolesCanReviewEngineering,
  rolesCanInspectTrucks,
  rolesCanRaiseRequests,
  rolesCanWorkOnTrucks,
  truckLabel,
  truckRefLabel,
} from "@/lib/fleetopsx/engineering-helpers";
import type {
  FuelRequest,
  InventoryItem,
  InventoryRequisition,
  TruckHead,
  TruckTail,
  WorkOrder,
} from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";
import { formatDateLines, formatTableDate } from "@/lib/fleetopsx/display-dates";

/**
 * WHEN IT HAPPENED, BESIDE WHO DID IT (owner word, 25 Nov 2026: "Requested by
 * and Approved by can you include the date and time by the side of the name").
 *
 * A name alone cannot answer the only two questions a queue asks — how long has
 * this been sitting, and when was it signed off. The stamp follows its name and
 * stays quiet when the record carries no time: " · 24 Nov 2026 14:32", or "".
 */
const stampBeside = (value?: string | null) => {
  if (!value) return "";
  const day = formatTableDate(value);
  if (day === "\u2014") return "";
  return ` \u00b7 ${day} ${formatDateLines(value).time}`;
};
import { ReturnedNote } from "@/components/fleetopsx/returned-note";

/**
 * THE ENGINEERING PAGE — ONE BOARD, THE MERGED HUB.
 *
 * Previously this lived as three places: the old Work Orders page
 * (/engineering), the Maintenance Hub (/engineering-hub) and this
 * Authorization page. They were the same department seen from three doors, so
 * they are one page now: Requests first (the authorization the design prints),
 * then the hub's own sections — Check-up Queue, Maintenance Queue,
 * Maintenance Log — as in-page sections, and the report behind its own toggle.
 */
export const Route = createFileRoute("/workspace/app/engineering-requests")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const roles = authService.getRoles();
    if (
      !roles.some((r: string) =>
        [
          "Transport Manager",
          "Platform Admin",
          "Engineering",
          "Engineering & Maintenance",
          "Engineering and Maintenance",
          "Head of Engineering",
          "Engineering Manager",
        ].includes(r),
      )
    ) {
      window.location.assign("/workspace/app/unauthorized");
    }
  },
  component: EngineeringRequestsPage,
});

type Section = "requests" | "checkup" | "queue" | "log";

const tailLabel = (t: TruckTail) => (t.registration ? `${t.number} (${t.registration})` : t.number);

const assetOfHead = (h: TruckHead): CheckAsset => ({
  id: h.id,
  kind: "head",
  label: truckLabel(h),
  reg: h.registration,
});
const assetOfTail = (t: TruckTail): CheckAsset => ({
  id: t.id,
  kind: "tail",
  label: tailLabel(t),
  reg: t.registration || t.number,
});

function toCsv(rows: string[][]) {
  return rows
    .map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(","))
    .join("\n");
}

function downloadCsv(name: string, rows: string[][]) {
  const blob = new Blob([toCsv(rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function EngineeringRequestsPage() {
  const [reportView, setReportView] = useState(false);
  const [loading, setLoading] = useState(true);
  const [heads, setHeads] = useState<TruckHead[]>([]);
  const [tails, setTails] = useState<TruckTail[]>([]);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [requisitions, setRequisitions] = useState<InventoryRequisition[]>([]);
  const [fuel, setFuel] = useState<FuelRequest[]>([]);
  const [orders, setOrders] = useState<WorkOrder[]>([]);
  /** Bulk-tank standing levels, keyed "Diesel" | "Gas" — the lubricant rows' stock figure. */
  const [lubStock, setLubStock] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  /** The tank draw open in the review dialog — the HOE's only way to decide one. */
  const [reviewFuel, setReviewFuel] = useState<FuelRequest | null>(null);
  /** The line currently being received by the workshop (one at a time). */
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [partsForm, setPartsForm] = useState(false);
  const [lubeForm, setLubeForm] = useState(false);

  // The merged hub's own state: which section shows, the asset under inspection,
  // completion and the log rows.
  const [section, setSection] = useState<Section>("requests");
  const [assetQuery, setAssetQuery] = useState("");
  const [hoeReviewing, setHoeReviewing] = useState<RequestGroup | null>(null);
  /** The request the Transport Manager is correcting before he authorizes it. */
  const [editingGroup, setEditingGroup] = useState<RequestGroup | null>(null);
  const [inspecting, setInspecting] = useState<CheckAsset | null>(null);
  /** The truck whose expected resolution the Head of Engineering is setting. */
  const [grounding, setGrounding] = useState<CheckAsset | null>(null);
  const [groundingBusy, setGroundingBusy] = useState(false);
  const [completing, setCompleting] = useState<CheckAsset | null>(null);
  /** Opened from the Transport Manager's override, not the workshop's sign-off. */
  const [overriding, setOverriding] = useState<CheckAsset | null>(null);
  const [completingBusy, setCompletingBusy] = useState(false);

  const me = authService.getCurrentUser()?.name || "Transport Manager";
  // The authorizing desk, from the shared rule — not a list retyped here.
  const canTM = rolesCanAuthorizeRequests();
  // Inspecting a returning truck is the workshop's work, not oversight's: the
  // Transport Manager reads the verdict, he does not walk the yard.
  const canInspect = rolesCanInspectTrucks();
  // Raising is the workshop's job; the HOE seat only decides what arrives.
  const canRaise = rolesCanRaiseRequests();
  // The HOE approval desk belongs to the Engineering Manager's account. The
  // workshop role keeps its raise/inspect work; the Platform Admin reads the
  // whole department as supervisor, so it decides everywhere.
  // ENGINEERING REVIEWS WHAT ENGINEERING RAISED (owner word, 17 Nov 2026).
  // The Transport Manager was included here, so his own board offered the
  // department's "Review Request" — one hand clearing the ask and authorising
  // it. He keeps the authorization; the review stays with the Head of
  // Engineering, and his cards show the grey Authorize until that clears.
  const canHoe = rolesCanReviewEngineering();
  /**
   * TWO SIDES, TWO CONTROLS. The department closes the repair; the Transport
   * Manager releases the truck. Neither desk does the other's act — the same
   * record simply carries both facts. `canSignOff` is the same management seat
   * that reviews: the department's managers, plus the platform owner.
   */
  const canSignOff = canHoe;
  const canOverride = canTM;
  /**
   * TWO CONTROLS ON THE SAME RECORD — one per side of the business.
   *
   * The department signs the REPAIR off and hands the truck over; that is
   * maintenance's own work and it never puts a vehicle back on the road by
   * itself. The Transport Manager releases the TRUCK — availability is fleet
   * management's call. Same truck, same job, two different decisions; the one
   * is not a copy of the other.
   */
  const heldSeats = authService.getRoles();
  const canFinishRepair = heldSeats.some((r: string) =>
    [
      "Engineering",
      "Engineering & Maintenance",
      "Engineering and Maintenance",
      "Head of Engineering",
      "Engineering Manager",
      "Platform Admin",
    ].includes(r),
  );
  /**
   * The Head of Engineering runs the workshop: he reads every truck standing in
   * it, sets how long it will take, and may hand it back to the road himself.
   * The Transport Manager keeps the same seat, so both can release.
   */
  const isHeadOfEngineering = heldSeats.some((r: string) => r === "Head of Engineering");
  const canRelease = heldSeats.some(
    (r: string) => REQUEST_AUTHORIZE_ROLES.includes(r) || r === "Head of Engineering",
  );
  /** The one action on a grounded truck: free it. Both desks press the same word. */
  const canMakeAvailable = canRelease || canFinishRepair;
  /**
   * WHO SIGNS FOR A PART.
   *
   * Receiving is the workshop's own signature — the hands that will fit the
   * part. The Transport Manager reads the store's handover and releases the
   * truck; he does not acknowledge stock on the department's behalf (owner
   * word, 20 Nov 2026: "he is not suppose to receive items"). Same list the
   * API's receive route admits, so the button and the server agree.
   */
  const canReceive = rolesCanWorkOnTrucks();

  const refresh = useCallback(async () => {
    const [headsRows, tailsRows, store, reqs, wos, overview] = await Promise.all([
      fleetService.listHeads().catch(() => [] as TruckHead[]),
      fleetService.listTails().catch(() => [] as TruckTail[]),
      inventoryService.list().catch(() => [] as InventoryItem[]),
      inventoryService.requisitions().catch(() => [] as InventoryRequisition[]),
      engineeringService.listWorkOrders().catch(() => [] as WorkOrder[]),
      lubricantService.overview().catch(() => null),
    ]);
    let fuelRows: FuelRequest[] = [];
    try {
      fuelRows = (await liveListFuelRequests("")).requests;
    } catch {
      fuelRows = [];
    }
    setHeads(headsRows);
    setTails(tailsRows);
    setItems(store);
    setRequisitions(reqs);
    setFuel(fuelRows);
    setOrders(wos);
    setLubStock(
      Object.fromEntries((overview?.stocks ?? []).map((s) => [String(s.fuelType), s.quantity])),
    );
  }, []);

  useEffect(() => {
    void refresh()
      .catch(() => toast.error("Failed to load the requests"))
      .finally(() => setLoading(false));
  }, [refresh]);

  /**
   * KEEP THE BOARD HONEST.
   *
   * This page used to read its queues once, when the tab opened, and never
   * again. The notification bell polls every 10 seconds, so a parts request
   * raised at 13:53 showed up as an alert while this desk — opened earlier in
   * the morning — still printed "HOE Review (0)" and "0" over an empty list.
   * Read as a lost notification; it was a frozen page. Re-read quietly every
   * 20 seconds and the moment the reader comes back to the tab, so the counts
   * here and the alert that sent them can never disagree for long.
   */
  useEffect(() => {
    // The 20-second tick only burns a request while the page is actually on
    // screen; coming back to the tab or the window always re-reads, because
    // that is the moment the reader is looking at the counts again.
    const quiet = () => {
      if (document.visibilityState !== "visible") return;
      void refresh().catch(() => {});
    };
    const onReturn = () => void refresh().catch(() => {});
    const id = window.setInterval(quiet, 20_000);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [refresh]);

  /** The store shelf lookup the lubricant tab uses to name its oil lines. */
  const itemById = useCallback((id: string) => items.find((i) => i.id === id), [items]);
  /** Oil-shelf lines (Motor Oil draws) — the requisitions that belong on the
   *  Lubricant tab rather than the Parts one. */
  const isOilItem = useCallback(
    (i?: InventoryItem) =>
      !!i &&
      (/^(oil|grs|grease|lub|lube|hyd|coolant|atf|ep2|2t|4t|sae)/i.test(i.sku) ||
        /lubricant|grease|coolant|hydraulic|engine oil|gear oil|transmission oil|brake oil/i.test(
          `${i.category} ${i.name}`,
        )),
    [],
  );

  const groups = useMemo(() => groupRequisitions(requisitions), [requisitions]);
  /**
   * THE TANK DRAWS STILL IN THE LOOP — not only the workshop's. A draw the
   * store raises for diesel and a draw a PARTNER raises in their own portal
   * reach the same word (the Transport Manager's) and the same desk, so they
   * belong on the same board as the engineering ones.
   */
  const engFuel = useMemo(
    // THE ONE RULE (shared with the other engineering board): a draw leaves the
    // moment it is authorized, and one waiting on Engineering is not the TM's
    // yet. Only the two stages that still need a word are listed.
    () => engineeringDraws(fuel, canHoe),
    [fuel, canHoe],
  );


  /** The Figma queue: only the group the TM authorises — with a real target. */  /**
   * ONE BOARD, BOTH DESKS.
   *
   * The Head of Engineering's queue used to be a tab of its own, which meant the
   * same request appeared twice in two vocabularies and the desk that had to act
   * on it depended on which tab you happened to open. His pending requests now
   * ride the same Requests board — greyed for the Transport Manager, actionable
   * for him — so a request is on one board from the workshop to the store.
   */
  const pendingParts = useMemo(
    () =>
      groups.filter(
        (g) =>
          g.stage === "Awaiting Admin Approval" ||
          // A request waiting on the Head of Engineering is still on the
          // workshop's board: the floor that raised it tracks it, and only that
          // floor may correct or withdraw it before it is decided.
          g.stage === "Awaiting HOE Review" ||
          g.lines.some((l) => l.status === "Pending"),
      ),
    [groups],
  );
  const pendingLube = useMemo(
    () => engFuel.filter((f) => f.status === "HOE Approved" || f.status === "Requested"),
    [engFuel],
  );

  /** What the authorization board holds per tab: oil requisitions ride the
   *  Lubricant tab next to the tank draws; everything else on Parts. */
  const oilGroup = useCallback(
    (g: RequestGroup) => g.lines.length > 0 && g.lines.every((l) => isOilItem(itemById(l.itemId))),
    [isOilItem, itemById],
  );
  /**
   * ONLY THE OIL ASKS STILL IN FLIGHT (owner word, 17 Nov 2026: "after approval
   * this does not go out"). This used to be every oil group the store had ever
   * handled — released ones included — so a request the store had already
   * issued sat on the approval board wearing a live green Authorize button, and
   * pressing it changed nothing because the ticket was closed. Same rule as the
   * Parts tab: the board carries queued asks, not history.
   */
  const boardLubeGroups = useMemo(
    () => pendingParts.filter(oilGroup),
    [pendingParts, oilGroup],
  );
  const boardParts = useMemo(
    () => pendingParts.filter((g) => !oilGroup(g)),
    [pendingParts, oilGroup],
  );

  const stockOf = (part: string) => {
    const hit = items.find((i) => i.name.trim().toLowerCase() === part.trim().toLowerCase());
    return hit ? hit.stock : null;
  };

  /* ------------------------------------------------ the two decisions */

  const rejectGroup = async (key: string, lines: InventoryRequisition[]) => {
    const note = (
      window.prompt(`Why is request ${key} rejected? Attached to the record.`) ?? ""
    ).trim();
    if (!note) return;
    setBusyId(key);
    try {
      for (const l of lines) await inventoryService.rejectRequisition(l.id, note);
      toast.success(`${key} rejected.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The rejection was not saved.");
    } finally {
      setBusyId(null);
    }
  };

  const approveGroup = async (key: string, lines: InventoryRequisition[]) => {
    setBusyId(key);
    try {
      for (const l of lines) {
        await inventoryService.approveRequisition({
          id: l.id,
          itemId: l.itemId,
          quantity: l.quantity,
        });
      }
      toast.success(`${key} authorized — handed to the store floor.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The authorization was not saved.");
    } finally {
      setBusyId(null);
    }
  };

  /**
   * @param reason the review dialog's typed decline reason. A decline from
   *   anywhere else still asks for one — no draw is closed without a why.
   */
  const decideFuel = async (r: FuelRequest, approve: boolean, hoe: boolean, reason?: string) => {
    setBusyId(r.id);
    try {
      if (hoe) {
        const why = approve
          ? ""
          : (reason ?? window.prompt(`Why is ${r.reference} declined? Attached to the record.`) ?? "").trim();
        if (!approve && !why) {
          setBusyId(null);
          return false;
        }
        await inventoryService.hoeReviewFuelRequest(r.id, approve, why);
        toast.success(
          approve ? `${r.reference} validated — sent to the TM desk.` : `${r.reference} declined.`,
        );
      } else {
        await liveSetFuelRequestStatus(r.id, approve ? "Authorized" : "Declined");
        toast.success(
          approve
            ? `${r.reference} authorized — the desk can dispense it.`
            : `${r.reference} declined.`,
        );
      }
      /*
       * THE BOARD CATCHES UP BEHIND THE DIALOG (18 Nov 2026).
       *
       * This used to `await refresh()` — eight endpoints, one of them serialised
       * after the rest — BEFORE the caller was allowed to close the review
       * dialog. The server had already recorded the decision, yet the modal sat
       * on "Validating…" for the whole re-read; worse, if that re-read failed
       * this returned false, so the dialog stayed open and the toast said the
       * decision was not saved when it had been. Close on the server's answer,
       * let the board re-read behind it.
       */
      void refresh().catch(() => {});
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The decision was not saved.");
      return false;
    } finally {
      setBusyId(null);
    }
  };

  /* -------------------------------------------------- hub derived state */

  const { open } = useMemo(() => indexWorkOrdersByTruck(orders), [orders]);

  /** Hub assets, check-up and maintenance queues, keyed the way the hub does. */
  const checkupAssets = useMemo(
    (): CheckAsset[] => [
      ...heads.filter((h) => h.status === "Check Up").map(assetOfHead),
      ...tails.filter((t) => t.status === "Check Up").map(assetOfTail),
    ],
    [heads, tails],
  );
  const maintAssets = useMemo(
    (): CheckAsset[] => [
      ...heads.filter((h) => h.status === "Maintenance").map(assetOfHead),
      ...tails.filter((t) => t.status === "Maintenance").map(assetOfTail),
    ],
    [heads, tails],
  );
  const completedJobs = useMemo(
    () =>
      [...orders]
        .filter((o) => o.status === "Completed" || o.status === "Cancelled")
        .sort((a, b) =>
          String(b.completedAt || b.reportedAt).localeCompare(
            String(a.completedAt || a.reportedAt),
          ),
        ),
    [orders],
  );

  const filterAssets = (list: CheckAsset[]): CheckAsset[] => {
    const q = assetQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((a) => `${a.label} ${a.reg}`.toLowerCase().includes(q));
  };

  const openFor = (a: CheckAsset) => {
    const probe = { registration: a.reg } as TruckHead;
    const direct = Array.from(open.values()).find((o) => o.truckReg === a.reg);
    return direct ?? null;
  };

  /**
   * THE TWO COLUMNS THE TRANSPORT MANAGER READS ON A GROUNDED TRUCK.
   *
   * What is wrong with it, and when it is back. Engineering commits both on the
   * asset, because most trucks in the yard have no work order raised yet; when
   * one does, its defect and its own estimate stand in.
   */
  const groundingOf = (a: CheckAsset) => {
    const row =
      a.kind === "head" ? heads.find((h) => h.id === a.id) : tails.find((t) => t.id === a.id);
    const job = openFor(a);
    return {
      reason: row?.holdReason?.trim() || job?.defect?.trim() || "",
      expectedReadyAt: row?.expectedReadyAt || job?.estimatedReadyAt || "",
    };
  };

  /** `18 Nov 2026` — the promise, in the day the yard works in. */
  const etaLabel = (value: string) => {
    if (!value) return "";
    const when = new Date(value);
    if (Number.isNaN(when.getTime())) return value.slice(0, 10);
    return when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  };

  /** The two columns, plus the Head of Engineering's own control over them. */
  const groundingLines = (a: CheckAsset) => {
    const { reason, expectedReadyAt } = groundingOf(a);
    return (
      <div className="mt-1.5">
        <p className="text-[12px] text-[#5C6470]">
          Reason:{" "}
          <span className="font-medium text-[#1B2432]">{reason || "No fault logged yet"}</span>
        </p>
        <p className="text-[12px] text-[#5C6470]">
          Expected resolution:{" "}
          {expectedReadyAt ? (
            <span className="font-medium text-[#1B2432]">{etaLabel(expectedReadyAt)}</span>
          ) : (
            <span className="font-medium text-[#B26A00]">No date set</span>
          )}
        </p>
        {canSignOff ? (
          <button
            type="button"
            onClick={() => setGrounding(a)}
            className="mt-1 text-[12px] font-medium text-[#2F6BD8] underline"
          >
            {expectedReadyAt ? "Change the expected resolution" : "Set expected resolution"}
          </button>
        ) : null}
      </div>
    );
  };

  const saveGrounding = async (asset: CheckAsset, reason: string, when: string) => {
    setGroundingBusy(true);
    try {
      await fleetService.setGrounding({
        kind: asset.kind,
        id: asset.id,
        reason,
        expectedReadyAt: when ? new Date(`${when}T12:00:00`).toISOString() : null,
      });
      toast.success(`${asset.label} — reason and expected resolution saved.`);
      setGrounding(null);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The expected resolution was not saved.");
    } finally {
      setGroundingBusy(false);
    }
  };

  /**
   * repair  — the department: work done, job closed, repair history written.
   * release — the Transport Manager: truck back to Available (repair must be closed).
   * override— the Transport Manager releasing ahead of parts, with a reason.
   */
  const completeRepairs = async (
    asset: CheckAsset,
    notes: string,
    mode: "repair" | "release" | "override" = "repair",
    details?: { odometer: string; diagnosis: string; actionTaken: string },
  ) => {
    setCompletingBusy(true);
    try {
      const job = openFor(asset);
      if (mode === "release") {
        if (job) {
          toast.error(`${asset.label}: the workshop has not marked the repair complete yet.`);
          setCompleting(null);
          return;
        }
        if (asset.kind === "head")
          await fleetService.updateHeadStatus(asset.id, "Available", asset.label);
        else await fleetService.updateTailStatus(asset.id, "Available", asset.label);
        toast.success(`${asset.label} is Available — released to the road.`);
        setCompleting(null);
        await refresh();
        return;
      }
      const override = mode === "override";
      // The job closes FIRST: the server refuses a completion while parts are
      // still in the chain, and a refusal after the truck was already freed
      // would leave the yard on the road with the desk still thinking it is
      // grounded.
      if (job && job.status !== "Completed") {
        if (!override) {
          // The record the log prints, written on the way to closing the job:
          // mileage, what the mechanic found, and what he did about it.
          const patch: Record<string, unknown> = {};
          if (notes) patch.notes = notes;
          const odo = Math.trunc(Number(details?.odometer));
          if (Number.isFinite(odo) && odo > 0) patch.odometer = odo;
          if (details?.diagnosis?.trim()) patch.diagnosis = details.diagnosis.trim();
          if (details?.actionTaken?.trim()) patch.actionTaken = details.actionTaken.trim();
          if (Object.keys(patch).length)
            await engineeringService.updateWorkOrder(job.id, patch).catch(() => null);
        }
        await engineeringService.complete(
          job.id,
          undefined,
          undefined,
          override ? { reason: notes } : undefined,
        );
      } else if (!job) {
        // NO JOB, NO HISTORY. Most of the yard is grounded without a work order
        // ever being raised, and a repair that closes nothing would vanish from
        // the maintenance log the moment the truck drove out — which is exactly
        // the hole the Transport Manager was looking at. Signing a truck off
        // therefore WRITES the repair it just closed: what was wrong (the
        // reason Engineering committed), what was done (the sign-off notes),
        // who signed it and when. One row per repair, always.
        const { reason } = groundingOf(asset);
        await engineeringService
          .createWorkOrder({
            truckReg: asset.reg,
            defect: reason || "Repair completed — no fault was logged on the job",
            category: "General",
            priority: "Medium",
            status: "Completed",
            completedAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            notes: notes || (override ? "Released with parts outstanding." : ""),
            reportedBy: me,
            inspectedBy: me,
            severity: "",
            mechanic: "",
            ...(Number(details?.odometer) > 0
              ? { odometer: Math.trunc(Number(details?.odometer)) }
              : {}),
            ...(details?.diagnosis?.trim() ? { diagnosis: details.diagnosis.trim() } : {}),
            ...(details?.actionTaken?.trim() ? { actionTaken: details.actionTaken.trim() } : {}),
          } as any)
          .catch(() => null);
      }
      // THE HANDSHAKE. The department's act stops at "the repair is finished";
      // the truck stays under maintenance until the Transport Manager releases
      // it. Writing Available here was maintenance doing the fleet desk's job.
      if (override) {
        if (asset.kind === "head")
          await fleetService.updateHeadStatus(asset.id, "Available", asset.label);
        else await fleetService.updateTailStatus(asset.id, "Available", asset.label);
        toast.success(`${asset.label} made available — parts deferred, workshop notified.`);
      } else {
        toast.success(
          `${asset.label}: repair marked complete — the Transport Manager releases the truck.`,
        );
      }
      setCompleting(null);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not complete the repair.");
    } finally {
      setCompletingBusy(false);
    }
  };

  /**
   * THE WORKSHOP'S RECEIPT.
   *
   * The store's handover leaves a line "Released" — stock gone, a signature on
   * the ticket. That is the store's word, not proof the part reached the truck.
   * Receiving is engineering's own word, recorded by name and time, and the
   * truck is not signed off as ready until every line it waits on is in hand.
   */
  const receivePart = async (row: InventoryRequisition) => {
    setReceivingId(row.id);
    try {
      await inventoryService.receiveRequisition(row.id);
      toast.success(`${row.part} received — written to the workshop's record.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The receipt was not saved.");
    } finally {
      setReceivingId(null);
    }
  };

  /* -------------------------------------------------- maintenance report */

  if (loading) {
    return (
      <div className="min-h-[60vh] bg-[#F1F2F4] p-[30px]">
        <FigmaLoadingState label="Loading engineering page…" />
      </div>
    );
  }

  if (reportView) {
    return (
      <>
        <div className="flex w-full items-center gap-3 bg-[#F1F2F4] px-4 pt-4 md:px-[30px]">
          <button
            type="button"
            onClick={() => setReportView(false)}
            className="grid size-9 place-items-center rounded-full text-[#1B2432] hover:bg-[#E4E6EA]"
            aria-label="Back to authorization"
          >
            <ArrowLeft className="size-5" />
          </button>
        </div>
        <MaintenanceReportView heads={heads} tails={tails} requisitions={requisitions} />
      </>
    );
  }

  /* ============================ authorization board ============================ */
  /** PARTS / LUBRICANT AUTHORIZATION (the design's first screen) — as its own
   *  JSX block so the section nav can show it first. */
  const authorizationBoard = (
    <EngineeringRequestsBoard
      boardParts={boardParts}
      boardLubeGroups={boardLubeGroups}
      engineFuel={engFuel}
      onReviewFuel={setReviewFuel}
      items={items}
      heads={heads}
      busyId={busyId}
      onRejectGroup={rejectGroup}
      onApproveGroup={approveGroup}
      /**
       * WHO MAY OPEN A REQUEST FOR CORRECTION.
       *
       * The workshop corrects the ask it wrote (a wrong part, count or truck);
       * the authorizing desk corrects any ticket rather than bouncing it back to
       * the floor. The dialog also carries the withdrawal, so the same rule
       * covers "raised in error — delete it".
       */
      onEditGroup={
        canTM || canHoe
          ? (g) => setEditingGroup(g)
          : rolesCanRaiseRequests()
              ? (g) => {
                  if (g.requestedBy && me && g.requestedBy !== me) {
                    toast.error(
                      `${g.key} was raised by ${g.requestedBy} — only they can change or delete it.`,
                    );
                    return;
                  }
                  setEditingGroup(g);
                }
              : undefined
      }
      // The Head of Engineering reviews the request where it sits on the board,
      // not on a tab of its own.
      onReviewGroup={canHoe ? (g) => setHoeReviewing(g) : undefined}
      canReviewHoe={canHoe}
      // THE AUTHORIZING DESK IS THE TRANSPORT MANAGER'S. Maintenance raises a
      // request and tracks it; it does not sign its own ask. Without this the
      // workshop and the HOE seat both saw a green "Authorize Part Approval"
      // on their own request.
      canAuthorize={canTM}
      onDecideFuel={decideFuel}
      stockOf={stockOf}
      itemById={itemById}
      lubTankStock={lubStock}
    />
  );


  /* ================================ hub sections ============================== */
  // Only the section on screen is built. Every hub section used to be built on
  // EVERY render — 33 maintenance cards, their part lookups and the whole repair
  // log — so opening a dialog (one state change) paid for all of them first.
  const hubCheckup =
    section !== "checkup" || isHeadOfEngineering ? null : (
    <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-[16px] font-semibold text-[#1B2432]">
            Check-up Queue
            <span className="grid h-6 min-w-6 place-items-center rounded-[10px] bg-[#ED351D] px-1.5 text-[12px] text-white">
              {checkupAssets.length}
            </span>
          </p>
          <p className="text-[12.5px] text-[#8E95A1]">Returning fleet awaiting evaluation</p>
        </div>
        <label className="flex h-9 items-center gap-2 rounded border border-[#E2E5E9] px-2.5 text-[13px] text-[#5C6470]">
          <Search className="size-4" />
          <input
            value={assetQuery}
            onChange={(e) => setAssetQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search check-up queue"
            className="w-36 bg-transparent outline-none placeholder:text-[#8E95A1]"
          />
        </label>
      </div>
      {filterAssets(checkupAssets).length === 0 ? (
        <FigmaEmptyState title="Queue is clear" body="Returned trucks land here for inspection." />
      ) : (
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filterAssets(checkupAssets).map((a) => (
            <div
              key={a.kind + a.id}
              className="flex items-center justify-between gap-3 rounded-[8px] border border-[#E2E5E9] px-4 py-3"
            >
              <div className="min-w-0">
                <p className="truncate text-[14.5px] font-semibold text-[#1B2432]">{a.label}</p>
                <p className="text-[12px] text-[#8E95A1]">
                  {a.kind === "head" ? "Truck Head" : "Truck Tail"} • Check Up
                </p>
                {groundingLines(a)}
              </div>
              {canInspect ? (
                <button
                  type="button"
                  onClick={() => setInspecting(a)}
                  className="h-9 shrink-0 rounded bg-[#ED351D] px-4 text-[13.5px] font-medium text-white hover:bg-[#d62e19]"
                >
                  Inspect
                </button>
              ) : (
                <span className="shrink-0 rounded-full bg-[#F99E1F]/15 px-2.5 py-1 text-[11px] font-semibold text-[#B26A00]">
                  Awaiting inspection
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const hubQueue =
    section !== "queue" ? null : (
    <div className="rounded-[10px] border border-[#E2E5E9] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-[16px] font-semibold text-[#1B2432]">
            Fleet Under Maintenance
            <span className="grid h-6 min-w-6 place-items-center rounded-[10px] bg-[#ED351D] px-1.5 text-[12px] text-white">
              {maintAssets.length}
            </span>
          </p>
          <p className="text-[12.5px] text-[#8E95A1]">
            Manage fleet grounded for repairs following defect log
          </p>
        </div>
        <label className="flex h-9 items-center gap-2 rounded border border-[#E2E5E9] px-2.5 text-[13px] text-[#5C6470]">
          <Search className="size-4" />
          <input
            value={assetQuery}
            onChange={(e) => setAssetQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search maintenance queue"
            className="w-36 bg-transparent outline-none placeholder:text-[#8E95A1]"
          />
        </label>
      </div>
      {filterAssets(maintAssets).length === 0 ? (
        <FigmaEmptyState
          title="No truck under maintenance"
          body="Defects logged at check-up ground trucks here."
        />
      ) : (
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filterAssets(maintAssets).map((a) => {
            const mine = requisitions.filter((p) => p.truckReg === a.reg);
            const awaiting = mine.filter((p) =>
              [
                "Awaiting HOE Review",
                "Awaiting Admin Approval",
                "Awaiting Pickup",
                "Awaiting Procurement",
              ].includes(p.status),
            );
            /** Handed over by the store, not yet acknowledged by the workshop. */
            const inTransit = mine.filter((p) => p.status === "Released");
            /** Everything that still stands between this truck and the road. */
            const outstanding = [...awaiting, ...inTransit];
            return (
              <div key={a.kind + a.id} className="rounded-[8px] border border-[#E2E5E9] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[14.5px] font-semibold text-[#1B2432]">
                    {a.kind === "head" ? "Truck Head" : "Truck Tail"}: {a.label}
                  </p>
                  <span className="rounded-full bg-[#ED351D]/10 px-2.5 py-1 text-[11px] font-semibold text-[#ED351D]">
                    Under Maintenance
                  </span>
                </div>
                {groundingLines(a)}
                {(() => {
                  const job = openFor(a);
                  return job?.mechanic ? (
                    <p className="mt-1.5 text-[12px] text-[#5C6470]">
                      Maintainer:{" "}
                      <span className="font-medium text-[#1B2432]">{job.mechanic}</span>
                    </p>
                  ) : null;
                })()}
                {awaiting.length > 0 ? (
                  <p className="mt-1.5 text-[12px] text-[#5C6470]">
                    Parts:{" "}
                    {awaiting
                      .map((p) => p.part)
                      .slice(0, 3)
                      .join(" + ")}{" "}
                    ({awaiting.length} awaiting approval)
                  </p>
                ) : null}
                {/*
                 * THE HANDOVER IS READ HERE, SIGNED IN THE WORKSHOP.
                 *
                 * One desk held both ends of the chain: the TM read the store's
                 * delivery and then acknowledged it himself, so the workshop's
                 * signature was never anyone's but his. The line now says whose
                 * receipt it waits on, and only the workshop's seats get the
                 * button.
                 */}
                {inTransit.map((p) => (
                  <div
                    key={p.id}
                    className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E2E5E9] bg-[#F7F8FA] px-3 py-2"
                  >
                    <p className="text-[12px] text-[#344256]">
                      Delivered by the store:{" "}
                      <span className="font-medium">{p.part}</span> ×{p.releasedQty ?? p.quantity} —{" "}
                      {canReceive ? "awaiting your receipt" : "awaiting the workshop's receipt"}
                    </p>
                    {canReceive ? (
                      <button
                        type="button"
                        disabled={receivingId === p.id}
                        onClick={() => void receivePart(p)}
                        className="h-8 rounded bg-[#1B2432] px-3 text-[12.5px] font-medium text-white hover:bg-[#2a3547] disabled:opacity-50"
                      >
                        {receivingId === p.id ? "Receiving…" : "Receive"}
                      </button>
                    ) : null}
                  </div>
                ))}
                {/*
                 * ONE CONTROL, ONE WORD: MAKE AVAILABLE.
                 *
                 * "Repair Complete" sat beside this button saying the same thing
                 * in a second vocabulary, and it was offered while parts were
                 * still outstanding — a button promising what the workshop could
                 * not deliver. The truck leaves the workshop on "Make Available".
                 * If parts are still outstanding, the truck still goes, and those
                 * parts go to Procurement, who put them to the Transport Manager
                 * for approval.
                 */}
                {openFor(a) ? (
                  <>
                    <button
                      type="button"
                      disabled={completingBusy || !canMakeAvailable}
                      title="Free the truck for the road"
                      onClick={() =>
                        outstanding.length > 0 ? setOverriding(a) : setCompleting(a)
                      }
                      className="mt-3 h-10 w-full rounded bg-[#2F6BD8] text-[14px] font-medium text-white hover:bg-[#2560c4] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Make Available
                    </button>
                    {outstanding.length > 0 ? (
                      <p className="mt-1.5 text-[11.5px] text-[#B26A00]">
                        {outstanding.length} part{outstanding.length === 1 ? "" : "s"} still
                        outstanding — they go to Procurement, who put them to the Transport
                        Manager for approval.
                      </p>
                    ) : null}
                  </>
                ) : canMakeAvailable ? (
                  <button
                    type="button"
                    disabled={completingBusy}
                    title="Release the truck to the road"
                    onClick={() => void completeRepairs(a, "", "release")}
                    className="mt-3 h-10 w-full rounded bg-[#2F6BD8] text-[14px] font-medium text-white hover:bg-[#2560c4] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Make Available
                  </button>
                ) : (
                  // A desk without the control reads the status and stops.
                  <div className="mt-3 rounded-md bg-[#F1F3F5] px-3 py-2">
                    <p className="text-[12px] font-medium text-[#1B2432]">Status: Under Maintenance</p>
                    <p className="mt-0.5 text-[11.5px] text-[#5C6470]">
                      {outstanding.length > 0
                        ? `${outstanding.length} part${outstanding.length === 1 ? "" : "s"} still outstanding — the workshop receives them before the truck goes back out.`
                        : "The workshop is on it; the Transport Manager releases the truck once the repair is closed."}
                    </p>
                  </div>
                )}
                {!openFor(a) && !canMakeAvailable ? (
                  <p className="mt-1.5 text-[11.5px] text-[#5C6470]">
                    Repair closed — waiting for the Transport Manager to release the truck.
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  /**
   * THE REPAIR HISTORY, not a list of closures. One card per truck: how often
   * it was in, what was done each time, what it cost, how long it stood, and the
   * thread in which its repair was argued out. See the component's own note.
   */
  const hubLog =
    section !== "log" ? null : (
      <MaintenanceLog orders={orders} requisitions={requisitions} heads={heads} tails={tails} />
    );

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:p-[30px] md:pb-[30px]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-[5px] md:max-w-[520px]">
          <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">
            {isHeadOfEngineering ? "Head of Engineering" : "Maintenance"}
          </h2>
          <p className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
            Parts requests, the maintenance cycle, and the official report
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Raise buttons removed from this header by request: the requests
              themselves live on the Requests tab, and the header is for reading
              the maintenance cycle, not for filing an ask. */}
          <button
            type="button"
            onClick={() => setReportView(true)}
            className="h-10 rounded border border-[#E2E5E9] bg-white px-4 text-[14px] font-medium tracking-[0.4px] text-[#8E95A1] hover:text-[#1B2432]"
          >
            Fleet Maintenance Report
          </button>
        </div>
      </div>

      {/* THE ONE NAV. Requests first — then the hub's sections in one page,
          replacing the old Engineering/Maintenance Hub/Work Orders split. */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ["requests", "Requests"],
            ["checkup", `Check-up Queue (${checkupAssets.length})`],
            ["queue", `Maintenance Queue (${maintAssets.length})`],
            ["log", "Maintenance Log"],
          ] as const
        )
          // Inspecting a returning truck is the shop floor's work, so the Head of
          // Engineering's portal does not carry the Check-up Queue at all.
          .filter(([key]) => !(isHeadOfEngineering && key === "checkup"))
          .map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setSection(key);
              setAssetQuery("");
            }}
            className={cn(
              "h-9 rounded-[8px] border px-3.5 text-[13.5px] font-medium",
              section === key
                ? "border-[#1B2432] bg-[#1B2432] text-white"
                : "border-[#E2E5E9] bg-white text-[#5C6470] hover:text-[#1B2432]",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {section === "requests" ? authorizationBoard : null}

      {section === "checkup" && !isHeadOfEngineering ? hubCheckup : null}
      {section === "queue" ? hubQueue : null}
      {section === "log" ? hubLog : null}

      {grounding ? (
        <GroundingDialog
          asset={grounding}
          reason={groundingOf(grounding).reason}
          expectedReadyAt={groundingOf(grounding).expectedReadyAt}
          busy={groundingBusy}
          onClose={() => (groundingBusy ? null : setGrounding(null))}
          onSave={(reason, when) => void saveGrounding(grounding, reason, when)}
        />
      ) : null}
      {inspecting ? (
        <InspectionDialog
          asset={inspecting}
          items={items}
          inspector={me}
          onClose={() => setInspecting(null)}
          onDone={() => void refresh()}
        />
      ) : null}
      {reviewFuel ? (
        <FuelReviewDialog
          row={reviewFuel}
          busy={busyId === reviewFuel.id}
          onClose={() => setReviewFuel(null)}
          onValidate={async () => {
            if (await decideFuel(reviewFuel, true, true)) setReviewFuel(null);
          }}
          onDecline={async (reason) => {
            if (await decideFuel(reviewFuel, false, true, reason)) setReviewFuel(null);
          }}
        />
      ) : null}
      {hoeReviewing ? (
        <GroupReviewDialog
          group={hoeReviewing}
          onClose={() => setHoeReviewing(null)}
          onDone={() => void refresh()}
        />
      ) : null}
      {editingGroup ? (
        <EditRequestDialog
          group={editingGroup}
          onClose={() => setEditingGroup(null)}
          onDone={() => void refresh()}
        />
      ) : null}
      {completing ? (
        <MaintenanceCompleteDialog
          asset={completing}
          busy={completingBusy}
          onClose={() => (completingBusy ? null : setCompleting(null))}
          onConfirm={(notes, details) => void completeRepairs(completing, notes, "repair", details)}
        />
      ) : null}
      {overriding ? (
        <MaintenanceCompleteDialog
          mode="override"
          asset={overriding}
          busy={completingBusy}
          onClose={() => (completingBusy ? null : setOverriding(null))}
          onConfirm={(reason) => void completeRepairs(overriding, reason, "override")}
        />
      ) : null}
      {partsForm ? (
        <PartsRequestDialog
          heads={heads}
          tails={tails}
          items={items}
          onClose={() => setPartsForm(false)}
          onDone={refresh}
        />
      ) : null}
      {lubeForm ? (
        <LubricantRequestDialog
          heads={heads}
          tails={tails}
          items={items}
          onClose={() => setLubeForm(false)}
          onDone={refresh}
        />
      ) : null}
    </div>
  );
}

/* ============================================================ REPORT VIEW */

type AssetLike = {
  id: string;
  number: string;
  capNumber?: string;
  registration: string;
  type?: string;
  make?: string;
};

const underMaintenanceLabel = (a: AssetLike, kind: "head" | "tail") =>
  kind === "head"
    ? a.capNumber
      ? `${a.capNumber} (${a.registration})`
      : a.number
    : `${a.number} \u2022 ${a.type || a.registration}`;

function MaintenanceReportView({
  heads,
  tails,
  requisitions,
}: {
  heads: (TruckHead & Partial<AssetLike>)[];
  tails: (TruckTail & Partial<AssetLike>)[];
  requisitions: InventoryRequisition[];
}) {
  const [kind, setKind] = useState<"head" | "tail">("head");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const underMaintenance = useMemo(
    () =>
      kind === "head"
        ? heads.filter((h) => h.status === "Maintenance" || h.status === "Check Up")
        : tails.filter((t) => t.status === "Maintenance" || t.status === "Check Up"),
    [kind, heads, tails],
  );

  useEffect(() => {
    setSelectedId(underMaintenance[0]?.id ?? null);
  }, [kind, underMaintenance]);

  const selected = underMaintenance.find((a) => a.id === selectedId) ?? null;
  const head = kind === "head" ? (selected as TruckHead | null) : null;
  const tail = kind === "tail" ? (selected as TruckTail | null) : null;

  const jobsFor = useCallback(
    (asset: { id: string } | null) => {
      if (!asset) return [];
      return requisitions
        .filter((r) => r.requestGroup && r.truckReg && r.status !== "Rejected")
        .slice(0, 3);
    },
    [requisitions],
  );

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-4 pb-28 md:p-[30px] md:pb-[30px]">
      <div className="flex flex-col gap-[5px]">
        <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">
          Standardized Fleet Maintenance Report
        </h2>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[440px_1fr]">
        <div className="flex flex-col gap-4 rounded-[10px] border border-[#E2E5E9] bg-white p-4 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
          <div className="grid grid-cols-2 rounded bg-[#1B2432] p-1">
            {(
              [
                ["head", "Truck Head"],
                ["tail", "Truck Tail"],
              ] as const
            ).map(([k, label]) => {
              const n =
                k === "head"
                  ? heads.filter((h) => h.status === "Maintenance" || h.status === "Check Up")
                      .length
                  : tails.filter((t) => t.status === "Maintenance" || t.status === "Check Up")
                      .length;
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKind(k)}
                  className={cn(
                    "h-9 rounded text-[13px] font-medium",
                    kind === k ? "bg-white text-[#1B2432]" : "text-[#B8C0CC]",
                  )}
                >
                  {label} ({n})
                </button>
              );
            })}
          </div>
          <p className="flex items-center gap-2 text-[16px] font-semibold text-[#1B2432]">
            {kind === "head" ? "Truck Heads under Maintenance" : "Truck Tails under Maintenance"}
            <span className="grid h-6 min-w-6 place-items-center rounded bg-[#ED351D] px-1.5 text-[12px] text-white">
              {underMaintenance.length}
            </span>
          </p>

          {underMaintenance.length === 0 ? (
            <FigmaEmptyState
              title="Nothing under maintenance"
              body={
                kind === "head"
                  ? "No truck head is in the workshop."
                  : "No truck tail is in the workshop."
              }
            />
          ) : (
            underMaintenance.map((a, i) => {
              const on = a.id === selectedId;
              const label =
                kind === "head" ? truckLabel(a as TruckHead) : tailLabel(a as TruckTail);
              const cap =
                kind === "head"
                  ? `${(a as AssetLike).capNumber ?? (a as AssetLike).number} \u2022 ${(a as AssetLike).registration}`
                  : `${(a as AssetLike).number} \u2022 ${(a as AssetLike).type || (a as AssetLike).registration}`;
              return (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => setSelectedId(a.id)}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-[10px] border px-3 py-2.5 text-left",
                    i === 0 && on
                      ? "border-[#F3A69A] bg-[#FFF5F4]"
                      : "border-[#E2E5E9] bg-white hover:bg-[#F7F8FA]",
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="text-[13.5px] font-semibold text-[#1B2432]">{cap}</span>
                    <span className="rounded bg-[#FEE8E6] px-2 py-0.5 text-[10.5px] font-semibold text-[#ED351D]">
                      In Repair
                    </span>
                  </span>
                  <span className="text-[12.5px] text-[#5C6470]">{label}</span>
                  <span className="text-[11.5px] text-[#8E95A1]">Asset id: {a.id.slice(0, 8)}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex flex-col gap-4 rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-[20px] font-semibold tracking-[0.4px] text-[#1B2432]">
              Fleet Maintenance Report
            </h3>
            <span className="rounded border border-[#F3A69A] bg-[#FFF5F4] px-2.5 py-1 text-[12px] font-semibold text-[#ED351D]">
              MNT-REP-{new Date().toISOString().slice(2, 10).replace(/-/g, "")}
            </span>
          </div>

          {kind === "head" ? (
            <div className="rounded-[10px] bg-[#1B2432] px-5 py-4">
              <p className="text-[15px] font-semibold text-white">Truck Details</p>
              <div className="mt-3 grid grid-cols-3 gap-4">
                {[
                  ["Head Number", head ? ((head as AssetLike).capNumber ?? head.number) : "\u2014"],
                  ["Plate No", head?.registration ?? "\u2014"],
                  ["Make/Model", (head as AssetLike | null)?.make || head?.type || "\u2014"],
                ].map(([label, value]) => (
                  <div key={label}>
                    <p className="text-[11px] uppercase tracking-[0.4px] text-[#8FA0B3]">{label}</p>
                    <p className="mt-1 text-[15px] font-medium text-white">{value}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-[10px] bg-[#1B2432] px-5 py-4">
              <p className="text-[15px] font-semibold text-white">Tail Details</p>
              <div className="mt-3 grid grid-cols-3 gap-4">
                {[
                  ["Tail Number", tail?.number ?? "\u2014"],
                  ["Tail Type", tail?.type ?? "\u2014"],
                  ["Reg", tail?.registration || "\u2014"],
                ].map(([label, value]) => (
                  <div key={label}>
                    <p className="text-[11px] uppercase tracking-[0.4px] text-[#8FA0B3]">{label}</p>
                    <p className="mt-1 text-[15px] font-medium text-white">{value}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-[10px] border border-[#E2E5E9] bg-[#FCFCFD] p-4">
            <div className="rounded bg-[#E9EDF1] px-3 py-2 text-[15px] font-medium text-[#1B2432]">
              Issue Diagnostics and Description
            </div>
            <div className="mt-2 rounded border border-[#E2E5E9] bg-white px-3 py-2 text-[13.5px] text-[#344256]">
              {selected
                ? jobsFor(selected)[0]?.part || "Defect under repair \u2014 see the work order."
                : "\u2014"}
            </div>
            <div className="mt-2 min-h-[110px] rounded border border-[#E2E5E9] bg-white px-3 py-2 text-[13.5px] text-[#627084]">
              {selected
                ? jobsFor(selected)
                    .map((j) => j.part)
                    .join(" \u2022 ") || "\u2014"
                : "\u2014"}
            </div>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <p className="text-[13.5px] font-medium text-[#1B2432]">Reported on (Automated)</p>
                <div className="mt-1.5 h-10 rounded border border-[#E2E5E9] bg-[#F7F8FA] px-3 leading-10 text-[14px] text-[#627084]">
                  {new Date().toISOString().slice(0, 10)}
                </div>
              </div>
              <div>
                <p className="text-[13.5px] font-medium text-[#1B2432]">
                  Expected Date to Resolve <span className="text-[#ED351D]">*</span>
                </p>
                <div className="mt-1.5 h-10 rounded border border-[#F3A69A] bg-[#FFF5F4] px-3 leading-10 text-[14px] text-[#ED351D]">
                  {new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10)}
                </div>
              </div>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => window.print()}
              className="h-10 rounded border border-[#E2E5E9] bg-white px-4 text-[14px] font-medium text-[#1B2432] hover:bg-[#F7F8FA]"
            >
              Print Report
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ========================= the authorization board ========================= */

/** The store shelf a lubricant line names — for the family + stock columns. */
const OIL_SKU_RX = /^(oil|grs|grease|lub|lube|hyd|coolant|atf|ep2|2t|4t|sae)/i;
const OIL_TEXT_RX =
  /lubricant|grease|coolant|hydraulic|engine oil|gear oil|transmission oil|brake oil/i;

const isOilItem = (it?: InventoryItem | null) =>
  Boolean(it && (OIL_SKU_RX.test(it.sku) || OIL_TEXT_RX.test(`${it.category} ${it.name}`)));

const isOilLine = (r: InventoryRequisition, itemOf: (id: string) => InventoryItem | undefined) =>
  isOilItem(itemOf(r.itemId)) || OIL_TEXT_RX.test(r.part) || OIL_SKU_RX.test(r.part);

/** The stages the TM's board still shows: HOE-pending rows sit grayed right here. */
const BOARD_STAGES = new Set([
  "Awaiting HOE Review",
  "Awaiting Admin Approval",
  "Pending Review",
  "Mixed",
]);
const boardStageVisible = (stage: string) => BOARD_STAGES.has(stage);
const boardStageTmReady = (g: { stage: string }) => g.stage !== "Awaiting HOE Review";

function EngineeringRequestsBoard({
  boardParts,
  boardLubeGroups,
  engineFuel,
  onReviewFuel,
  items,
  busyId,
  onRejectGroup,
  onApproveGroup,
  onEditGroup,
  onReviewGroup,
  /** Only the Transport Manager (and Platform Admin) may authorize or reject. */
  canAuthorize,
  canReviewHoe,
  onDecideFuel,
  stockOf,
  itemById,
  lubTankStock,
  heads,
}: {
  /** Part groups: from Awaiting HOE Review (disabled rows) to Awaiting
   *  Admin Approval (the rows this desk decides). */
  boardParts: RequestGroup[];
  /** Oil-shelf requisitions, same stage grammar — same queue. */
  boardLubeGroups: RequestGroup[];
  /** Diesel/Gas tank draws still in the loop. */
  engineFuel: FuelRequest[];
  /** Opens the HOE review dialog for a tank draw — it never approves directly. */
  onReviewFuel: (row: FuelRequest) => void;
  items: InventoryItem[];
  /** The registry — a ticket stores a plate, the card names the head. */
  heads: TruckHead[];
  busyId: string | null;
  onRejectGroup: (key: string, lines: InventoryRequisition[]) => void;
  onApproveGroup: (key: string, lines: InventoryRequisition[]) => void;
  /** Absent for seats that may decide but not correct (the workshop itself). */
  onEditGroup?: (g: RequestGroup) => void;
  /** The Head of Engineering's review of what is still on his own desk. */
  onReviewGroup?: (g: RequestGroup) => void;
  /** False for the desk that raised the request: it tracks, it does not decide. */
  canAuthorize: boolean;
  /** The department's review seat (server: isEngineeringReviewer). */
  canReviewHoe: boolean;
  onDecideFuel: (r: FuelRequest, approve: boolean, hoe: boolean) => void;
  stockOf: (part: string) => number | null;
  itemById: (id: string) => InventoryItem | undefined;
  /** The bulk tank's standing level per fuel type — Diesel/Gas rows' stock. */
  lubTankStock: Record<string, number>;
}) {
  const [page, setPage] = useState(0);
  /** Rows per page on the request board (owner word, 19 Nov 2026: 5 was too small). */
  const PAGE = 15;
  /**
   * ONE QUEUE (owner word, 18 Nov 2026).
   *
   * Diesel & Oils sat in its own tab beside Parts Requests, so a desk cleared
   * one queue, then had to remember the other — and a diesel draw the store
   * raised waited behind a tab nobody opened. Parts, oil-shelf asks and tank
   * draws are the same decision for the same seat, so they are one REQUEST
   * queue now, in the order the chain decides them: parts, oils, then draws.
   */
  type BoardItem =
    | { kind: "p"; group: RequestGroup }
    | { kind: "l"; group: RequestGroup }
    | { kind: "f"; row: FuelRequest };
  /**
   * WHO SEES THE WHOLE QUEUE. The old Diesel & Oils tab belonged to the desks
   * that decide a draw, not to the workshop — it raises parts and tracks them,
   * and a bulk tank draw is not its ticket. Merging the tabs must not hand it
   * the draws it could never open, so parts stay its queue while the Transport
   * Manager and the Head of Engineering read one Request queue of all three.
   */
  const seesWholeQueue = canAuthorize || canReviewHoe;
  const boardItems: BoardItem[] = [
    ...boardParts.map((group) => ({ kind: "p" as const, group })),
    ...(seesWholeQueue ? boardLubeGroups.map((group) => ({ kind: "l" as const, group })) : []),
    ...(seesWholeQueue ? engineFuel.map((row) => ({ kind: "f" as const, row })) : []),
  ];
  /**
   * THE TRANSPORT MANAGER'S OWN WORK COMES FIRST (owner word, 19 Nov 2026).
   *
   * His approvals sat wherever they fell in the queue, behind every row still
   * waiting on Engineering or the Head of Engineering, so clearing eleven of
   * them meant walking page after page to find the ones his buttons could act
   * on. Anything awaiting HIS word is lifted above anything that is not; the
   * order inside each half is untouched, so nothing that was at the top moves.
   * Same test the cards' buttons use — this only changes the order, never who
   * may press what.
   */
  const awaitsTm = (x: BoardItem) =>
    x.kind === "f" ? tmAuthorizableFuel(x.row) : boardStageTmReady(x.group);
  /** The same lift for the Head of Engineering's own desk — his reviews first. */
  const awaitsHoe = (x: BoardItem) =>
    x.kind === "f" ? hoeReviewableFuel(x.row) : !boardStageTmReady(x.group);
  // Whichever desk is reading, its own decisions come first; a desk that only
  // tracks the queue keeps the order it always had.
  const firstForThisDesk: (x: BoardItem) => boolean = canAuthorize
    ? awaitsTm
    : canReviewHoe
      ? awaitsHoe
      : () => false;
  const orderedItems = [
    ...boardItems.filter(firstForThisDesk),
    ...boardItems.filter((x) => !firstForThisDesk(x)),
  ];
  const rows = boardItems.length;
  const pageCount = Math.max(1, Math.ceil(rows / PAGE));
  const current = Math.min(page, pageCount - 1);
  const pageItems = orderedItems.slice(current * PAGE, current * PAGE + PAGE);

  // ONE SHEET, because it is one queue: parts, oils and draws in the same
  // eight columns, in the order the board lists them.
  const csvFor = () =>
    toCsv([
            [
              "Date",
              "Request",
              "Target",
              "Requested by",
              "Approved by",
              "Item",
              "Quantity",
              "Available Stock",
              "Stage",
            ],
            ...boardParts.flatMap((g) =>
              g.lines.map((l) => [
                String(g.date).slice(0, 10),
                g.key,
                g.truckReg === "WORKSHOP" ? "Workshop" : g.truckReg,
                g.requestedBy || "",
                g.reviewedBy || "",
                l.part,
                String(l.quantity),
                String(stockOf(l.part) ?? ""),
                g.stage,
              ]),
            ),
            ...(seesWholeQueue ? boardLubeGroups.flatMap((g) =>
              g.lines.map((l) => {
                const it = itemById(l.itemId);
                return [
                  String(g.date).slice(0, 10),
                  g.key,
                  g.truckReg === "WORKSHOP" ? "Workshop" : g.truckReg,
                  g.requestedBy || "",
                  g.reviewedBy || "",
                  it ? `${it.name}${it.sku ? ` (${it.sku})` : ""}` : l.part,
                  qtyChipLabel(l.quantity, "Diesel"),
                  String(it?.stock ?? ""),
                  g.stage,
                ];
              }),
            ) : []),
            ...(seesWholeQueue ? engineFuel.map((r) => [
              String(r.createdAt).slice(0, 10),
              r.reference,
              r.plateNumber === "WORKSHOP" ? "Workshop" : r.plateNumber || "",
              r.requestedBy || "",
              r.reviewedBy || "",
              r.fuelType,
              qtyChipLabel(r.quantity, r.fuelType),
              String(lubTankStock[r.fuelType] ?? ""),
              fuelBadge(r).label,
            ]) : []),
    ]);

  return (
    <div className="w-full rounded-[10px] border border-[#E2E5E9] bg-white p-5 shadow-[0px_4px_16px_rgba(12,12,13,0.05)]">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4 border-b border-[#E2E5E9] pb-5">
        <p className="flex items-center gap-2">
          <span className="text-[20px] font-semibold leading-7 tracking-[0.4px] text-[#1B2432]">
            Request Awaiting Approval
          </span>
          <span className="grid h-6 min-w-6 place-items-center rounded-md bg-[#ED351D] px-1.5 text-[12px] font-semibold text-white">
            {rows}
          </span>
        </p>
        <div className="flex h-10 items-center rounded-lg bg-[#F1F2F4] px-1">
          {/*
           * ONE NAME, ONE QUEUE (owner word, 18 Nov 2026). "Parts Requests" and
           * "Diesel & Oils" were two tabs over one decision. The label says
           * Request because a diesel draw is not a part — and the count is the
           * whole queue, not one half of it.
           */}
          <span className="grid h-8 place-items-center rounded-md bg-white px-3 text-[13px] font-medium text-[#1B2432] shadow-sm">
            Request ({rows})
          </span>
        </div>
      </div>

      {rows === 0 ? (
        <FigmaEmptyState
          title="No request awaits approval"
          body="Engineering raises; HOE validates; what reaches this desk needs your authorization. Parts, oil-shelf asks and bulk tank draws all land in this one queue."
        />
      ) : (
        <div className="flex flex-col gap-4">
          {pageItems
            .filter((x) => x.kind === "p")
            .map(({ group: g }) => {
              const hoe = !boardStageTmReady(g);
              return (
                <div key={g.key} className="rounded-[10px] border border-[#E2E5E9] bg-white p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-[15px] font-semibold text-[#1B2432]">
                        {g.truckLabel || truckRefLabel(g.truckReg, heads)}
                      </p>
                      <p className="mt-0.5 text-[13px] text-[#344256]">
                        Requested by:{" "}
                        <span className="font-medium">{g.requestedBy || "\u2014"}</span>
                        {/* WHEN, BESIDE WHO (owner word, 25 Nov 2026). */}
                        <span className="text-[#6B7788]">{stampBeside(g.requestedAt)}</span>
                        {g.reviewedBy ? (
                          <span>
                            {" · "}
                            {g.stage === "Rejected" ? "Declined" : "Approved"} by:{" "}
                            <span className="font-medium">{g.reviewedBy}</span>
                            <span className="text-[#6B7788]">{stampBeside(g.reviewedAt)}</span>
                          </span>
                        ) : null}
                      </p>
                    </div>
                    <DecisionButtons
                      hoePending={hoe}
                      busy={busyId === g.key}
                      // Correction happens BEFORE the chain decides the ask, so the
                      // control follows the desk's permission, not the stage.
                      onEdit={onEditGroup ? () => onEditGroup(g) : undefined}
                      onReview={hoe && onReviewGroup ? () => onReviewGroup(g) : undefined}
                      onReject={canAuthorize ? () => onRejectGroup(g.key, g.lines) : undefined}
                      onAuthorize={canAuthorize ? () => onApproveGroup(g.key, g.lines) : undefined}
                      onPrint={() =>
                        printRequestSlip(
                          `Request ${g.key} — ${g.truckReg === "WORKSHOP" ? "Workshop" : g.truckReg}`,
                          `Requested by ${g.requestedBy || "\u2014"}${g.reviewedBy ? ` • Approved by ${g.reviewedBy}` : ""} • ${String(g.date).slice(0, 10)} • ${g.stage}`,
                          g.description,
                          g.lines.map((l) => [
                            l.part,
                            `${l.quantity.toLocaleString("en-NG")}`,
                            String(stockOf(l.part) ?? "\u2014"),
                          ]),
                        )
                      }
                    />
                  </div>
                  <div className="mt-2 rounded-md border border-[#F3A69A]/60 bg-[#FEF2F1] px-3 py-2.5">
                    <p className="text-[13px] font-semibold text-[#ED351D]">Description:</p>
                    <p className="mt-0.5 text-[13px] text-[#1B2432]">{g.description || "\u2014"}</p>
                  </div>
                  <div className="mt-2 overflow-hidden rounded-md border border-[#E2E5E9]">
                    <div className="grid grid-cols-[1fr_90px_140px] items-center bg-[#F1F3F5] px-3 py-1.5 text-[13px] text-[#5C6470]">
                      <span>Part Number</span>
                      <span className="text-center">Quantity</span>
                      <span className="text-right">Available Stock</span>
                    </div>
                    {g.lines.map((l) => (
                      <div
                        key={l.id}
                        className="grid grid-cols-[1fr_90px_140px] items-center border-t border-[#E2E5E9] bg-white px-3 py-1.5"
                      >
                        <span className="min-w-0 truncate text-[13.5px] text-[#344256]">
                          {l.part}
                        </span>
                        <span className="justify-self-center rounded-md border border-[#E2E5E9] px-2.5 py-0.5 text-[13px] font-medium tabular-nums text-[#344256]">
                          {l.quantity.toLocaleString("en-NG")}
                        </span>
                        <span className="text-right text-[13px] font-medium tabular-nums text-[#344256]">
                          {stockOf(l.part) ?? "\u2014"}
                        </span>
                      </div>
                    ))}
                  </div>
                  {/* A part walked back to the store: visible on the ticket, with
                      the value the truck was credited. */}
                  <ReturnedNote lines={g.lines} className="mt-2" />
                </div>
              );
            })}
          {pageItems
            .filter((x) => x.kind === "l")
            .map(({ group: g }) => {
                const hoe = !boardStageTmReady(g);
                return (
                  <div key={g.key} className="rounded-[10px] border border-[#E2E5E9] bg-white p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="text-[15px] font-semibold text-[#1B2432]">
                          {g.truckLabel || truckRefLabel(g.truckReg, heads)}
                        </p>
                        <p className="mt-0.5 text-[13px] text-[#344256]">
                          Requested by:{" "}
                          <span className="font-medium">{g.requestedBy || "\u2014"}</span>
                          {/* WHEN, BESIDE WHO (owner word, 25 Nov 2026). */}
                          <span className="text-[#6B7788]">{stampBeside(g.requestedAt)}</span>
                          {g.reviewedBy ? (
                            <span>
                              {" · "}
                              {g.stage === "Rejected" ? "Declined" : "Approved"} by:{" "}
                              <span className="font-medium">{g.reviewedBy}</span>
                              <span className="text-[#6B7788]">{stampBeside(g.reviewedAt)}</span>
                            </span>
                          ) : null}
                        </p>
                      </div>
                      <DecisionButtons
                        hoePending={hoe}
                        busy={busyId === g.key}
                        // Correction happens BEFORE the chain decides the ask, so the
                      // control follows the desk's permission, not the stage.
                      onEdit={onEditGroup ? () => onEditGroup(g) : undefined}
                        onReview={hoe && onReviewGroup ? () => onReviewGroup(g) : undefined}
                        // HEAD OF ENGINEERING FIRST (owner word, 17 Nov 2026). Until
                        // his review clears the ask, the Transport Manager's buttons
                        // stay inert — the same gate the Parts tab uses.
                        onReject={canAuthorize && !hoe ? () => onRejectGroup(g.key, g.lines) : undefined}
                        onAuthorize={canAuthorize && !hoe ? () => onApproveGroup(g.key, g.lines) : undefined}
                        onPrint={() =>
                          printRequestSlip(
                            `Request ${g.key} — ${g.truckReg === "WORKSHOP" ? "Workshop" : g.truckReg}`,
                            `Requested by ${g.requestedBy || "\u2014"}${g.reviewedBy ? ` • Approved by ${g.reviewedBy}` : ""} • ${String(g.date).slice(0, 10)} • ${g.stage}`,
                            g.description,
                            g.lines.map((l) => {
                              const it = itemById(l.itemId);
                              return [
                                it ? `${it.name}${it.sku ? ` (${it.sku})` : ""}` : l.part,
                                qtyChipLabel(l.quantity, "Diesel"),
                                it ? qtyChipLabel(it.stock, "Diesel") : "\u2014",
                              ];
                            }),
                          )
                        }
                      />
                    </div>
                    <div className="mt-2 rounded-md border border-[#E2E5E9] bg-[#FCFCFD] px-3 py-2.5">
                      <p className="text-[13px] font-semibold text-[#1B2432]">Description:</p>
                      <p className="mt-0.5 text-[13px] text-[#344256]">
                        {g.description || "\u2014"}
                      </p>
                    </div>
                    <div className="mt-2 overflow-hidden rounded-md border border-[#E2E5E9]">
                      <div className="grid grid-cols-[1fr_90px_140px] items-center bg-[#F1F3F5] px-3 py-1.5 text-[13px] text-[#5C6470]">
                        <span>Lubricant</span>
                        <span className="text-center">Quantity</span>
                        <span className="text-right">Available Stock</span>
                      </div>
                      {g.lines.map((l) => {
                        const it = itemById(l.itemId);
                        return (
                          <div
                            key={l.id}
                            className="grid grid-cols-[1fr_90px_140px] items-center border-t border-[#E2E5E9] bg-white px-3 py-1.5"
                          >
                            <span className="min-w-0 truncate text-[13.5px] text-[#344256]">
                              {it ? `${it.name}${it.sku ? ` (${it.sku})` : ""}` : l.part}
                            </span>
                            <span className="justify-self-center rounded-md border border-[#E2E5E9] px-2.5 py-0.5 text-[13px] font-medium tabular-nums text-[#344256]">
                              {qtyChipLabel(l.quantity, "Diesel")}
                            </span>
                            <span className="text-right text-[13px] font-medium tabular-nums text-[#344256]">
                              {it ? qtyChipLabel(it.stock, "Diesel") : "\u2014"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
            })}
          {pageItems
            .filter((x) => x.kind === "f")
            .map(({ row: r }) => (
                <FuelDrawCard
                  key={r.id}
                  row={r}
                  tankStock={lubTankStock}
                  busy={busyId === r.id}
                  // Engineering clears the draw first; the TM's buttons appear
                  // only once it has been validated — the same gate as the parts
                  // tab, and the same card the other board draws.
                  canReview={hoeReviewableFuel(r) && canReviewHoe}
                  canAuthorize={canAuthorize}
                  // Opens the review dialog — the draw is read in full before
                  // any money leaves the tank.
                  onReview={() => onReviewFuel(r)}
                  // The card shows Reject at both stages; which decision it
                  // records depends on whose word the draw waits on.
                  onReject={() =>
                    void onDecideFuel(r, false, hoeReviewableFuel(r) && canReviewHoe)
                  }
                  onAuthorize={() => void onDecideFuel(r, true, false)}
                  onPrint={() =>
                    printRequestSlip(
                      `${r.reference} — ${r.fuelType}`,
                      `Requested by ${r.requestedBy || "\u2014"}${r.reviewedBy ? ` • Approved by ${r.reviewedBy}` : ""} • ${r.truckLabel || (r.plateNumber === "WORKSHOP" ? "Workshop" : r.plateNumber || "\u2014")} • ${String(r.createdAt).slice(0, 10)}`,
                      r.purpose || "",
                      [
                        [
                          r.fuelType,
                          qtyChipLabel(r.quantity, r.fuelType),
                          lubTankStock[r.fuelType] != null
                            ? qtyChipLabel(Number(lubTankStock[r.fuelType]), r.fuelType)
                            : "\u2014",
                        ],
                      ],
                    )
                  }
                />
              ))}
        </div>
      )}

      {rows > 0 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-[#8E95A1]">
            {rows === 0 ? "0" : `${current * PAGE + 1} - ${Math.min(rows, (current + 1) * PAGE)}`} of{" "}
            {rows}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Previous page"
              disabled={current === 0}
              onClick={() => setPage(current - 1)}
              className="grid size-9 place-items-center rounded-lg border border-[#E2E5E9] bg-white text-[#8E95A1] hover:text-[#1B2432] disabled:opacity-40"
            >
              <ChevronLeft className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Next page"
              disabled={current >= pageCount - 1}
              onClick={() => setPage(current + 1)}
              className="grid size-9 place-items-center rounded-lg border border-[#E2E5E9] bg-white text-[#8E95A1] hover:text-[#1B2432] disabled:opacity-40"
            >
              <ChevronRight className="size-4" />
            </button>
            <ExportMenu
              csv={csvFor}
              rows={rows}
              label="Export CSV"
              fileNameBase="engineering-requests"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
