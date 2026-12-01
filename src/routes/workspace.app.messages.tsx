/**
 * Messages — the trip-context communication panel.
 *
 * ONE THREAD PER PERSON (P2P, 17 Nov 2026). A dispatch used to be a single room
 * every staff account typed into, so the Tracking desk and the Procurement desk
 * shared a page. A thread now belongs to the two accounts in it — the person who
 * opened it and the partner's own portal account — and it is created the first
 * time that person opens the dispatch:
 *
 *   left   — the conversations this account is in, newest activity first
 *   centre — the thread itself, with author + exact stamp under every message
 *   right  — the context panel: trip, partner, truck, body, driver, status, route
 *
 * Partners never reach this page (they get the same thread on their own ticket,
 * scoped to their company server-side).
 */
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowLeft, ExternalLink, Megaphone, MessageSquare, Plus, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { FigmaEmptyState, FigmaLoadingState } from "@/components/fleetopsx/figma-empty-state";
import { TripChatPanel } from "@/components/fleetopsx/trip-chat";
import { authService, driverService, tripService } from "@/lib/fleetopsx/services";
import {
  attachTrips,
  chatContextRows,
  chatService,
  chatTimeLabel,
  CHAT_POLL_MS,
  threadHeading,
  threadPartner,
  threadSubtitle,
  threadTruckLabel,
  withTyping,
  type ChatDirectoryEntry,
  type ChatTarget,
  type ChatThread,
} from "@/lib/fleetopsx/chat";
import { useAutoRefresh } from "@/lib/fleetopsx/use-auto-refresh";
import type { Driver, Trip } from "@/lib/fleetopsx/types";
import { cn } from "@/lib/utils";

/** First name from a full name or email — used in interface copy. */
function firstName(name: string): string {
  const n = String(name || "").trim();
  if (!n) return "member";
  if (n.includes("@")) return n.split("@")[0] || "member";
  return n.split(/\s+/)[0] || n;
}

const STAFF_ROLES = [
  "Transport Manager",
  "Fleet Operations",
  "Diesel",
  "Engineering",
  "Parts & Store",
  "Accounts",
  "HR",
  "Security",
  "Tracking",
  "Loading",
  "Driver",
  "Platform Admin",
];

export const Route = createFileRoute("/workspace/app/messages")({
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    const roles = authService.getRoles();
    // Partners never reach this page — they get the same thread on their own
    // ticket, scoped to their company server-side.
    if (roles.includes("Customer Portals (External)") && !roles.some((r: string) => STAFF_ROLES.includes(r))) {
      throw redirect({ to: "/workspace/customer-portal/dashboard" });
    }
    // EVERY other signed-in desk may read its own threads. The old allow-list
    // of role spellings was missing Procurement (and every spelling newer than
    // it), so the buying desk clicked Messages and landed on "Unauthorized"
    // while its own badge said it had four unread — the threads were there, the
    // page just refused to open.
    if (roles.length === 0) {
      throw redirect({ to: "/workspace/app/unauthorized" });
    }
  },
  // `?thread=<id>` — a truck's maintenance log links straight into that asset's
  // thread, so the reader lands on the conversation instead of an inbox.
  validateSearch: (search: Record<string, unknown>): { thread?: string } => ({
    thread: typeof search.thread === "string" && search.thread ? search.thread : undefined,
  }),
  component: MessagesPage,
});

/** Newest activity first; a thread nobody has written in yet sinks to the bottom. */
function lastActivity(thread: ChatThread): number {
  const last = thread.messages.length ? thread.messages[thread.messages.length - 1] : null;
  const raw = last?.at || thread.lastAt || "";
  const t = raw ? new Date(raw).getTime() : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
}

function sortThreads(a: ChatThread, b: ChatThread) {
  // Anything waiting on a reply leads — a chat where you moved last can wait.
  if (Boolean(a.unread) !== Boolean(b.unread)) return a.unread ? -1 : 1;
  return lastActivity(b) - lastActivity(a);
}

function MessagesPage() {
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [loading, setLoading] = useState(true);
  const { thread: threadParam } = Route.useSearch();
  const [selectedId, setSelectedId] = useState<string>(threadParam || "");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "dms" | "unread">("all");
  const [mobileThreadOpen, setMobileThreadOpen] = useState(false);
  const [directory, setDirectory] = useState<ChatDirectoryEntry[]>([]);
  // The New Chat flow: a real picker — colleagues / partners / dispatches.
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatTab, setNewChatTab] = useState<"colleagues" | "partners" | "dispatches">("colleagues");
  const [newChatQuery, setNewChatQuery] = useState("");
  const [newChatTargets, setNewChatTargets] = useState<ChatTarget | null>(null);
  const [newChatPicked, setNewChatPicked] = useState<ChatDirectoryEntry[]>([]);
  const [newChatName, setNewChatName] = useState("");
  // Executive broadcast (Module 8): a one-way announcement, not a thread.
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastTitle, setBroadcastTitle] = useState("");
  const [broadcastBody, setBroadcastBody] = useState("");
  const [broadcasting, setBroadcasting] = useState(false);
  const [creating, setCreating] = useState(false);
  // Thread details (DMs and groups): roster view + member add/remove.
  const [infoThread, setInfoThread] = useState<ChatThread | null>(null);
  const [infoMembers, setInfoMembers] = useState<ChatDirectoryEntry[]>([]);
  const [addMemberQuery, setAddMemberQuery] = useState("");
  const [infoBusy, setInfoBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [conversations, tripRows, driverRows, dir] = await Promise.all([
        chatService.list(),
        tripService.list().catch(() => [] as Trip[]),
        driverService.list().catch(() => [] as Driver[]),
        // The directory is what powers "New Chat" and live presence; if the
        // upgraded API is not deployed yet the page still works without it.
        chatService.directory().catch(() => [] as ChatDirectoryEntry[]),
      ]);
      setThreads(conversations);
      setTrips(tripRows);
      setDrivers(driverRows);
      setDirectory(dir);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not load conversations");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Near real-time: a reply from another desk lands without a reload.
  useAutoRefresh(() => void load(), [load], { interval: CHAT_POLL_MS });

  // Presence heartbeat: this desk is here. Direct, so it stays cheap and never
  // floods the badge refresh.
  useEffect(() => {
    const beat = () => void chatService.presence();
    beat();
    const t = window.setInterval(beat, 45_000);
    return () => window.clearInterval(t);
  }, []);

  // Presence heartbeat: this desk is here. Sent directly (not through the
  // poller) so it stays cheap and never floods the badge refresh.
  useEffect(() => {
    const beat = () => void chatService.presence();
    beat();
    const t = window.setInterval(beat, 45_000);
    return () => window.clearInterval(t);
  }, []);

  const withTrips = useMemo(
    () => withTyping(attachTrips(threads, trips), directory).sort(sortThreads),
    [threads, trips, directory],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return withTrips.filter((thread) => {
      if (filter === "unread" && !thread.unread) return false;
      if (filter === "dms" && thread.tripId) return false;
      if (!q) return true;
      const haystack = [
        threadPartner(thread),
        threadTruckLabel(thread),
        threadSubtitle(thread),
        thread.trip?.customerConsignee,
        thread.trip?.status,
        thread.messages[thread.messages.length - 1]?.body,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [withTrips, query, filter]);

  // A link carrying ?thread= wins over the first row until the reader clicks
  // somewhere else — the maintenance log opens a truck, not an inbox.
  useEffect(() => {
    if (threadParam) setSelectedId(threadParam);
  }, [threadParam]);

  const selected: ChatThread | null =
    withTrips.find((t) => t.id === selectedId) ?? rows[0] ?? withTrips[0] ?? null;
  const unreadTotal = withTrips.reduce((sum, t) => sum + (t.unread || 0), 0);

  const openThread = (thread: ChatThread) => {
    setSelectedId(thread.id);
    setMobileThreadOpen(true);
    if (thread.unread > 0) {
      void chatService
        .markRead(thread.id)
        .then(() => {
          setThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, unread: 0 } : t)));
          window.dispatchEvent(new Event("fleetopsx:badges-refresh"));
        })
        .catch(() => {});
    }
  };

  const applyThread = (updated: ChatThread) => {
    setThreads((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
  };

  /** Typing heartbeat into the open thread (fires on open and per keystroke). */
  const onPresence = useCallback(
    (conversationId?: string) => {
      void chatService.presence(conversationId);
    },
    [],
  );

  const openThreadInfo = useCallback(async (thread: ChatThread) => {
    setInfoThread(thread);
    setAddMemberQuery("");
    try {
      setInfoMembers(await chatService.members(thread.id));
    } catch {
      setInfoMembers([]);
    }
  }, []);

  const addMemberTo = async (entry: ChatDirectoryEntry) => {
    if (!infoThread || infoBusy) return;
    setInfoBusy(true);
    try {
      const updated = await chatService.addMembers(infoThread.id, [entry.id]);
      setThreads((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
      setInfoMembers(await chatService.members(infoThread.id));
      toast.success(`${firstName(entry.name)} added.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not add member");
    } finally {
      setInfoBusy(false);
    }
  };

  const removeMemberFrom = async (entry: ChatDirectoryEntry) => {
    if (!infoThread || infoBusy) return;
    setInfoBusy(true);
    try {
      const updated = await chatService.removeMember(infoThread.id, entry.id);
      setThreads((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
      setInfoMembers(await chatService.members(infoThread.id));
      toast.success(`${firstName(entry.name)} removed — their messages stay.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove member");
    } finally {
      setInfoBusy(false);
    }
  };

  const infoAddable = useMemo(() => {
    const q = addMemberQuery.trim().toLowerCase();
    return directory
      .filter((d) => !infoMembers.some((m) => m.id === d.id))
      .filter((d) => !q || d.name.toLowerCase().includes(q) || d.role.toLowerCase().includes(q))
      .slice(0, 12);
  }, [directory, infoMembers, addMemberQuery]);

  /**
   * The directory organised the way the company actually thinks: departments
   * as groups (Partner teams, Truck Drivers, Fleet Ops, …) instead of one
   * unsorted wall of names. A partner liaison finds the drivers; the TM finds
   * Saba's people without scrolling the whole company.
   */
  /** Load the categorized targets the moment the picker opens. */
  useEffect(() => {
    if (!newChatOpen || newChatTargets) return;
    let cancelled = false;
    chatService
      .targets()
      .then((t) => {
        if (!cancelled) setNewChatTargets(t);
      })
      .catch(() => {
        // older API without /chat/targets — fall back to the directory only
        if (!cancelled) setNewChatTargets({ colleagues: directory, partners: [], dispatches: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [newChatOpen, newChatTargets, directory]);

  const directoryGroups = useMemo(() => {
    const q = newChatQuery.trim().toLowerCase();
    const meId = authService.getCurrentUser()?.id;
    const rows = directory
      .filter((d) => d.id !== meId)
      .filter((d) => !q || d.name.toLowerCase().includes(q) || d.role.toLowerCase().includes(q));
    /** Group label for a staff role — the company's own shape, not code keys. */
    const groupOf = (role: string): string => {
      const r = role.toLowerCase();
      if (r.includes('driver')) return 'Truck Drivers';
      if (r.includes('fleet field')) return 'Yard / Field Ops';
      if (r.includes('fleet operations') || r.includes('fuel')) return 'Fleet Operations & Fuel';
      if (r.includes('tracking')) return 'Tracking Operations';
      if (r.includes('loading')) return 'Loading Operations';
      if (r.includes('security') || r.includes('gate')) return 'Gate Security';
      if (r.includes('engineering') || r.includes('maintenance')) return 'Engineering & Maintenance';
      if (r.includes('parts') || r.includes('store') || r.includes('inventory')) return 'Parts & Store';
      if (r.includes('lubricant')) return 'Lubricant Desk';
      if (r.includes('account')) return 'Accounts';
      if (r.includes('hr') || r.includes('personnel')) return 'HR & Personnel';
      if (r.includes('transport manager') || r.includes('platform admin') || r.includes('transport admin')) return 'Management';
      return 'Other Departments';
    };
    // Transport Manager leads the list; departments follow alphabetically.
    const order = ['Management', 'Truck Drivers', 'Fleet Operations & Fuel', 'Tracking Operations'];
    const groups = new Map<string, ChatDirectoryEntry[]>();
    for (const d of rows) {
      const g = groupOf(d.role);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(d);
    }
    return [...groups.entries()]
      .map(([name, people]) => ({ name, people }))
      .sort((a, b) => {
        const ai = order.indexOf(a.name);
        const bi = order.indexOf(b.name);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return a.name.localeCompare(b.name);
      });
  }, [directory, newChatQuery]);

  const pickForNewChat = (entry: ChatDirectoryEntry) => {
    setNewChatPicked((prev) =>
      prev.some((p) => p.id === entry.id)
        ? prev.filter((p) => p.id !== entry.id)
        : [...prev, entry],
    );
  };

  /**
   * Create the chat: one person picked ⇒ direct message (thread reused if the
   * pair already has one); several ⇒ named group.
   */
  const createNewChat = async () => {
    if (!newChatPicked.length) return;
    setCreating(true);
    try {
      const thread =
        newChatPicked.length === 1
          ? await chatService.startDirect(newChatPicked[0]!.id)
          : await chatService.startGroup(
              newChatName.trim() || newChatPicked.map((p) => p.name.split(" ")[0]).join(", "),
              newChatPicked.map((p) => p.id),
            );
      setThreads((prev) => (prev.some((t) => t.id === thread.id) ? prev : [thread, ...prev]));
      setSelectedId(thread.id);
      setMobileThreadOpen(true);
      closeNewChat();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start chat");
    } finally {
      setCreating(false);
    }
  };

  const startChatWithPartner = async (partnerName: string) => {
    setCreating(true);
    try {
      const thread = await chatService.startPartner(partnerName);
      setThreads((prev) => (prev.some((t) => t.id === thread.id) ? prev : [thread, ...prev]));
      setSelectedId(thread.id);
      setMobileThreadOpen(true);
      closeNewChat();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start chat");
    } finally {
      setCreating(false);
    }
  };

  const startChatWithDispatch = async (tripId: string) => {
    setCreating(true);
    try {
      const thread = await chatService.openDispatch(tripId);
      setThreads((prev) => (prev.some((t) => t.id === thread.id) ? prev : [thread, ...prev]));
      setSelectedId(thread.id);
      setMobileThreadOpen(true);
      closeNewChat();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open that dispatch chat");
    } finally {
      setCreating(false);
    }
  };

  const closeNewChat = () => {
    setNewChatOpen(false);
    setNewChatPicked([]);
    setNewChatName("");
    setNewChatQuery("");
    setNewChatTab("colleagues");
    setNewChatTargets(null);
  };

  /**
   * EXECUTIVE BROADCAST (Module 8, third bullet). A one-way announcement to every
   * active account — no replies, no thread. Only the Transport Manager and the
   * Platform Admin may send one, which is also the API's own rule.
   */
  const canBroadcast = authService
    .getRoles()
    .some((r) => r === "Transport Manager" || r === "Platform Admin");

  const contextRows = selected ? chatContextRows(selected, drivers) : [];

  return (
    <div className="flex w-full flex-col gap-5 bg-[#F1F2F4] p-5 max-md:px-4 md:gap-[30px] md:p-[30px]">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-[5px]">
          <h2 className="text-[24px] font-medium leading-8 text-[#1B2432]">Messages</h2>
          <p className="text-[11.4px] font-normal uppercase leading-4 tracking-[0.4px] text-[rgba(92,100,112,0.6)]">
            one private thread per person — you only see yours
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          {unreadTotal > 0 ? (
            <span className="flex h-8 items-center gap-2 rounded border border-[#E2E5E9] bg-white px-3 text-[13px] font-medium tracking-[0.4px] text-[#ED351D]">
              {unreadTotal} unread
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => setNewChatOpen(true)}
            className="flex h-8 items-center gap-2 rounded bg-[#1B2432] px-3 text-[14px] font-medium tracking-[0.4px] text-white shadow-[0px_1px_2px_rgba(12,12,13,0.05)]"
          >
            <Plus className="size-4" strokeWidth={1.75} />
            New Chat
          </button>
          {canBroadcast ? (
            <button
              type="button"
              onClick={() => setBroadcastOpen(true)}
              title="Announce something to every active account"
              className="flex h-8 items-center gap-2 rounded border border-[#E2E5E9] bg-white px-3 text-[14px] font-medium tracking-[0.4px] text-[#1B2432] shadow-[0px_1px_2px_rgba(12,12,13,0.05)]"
            >
              <Megaphone className="size-4" strokeWidth={1.75} />
              Broadcast
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void load()}
            className="flex h-8 items-center gap-2 rounded border border-[#E2E5E9] bg-white px-3 text-[14px] font-medium tracking-[0.4px] text-[#1B2432] shadow-[0px_1px_2px_rgba(12,12,13,0.05)]"
          >
            <RefreshCw className="size-4" strokeWidth={1.75} />
            Refresh
          </button>
        </div>
      </div>

      {loading ? (
        <FigmaLoadingState label="Loading conversations…" />
      ) : withTrips.length === 0 ? (
        <div className="rounded-[10px] bg-white shadow-[0px_4px_4px_rgba(12,12,13,0.05)]">
          <FigmaEmptyState
            title="No conversations yet"
            body="Each chat belongs to the two accounts in it. Open a dispatch, a colleague or a partner from “Start a conversation” and yours is created."
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[320px_minmax(0,1fr)_300px]">
          {/* LEFT — the dispatch threads this user is party to */}
          <div
            className={cn(
              "flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white shadow-[0px_4px_4px_rgba(12,12,13,0.05)]",
              mobileThreadOpen && "max-md:hidden",
            )}
          >
            <div className="flex flex-col gap-2.5 border-b border-[#E2E5E9] p-3">
              <div className="flex items-center gap-2 rounded border border-[#E2E5E9] bg-white px-2.5">
                <Search className="size-4 shrink-0 text-[#8A9099]" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search partner, truck, driver…"
                  aria-label="Search conversations"
                  className="h-9 w-full bg-transparent text-[14px] tracking-[0.4px] text-[#1B2432] outline-none placeholder:text-[#8A9099]"
                />
              </div>
              <div className="flex items-center gap-2">
                {(["all", "dms", "unread"] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(f)}
                    className={cn(
                      "h-7 rounded px-3 text-[12px] font-medium capitalize tracking-[0.4px]",
                      filter === f
                        ? "bg-[#1B2432] text-white"
                        : "bg-[rgba(226,229,233,0.5)] text-[#141A1F]",
                    )}
                  >
                    {f === "dms" ? "Direct" : f}
                  </button>
                ))}
                <span className="ml-auto text-[12px] tracking-[0.4px] text-[#8A9099]">
                  {rows.length} of {withTrips.length}
                </span>
              </div>
            </div>

            <div className="max-h-[520px] min-h-[240px] flex-1 overflow-y-auto xl:max-h-[calc(100vh-320px)]">
              {rows.length === 0 ? (
                <FigmaEmptyState
                  title="Nothing matches"
                  body="Try a different partner, plate or driver."
                />
              ) : (
                rows.map((thread) => {
                  const last = thread.messages[thread.messages.length - 1];
                  const active = selected?.id === thread.id;
                  return (
                    <button
                      key={thread.id}
                      type="button"
                      onClick={() => openThread(thread)}
                      className={cn(
                        "flex w-full flex-col gap-1 border-b border-[#E2E5E9] px-3 py-3 text-left last:border-b-0",
                        active ? "bg-[#FDECEA]" : "bg-white hover:bg-[#F7F8FA]",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                          {threadPartner(thread) || "Petroline"}
                        </span>
                        <span className="shrink-0 text-[11px] tracking-[0.4px] text-[#8A9099]">
                          {chatTimeLabel(last?.at || thread.lastAt)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[12px] tracking-[0.4px] text-[#5C6470]">
                          {threadTruckLabel(thread) || threadHeading(thread)}
                        </span>
                        {thread.unread > 0 ? (
                          <span className="ml-auto grid size-5 shrink-0 place-items-center rounded-full bg-[#ED351D] text-[11px] font-medium text-white">
                            {thread.unread > 9 ? "9+" : thread.unread}
                          </span>
                        ) : null}
                      </div>
                      <span className="truncate text-[12px] tracking-[0.4px] text-[#8A9099]">
                        {last
                          ? `${last.self ? "You: " : `${last.author.split(" ")[0]}: `}${last.body}`
                          : "No messages yet"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* CENTRE — the thread */}
          <div className={cn("flex min-w-0 flex-col gap-3", !mobileThreadOpen && "max-md:hidden")}>
            <button
              type="button"
              onClick={() => setMobileThreadOpen(false)}
              className="flex items-center gap-2 text-[13px] font-medium tracking-[0.4px] text-[#5C6470] md:hidden"
            >
              <ArrowLeft className="size-4" />
              All conversations
            </button>
            <TripChatPanel
              thread={selected}
              onThreadChange={applyThread}
              onPresence={onPresence}
              onOpenInfo={(t) => void openThreadInfo(t)}
              placeholder={
                selected?.tripId ? "Write a message about this dispatch…" : "Write a message…"
              }
            />
          </div>

          {/* RIGHT — what this conversation is about */}
          <aside className="hidden min-w-0 flex-col gap-3 xl:flex">
            {selected ? (
              <>
                <div className="overflow-hidden rounded-[10px] border border-[#E2E5E9] bg-white shadow-[0px_4px_4px_rgba(12,12,13,0.05)]">
                  <div className="flex items-center gap-2 border-b border-[#E2E5E9] px-4 py-3">
                    <MessageSquare className="size-4 text-[#ED351D]" strokeWidth={1.75} />
                    <h3 className="text-[14px] font-semibold tracking-[0.4px] text-[#1B2432]">
                      Dispatch context
                    </h3>
                  </div>
                  <dl className="flex flex-col">
                    {contextRows.map((row) => (
                      <div
                        key={row.label}
                        className="flex items-start justify-between gap-3 border-b border-[#E2E5E9] px-4 py-2 last:border-b-0"
                      >
                        <dt className="shrink-0 text-[12px] uppercase tracking-[0.4px] text-[#8A9099]">
                          {row.label}
                        </dt>
                        <dd
                          className={cn(
                            "max-w-[62%] text-right text-[13px] tracking-[0.4px] text-[#1B2432]",
                            row.mono && "font-medium",
                          )}
                        >
                          {row.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
                {selected.trip ? (
                  <Link
                    to="/workspace/app/active-dispatch/$dispatchId"
                    params={{ dispatchId: selected.trip.id }}
                    className="flex h-10 items-center justify-center gap-2 rounded border border-[#E2E5E9] bg-white text-[14px] font-medium tracking-[0.4px] text-[#1B2432] shadow-[0px_1px_2px_rgba(12,12,13,0.05)]"
                  >
                    <ExternalLink className="size-4" strokeWidth={1.75} />
                    Open dispatch
                  </Link>
                ) : null}
              </>
            ) : null}
          </aside>
        </div>
      )}

      {/* THREAD DETAILS — the roster of a DM or group: who is in it, their
          live presence, add colleagues, remove members (history stays). */}
      {infoThread ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#141A1F]/60 p-4"
          onClick={() => setInfoThread(null)}
        >
          <div
            className="mt-16 w-full max-w-[440px] rounded-[10px] bg-white p-5 shadow-[0px_8px_24px_rgba(12,12,13,0.2)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[16px] font-semibold leading-6 text-[#1B2432]">
                  {infoThread.kind === "group" ? infoThread.name : "Direct message"}
                </h3>
                <p className="text-[12px] tracking-[0.4px] text-[#5C6470]">
                  {infoMembers.length} {infoMembers.length === 1 ? "person" : "people"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInfoThread(null)}
                className="grid size-8 place-items-center rounded text-[#5C6470] hover:bg-[#F1F2F4]"
                aria-label="Close"
              >
                <X className="size-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="flex flex-col gap-2">
              {infoMembers.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center gap-2.5 rounded border border-[#E2E5E9] px-3 py-2"
                >
                  <span className="relative shrink-0">
                    <span className="grid size-8 place-items-center rounded-full bg-[#E2E5E9] text-[11px] font-semibold text-[#5C6470]">
                      {m.initials}
                    </span>
                    {m.online ? (
                      <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-white bg-[#0A7F58]" />
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-medium text-[#1B2432]">
                      {m.name}
                      {m.id === authService.getCurrentUser()?.id ? " (you)" : ""}
                    </span>
                    <span className="block truncate text-[12px] text-[#5C6470]">
                      {m.role}
                    </span>
                  </span>
                  {m.id !== authService.getCurrentUser()?.id ? (
                    <button
                      type="button"
                      disabled={infoBusy}
                      onClick={() => void removeMemberFrom(m)}
                      className="shrink-0 rounded px-2 py-1 text-[12px] font-medium text-[#ED351D] hover:bg-[#FDECEA] disabled:opacity-40"
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="mt-4">
              <div className="mb-2 flex items-center gap-2 rounded border border-[#E2E5E9] px-2.5">
                <Search className="size-4 shrink-0 text-[#8A9099]" />
                <input
                  value={addMemberQuery}
                  onChange={(e) => setAddMemberQuery(e.target.value)}
                  placeholder="Add colleagues…"
                  className="h-9 w-full bg-transparent text-[14px] text-[#1B2432] outline-none placeholder:text-[#8A9099]"
                />
              </div>
              {infoAddable.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => void addMemberTo(d)}
                  className="flex w-full items-center justify-between gap-2 rounded px-3 py-2 text-left hover:bg-[#F7F8FA]"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-medium text-[#1B2432]">
                      {d.name}
                    </span>
                    <span className="block truncate text-[12px] text-[#5C6470]">
                      {d.role}
                    </span>
                  </span>
                  <Plus className="size-4 shrink-0 text-[#0A7F58]" strokeWidth={1.75} />
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {/* NEW CHAT — pick a colleague (or a few) from the staff directory. One
          person opens a direct message; several open a named group. */}
      {broadcastOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-[520px] rounded-[10px] bg-white p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[17px] font-semibold text-[#1B2432]">Executive broadcast</h3>
                <p className="mt-1 text-[12px] text-[#5C6470]">
                  One-way announcement to every active account — partners included. Nobody replies to it.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setBroadcastOpen(false)}
                className="rounded p-1 text-[#5C6470] hover:bg-[#F1F2F4]"
              >
                <X className="size-4" />
              </button>
            </div>
            <input
              value={broadcastTitle}
              onChange={(e) => setBroadcastTitle(e.target.value)}
              placeholder="Subject — e.g. Weekend loading window"
              className="mt-4 h-9 w-full rounded border border-[#E2E5E9] px-2.5 text-[13px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            />
            <textarea
              value={broadcastBody}
              onChange={(e) => setBroadcastBody(e.target.value)}
              placeholder="The announcement itself…"
              rows={5}
              className="mt-2 w-full rounded border border-[#E2E5E9] p-2.5 text-[13px] text-[#1B2432] outline-none focus:border-[#1B2432]"
            />
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setBroadcastOpen(false)}
                className="h-8 rounded border border-[#E2E5E9] px-3 text-[13px] font-medium text-[#1B2432]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={broadcasting || !broadcastTitle.trim() || !broadcastBody.trim()}
                onClick={async () => {
                  setBroadcasting(true);
                  try {
                    await chatService.broadcast(broadcastTitle.trim(), broadcastBody.trim());
                    toast.success("Announcement sent to every active account");
                    setBroadcastTitle("");
                    setBroadcastBody("");
                    setBroadcastOpen(false);
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "Could not send the announcement");
                  } finally {
                    setBroadcasting(false);
                  }
                }}
                className="h-8 rounded bg-[#ED351D] px-3 text-[13px] font-medium text-white disabled:opacity-50"
              >
                {broadcasting ? "Sending…" : "Send to everyone"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {newChatOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#141A1F]/60 p-4"
          onClick={() => setNewChatOpen(false)}
        >
          <div
            className="mt-16 w-full max-w-[480px] rounded-[10px] bg-white p-5 shadow-[0px_8px_24px_rgba(12,12,13,0.2)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[16px] font-semibold leading-6 text-[#1B2432]">New Chat</h3>
                <p className="text-[12px] tracking-[0.4px] text-[#5C6470]">
                  Start a conversation with a person, a partner, or a dispatch.
                </p>
              </div>
              <button
                type="button"
                onClick={closeNewChat}
                className="grid size-8 place-items-center rounded text-[#5C6470] hover:bg-[#F1F2F4]"
                aria-label="Close"
              >
                <X className="size-4" strokeWidth={1.75} />
              </button>
            </div>

            {/* CATEGORY TABS — colleagues / partners / dispatches */}
            <div className="mb-3 flex items-center gap-1 rounded bg-[#F1F2F4] p-1">
              {([
                ["colleagues", "Colleagues"],
                ["partners", "Partners"],
                ["dispatches", "Dispatches"],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setNewChatTab(key)}
                  className={cn(
                    "h-8 flex-1 rounded text-[13px] font-medium tracking-[0.4px]",
                    newChatTab === key ? "bg-white text-[#1B2432] shadow-sm" : "text-[#5C6470] hover:text-[#1B2432]",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {newChatTab === "colleagues" ? (
              <>
            <div className="mb-3 flex flex-wrap gap-1.5">
              {newChatPicked.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => pickForNewChat(p)}
                  className="flex items-center gap-1 rounded-full bg-[#1B2432] px-2.5 py-1 text-[12px] font-medium text-white"
                >
                  {p.name}
                  <X className="size-3" strokeWidth={2} />
                </button>
              ))}
            </div>

            {newChatPicked.length > 1 ? (
              <input
                value={newChatName}
                onChange={(e) => setNewChatName(e.target.value)}
                placeholder="Group name (optional)"
                className="mb-3 h-10 w-full rounded border border-[#E2E5E9] px-3 text-[14px] text-[#1B2432] outline-none focus:border-[#1B2432]"
              />
            ) : null}

            <div className="mb-3 flex items-center gap-2 rounded border border-[#E2E5E9] px-2.5">
              <Search className="size-4 shrink-0 text-[#8A9099]" />
              <input
                value={newChatQuery}
                onChange={(e) => setNewChatQuery(e.target.value)}
                placeholder="Search staff by name or role…"
                className="h-9 w-full bg-transparent text-[14px] text-[#1B2432] outline-none placeholder:text-[#8A9099]"
              />
            </div>

            <div className="max-h-[320px] min-h-[160px] overflow-y-auto rounded border border-[#E2E5E9]">
              {directoryGroups.length === 0 ? (
                <FigmaEmptyState title="No colleagues found" body="Staff accounts appear here once they exist."
                />
              ) : (
                directoryGroups.map((group) => (
                  <div key={group.name}>
                    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-[#E2E5E9] bg-[#F7F8FA] px-3 py-1.5">
                      <span className="text-[10px] font-semibold uppercase tracking-[0.6px] text-[#5C6470]">
                        {group.name}
                      </span>
                      <span className="text-[10px] tracking-[0.4px] text-[#8A9099]">
                        {group.people.length}
                      </span>
                    </div>
                    {group.people.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => pickForNewChat(d)}
                        className={cn(
                          "flex w-full items-center gap-2.5 border-b border-[#E2E5E9] px-3 py-2.5 text-left last:border-b-0",
                          newChatPicked.some((p) => p.id === d.id) ? "bg-[#FDECEA]" : "hover:bg-[#F7F8FA]",
                        )}
                      >
                        <span className="relative shrink-0">
                          <span className="grid size-8 place-items-center rounded-full bg-[#E2E5E9] text-[11px] font-semibold text-[#5C6470]">
                            {d.initials}
                          </span>
                          {d.online ? (
                            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-white bg-[#0A7F58]" />
                          ) : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[14px] font-medium text-[#1B2432]">
                            {d.name}
                          </span>
                      <span className="block truncate text-[12px] text-[#5C6470]">
                        {d.role}
                        {d.typingIn ? " · typing…" : d.online ? " · online" : ""}
                      </span>
                        </span>
                      </button>
                    ))}
                  </div>
                ))
              )}
            </div>

                </>
            ) : null}

            {newChatTab === "partners" ? (
              <div className="max-h-[380px] min-h-[160px] overflow-y-auto rounded border border-[#E2E5E9]">
                {!newChatTargets?.partners.length ? (
                  <FigmaEmptyState
                    title="No partner portals yet"
                    body="Partner companies appear here once their portal accounts exist."
                  />
                ) : (
                  newChatTargets.partners
                    .filter((p) => !newChatQuery.trim() || p.name.toLowerCase().includes(newChatQuery.trim().toLowerCase()))
                    .map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        disabled={creating}
                        onClick={() => void startChatWithPartner(p.name)}
                        className="flex w-full items-center justify-between gap-2.5 border-b border-[#E2E5E9] px-3 py-2.5 text-left last:border-b-0 hover:bg-[#F7F8FA] disabled:opacity-40"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-[14px] font-medium text-[#1B2432]">
                            {p.name}
                          </span>
                          <span className="block truncate text-[12px] text-[#5C6470]">
                            {p.memberIds.length
                              ? `Partner portal · ${p.memberIds.length} contact${p.memberIds.length === 1 ? "" : "s"}`
                              : "Partner · no live portal contact yet"}
                          </span>
                        </span>
                        <span className="shrink-0 rounded bg-[#EAF3FF] px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[#1D4ED8]">
                          Partner
                        </span>
                      </button>
                    ))
                )}
              </div>
            ) : null}

            {newChatTab === "dispatches" ? (
              <div className="max-h-[380px] min-h-[160px] overflow-y-auto rounded border border-[#E2E5E9]">
                {!newChatTargets?.dispatches.length ? (
                  <FigmaEmptyState
                    title="No open dispatches"
                    body="Dispatches on the road can be started straight from here."
                  />
                ) : (
                  newChatTargets.dispatches
                    .filter((t) => {
                      const q = newChatQuery.trim().toLowerCase();
                      return !q || t.label.toLowerCase().includes(q) || t.truck.toLowerCase().includes(q);
                    })
                    .map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        disabled={creating}
                        onClick={() => void startChatWithDispatch(t.id)}
                        className="flex w-full items-center justify-between gap-2.5 border-b border-[#E2E5E9] px-3 py-2.5 text-left last:border-b-0 hover:bg-[#F7F8FA] disabled:opacity-40"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-[14px] font-medium text-[#1B2432]">
                            {t.label}
                          </span>
                          <span className="block truncate text-[12px] text-[#5C6470]">
                            {[t.truck, t.driver].filter(Boolean).join(" · ") || "—"}
                          </span>
                        </span>
                        <MessageSquare className="size-4 shrink-0 text-[#5C6470]" strokeWidth={1.75} />
                      </button>
                    ))
                )}
              </div>
            ) : null}

            {newChatTab === "colleagues" ? (
              <button
                type="button"
                disabled={!newChatPicked.length || creating}
                onClick={() => void createNewChat()}
                className="mt-4 flex h-10 w-full items-center justify-center gap-2 rounded bg-[#ED351D] text-[14px] font-medium tracking-[0.4px] text-white transition-colors hover:bg-[#d62e19] disabled:opacity-40"
              >
                {creating
                  ? "Starting…"
                  : newChatPicked.length > 1
                    ? `Start group (${newChatPicked.length})`
                    : "Start direct message"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
