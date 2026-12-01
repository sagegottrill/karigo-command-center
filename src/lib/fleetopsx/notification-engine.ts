/**
 * Real-time notification engine — sound + toast pop-up + cross-tab dedupe.
 *
 * One instance lives in the root shell. Every 10s it pulls the scoped
 * notification list from the backend and:
 *   1. plays a soft chime for NEW unread notifications (browser autoplay rules
 *      honored — the chime is primed by the first user interaction),
 *   2. pops a Sonner toast per new item (max 3 per batch, oldest collapsed),
 *   3. only alerts in ONE tab at a time (localStorage lock so 5 open tabs don't
 *      all ring at once),
 *   4. badges the document title with the unread count.
 */

import { useEffect } from "react";
import { toast } from "sonner";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { notificationService } from "./services";
import { notificationCenterPath } from "./notification-modules";
import { getToken } from "./apiClient";
import type { Notification } from "./types";

const STATE_KEY = "fleetopsx_notif_engine_state";
const LOCK_KEY = "fleetopsx_notif_alert_lock";
const POLL_MS = 10_000;
// The list route answers with up to 300 rows per poll, so a 200-id memory forgot
// rows that were still inside the window — and re-announced them next poll.
const MAX_IDS = 1200;
/** One bubble for the bell, replaced in place rather than stacked. */
const TOAST_ID = "fleetopsx:new-notifications";

type EngineState = { lastTs: number; ids: string[] };

function loadState(): EngineState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as EngineState;
      if (typeof parsed.lastTs === "number" && Array.isArray(parsed.ids)) return parsed;
    }
  } catch {
    /* corrupted state — reset */
  }
  return { lastTs: 0, ids: [] };
}

function saveState(state: EngineState) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ ...state, ids: state.ids.slice(-MAX_IDS) }));
  } catch {
    /* quota — non-fatal */
  }
}

/** Claim the cross-tab alert lock; returns false when another tab alerted <2.5s ago. */
function claimAlertLock(): boolean {
  try {
    const now = Date.now();
    const last = Number(localStorage.getItem(LOCK_KEY) || 0);
    if (now - last < 2500) return false;
    localStorage.setItem(LOCK_KEY, String(now));
    return true;
  } catch {
    return true;
  }
}

// ---- Chime (WebAudio, no asset, unlocked by first user gesture) ----

let audioCtx: AudioContext | null = null;
let primed = false;

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

export function unlockNotificationAudio() {
  if (primed && audioCtx) return;
  try {
    const w = window as AudioWindow;
    const Ctor = window.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) return;
    audioCtx = audioCtx ?? new Ctor();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    primed = true;
  } catch {
    /* no audio available */
  }
}

/** Soft two-tone chime for a new notification. */
export function playNotificationChime() {
  try {
    unlockNotificationAudio();
    const ctx = audioCtx;
    if (!ctx || ctx.state === "suspended") return;
    const t0 = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.value = 0.16;
    master.connect(ctx.destination);
    [880, 1174.66].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = t0 + i * 0.14;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(1, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
      osc.connect(gain);
      gain.connect(master);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  } catch {
    /* audio is best-effort */
  }
}

function timeLabel(value: unknown): string {
  const t = value ? Date.parse(String(value)) : NaN;
  if (Number.isNaN(t)) return "Just now";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function applyTitleBadge(count: number) {
  if (typeof document === "undefined") return;
  const base = document.title.replace(/^\(\d+\)\s*/, "");
  document.title = count > 0 ? `(${count}) ${base}` : base;
}

let polling = false;


// Set inside useNotificationEngine (hooks can't run at module scope): the
// "Open center" action on the overflow toast uses it to route.
let goCenter: (() => void) | null = null;

async function pollOnce() {
  if (polling) return;
  if (!getToken()) {
    applyTitleBadge(0);
    return;
  }
  polling = true;
  try {
    const items = (await notificationService.list()) as Notification[];
    const state = loadState();
    const firstRun = state.ids.length === 0 && state.lastTs === 0;

    const created = (n: Notification) => {
      const raw = (n as Notification & { createdAt?: string }).createdAt;
      const t = raw ? Date.parse(raw) : NaN;
      return Number.isNaN(t) ? 0 : t;
    };
    const maxCreated = items.reduce((m, n) => Math.max(m, created(n)), 0);

    // A notification is "new" when we have never seen its id (the very first
    // run seeds history silently — no chime storm for pre-existing unread) AND
    // it is unread.
    const known = new Set(state.ids);
    const fresh = firstRun ? [] : items.filter((n) => !n.read && !known.has(n.id));

    const nextState: EngineState = { ids: [...known, ...items.map((n) => n.id)], lastTs: Math.max(state.lastTs, maxCreated) };
    saveState(nextState);

    /*
     * ONE BUBBLE, REPLACED IN PLACE — NEVER A STACK (18 Nov 2026).
     *
     * This used to pop a toast per new row (three of them) plus a "97 more"
     * overflow bubble, every ten seconds: a hundred-item backlog announced
     * itself as 97/116/297 more, each bubble stacking on the last. Three things
     * made it repeat. The known-id memory held 200 ids while the list returns
     * 300, so rows fell out of memory and were announced AGAIN. The chime and
     * the toasts fired on every return to the tab, because the focus handler
     * re-polled and treated the whole window as new. And nothing coalesced the
     * batch.
     *
     * Now: a stable toast id replaces the previous bubble, only the count and
     * the newest item are announced, and nothing is announced while the tab is
     * in the background (the badge still updates).
     */
    const canAnnounce = typeof document === "undefined" || document.visibilityState === "visible";
    const newest = [...fresh].sort((a, b) => created(b) - created(a))[0];
    if (newest && fresh.length > 0 && canAnnounce && claimAlertLock()) {
      playNotificationChime();
      const stamp = timeLabel((newest as Notification & { createdAt?: string }).createdAt ?? newest.time);
      toast(
        fresh.length === 1 ? newest.title || "New notification" : `${fresh.length} new notifications`,
        {
          id: TOAST_ID,
          description:
            fresh.length === 1
              ? [newest.body, stamp].filter(Boolean).join(" · ")
              : `Latest: ${newest.title}${newest.body ? ` — ${newest.body}` : ""} · ${stamp}`,
          // The X was demanded in writing (Fortune, 4 Nov 2026): a toast stack
          // with no way to clear it sits on the screen like an open question.
          action: { label: "Open center", onClick: () => goCenter?.() },
          duration: 8_000,
        },
      );
    }

    applyTitleBadge(items.filter((n) => !n.read).length);
    window.dispatchEvent(new CustomEvent("fleetopsx:notifications-refresh", { detail: { count: items.length } }));
  } catch {
    /* offline / 401 — badge poller handles session cleanup */
  } finally {
    polling = false;
  }
}

/** Mount ONCE in the app shell. Idle on public/login routes. */
export function useNotificationEngine() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const router = useRouter();
  goCenter = () => void router.navigate({ to: notificationCenterPath() });

  useEffect(() => {
    const inApp =
      pathname.startsWith("/workspace/app") || pathname.startsWith("/workspace/customer-portal");
    const onAuthPage = pathname.includes("/login") || pathname.includes("/forgot-password");
    if (!inApp || onAuthPage || typeof window === "undefined") return;

    void pollOnce();
    const id = window.setInterval(() => void pollOnce(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void pollOnce();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [pathname]);

  // Prime the chime on the first user gesture (browser autoplay policy).
  useEffect(() => {
    const prime = () => unlockNotificationAudio();
    window.addEventListener("pointerdown", prime, { capture: true, once: true });
    window.addEventListener("keydown", prime, { capture: true, once: true });
    return () => {
      window.removeEventListener("pointerdown", prime, { capture: true });
      window.removeEventListener("keydown", prime, { capture: true });
    };
  }, []);

  // Hard logout must clear engine history so a different user starts fresh.
  useEffect(() => {
    const onLogout = () => {
      try {
        localStorage.removeItem(STATE_KEY);
      } catch {
        /* ignore */
      }
      applyTitleBadge(0);
    };
    window.addEventListener("fleetopsx:logged-out", onLogout);
    return () => window.removeEventListener("fleetopsx:logged-out", onLogout);
  }, []);
}
