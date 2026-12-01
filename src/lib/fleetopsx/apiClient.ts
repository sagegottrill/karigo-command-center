/**
 * Production API client for FleetOpsX → Hetzner backend.
 *
 * Browser: prefer same-origin `/api` (the VPS nginx proxies the API on its own
 * origin / Vite proxy in dev) to avoid mixed-content.
 * SSR: hit the absolute backend URL.
 */
import { clearPendingLoginPassword } from "./password-policy";

const TOKEN_KEY = "fleetopsx_token";
const USER_KEY = "fleetopsx_user_id";
const ROLES_KEY = "fleetopsx_roles";
const USER_PROFILE_KEY = "fleetopsx_user";

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

/** Absolute backend origin used for SSR and as rewrite target. */
export const BACKEND_API_ORIGIN = trimSlash(
  (import.meta.env.VITE_API_ORIGIN as string | undefined) || "http://2.28.45.216/api",
);

export function getApiBaseUrl(): string {
  const fromEnv = import.meta.env.VITE_API_URL as string | undefined;
  if (fromEnv) return trimSlash(fromEnv);

  if (typeof window === "undefined") {
    return BACKEND_API_ORIGIN;
  }

  // Same-origin proxy in production / local Vite
  return "/api";
}

/** When true, services may fall back to localStorage mock (local/dev only). */
export function allowMockFallback(): boolean {
  return import.meta.env.VITE_USE_MOCK === "true";
}

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (typeof window === "undefined") return;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function setStoredUser(user: unknown | null) {
  if (typeof window === "undefined") return;
  if (user) localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(user));
  else localStorage.removeItem(USER_PROFILE_KEY);
}

export function getStoredUser<T = unknown>(): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(USER_PROFILE_KEY);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function clearSession() {
  if (typeof window === "undefined") return;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(ROLES_KEY);
  localStorage.removeItem(USER_PROFILE_KEY);
  clearPendingLoginPassword();
  // Notification engine + badge pollers listen for this to reset their state.
  window.dispatchEvent(new Event("fleetopsx:logged-out"));
}

export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export type FetchApiOptions = RequestInit & {
  /** Badge/poll calls: 401 throws but does not clear session / hard-redirect */
  softAuth?: boolean;
};

/**
 * A SCREEN THAT CANNOT BE SIGNED BACK IN.
 *
 * The television wall is left running for days and has nobody at the keyboard.
 * The default 401 handling (clear the session, bounce to the login page) would
 * leave a dead login form on the boardroom screen after one expired token. While
 * a caller runs inside withSoftAuth, a rejected token is thrown to that caller
 * instead, and the wall decides what to do — keep showing what it has and retry.
 */
let softAuthDepth = 0;

export async function withSoftAuth<T>(run: () => Promise<T>): Promise<T> {
  softAuthDepth += 1;
  try {
    return await run();
  } finally {
    softAuthDepth -= 1;
  }
}

/**
 * ONE READ, ONE REQUEST.
 *
 * The dashboard shell and the board inside it each mount a reader for the same
 * live list, and the pollers of both fire on the same 10s tick — the browser
 * then asked for /dashboard/overview (1.8 MB) and /trips (1 MB) twice at once.
 * A GET already in flight is shared here: the second caller awaits the first
 * response instead of opening a second connection for identical bytes. Writes
 * are never shared, and the entry is dropped the moment the read settles, so
 * no caller ever sees an answer older than its own request.
 */
const inFlightReads = new Map<string, Promise<unknown>>();

/**
 * A SECOND READ OF THE SAME LIST IS A 304, NOT 1.8 MB.
 *
 * The board polls four lists every ten seconds. Express stamps each answer with
 * an ETag, but Chrome will not revalidate a response to a request that carried
 * an Authorization header on its own — so every tick pulled the whole body
 * again. The validator is held here per URL and the conditional request is made
 * explicitly: an unchanged list costs a header round trip and the cached text
 * is re-parsed (fresh objects for every caller, never shared instances).
 */
const readValidators = new Map<string, { etag: string; text: string }>();
const MAX_VALIDATORS = 80;

function rememberRead(key: string, etag: string | null, text: string) {
  if (!etag) return;
  if (readValidators.size >= MAX_VALIDATORS) {
    const oldest = readValidators.keys().next().value;
    if (oldest !== undefined) readValidators.delete(oldest);
  }
  readValidators.set(key, { etag, text });
}

export async function fetchApi<T = any>(endpoint: string, options: FetchApiOptions = {}): Promise<T> {
  const { softAuth, ...init } = options;
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const url = `${getApiBaseUrl()}${path}`;
  const method = String(init.method || "GET").toUpperCase();
  const isShareable = method === "GET" && !init.body && typeof window !== "undefined";
  const readKey = isShareable ? `${getToken() || ""}|${url}` : "";
  if (isShareable) {
    const pending = inFlightReads.get(readKey);
    if (pending) return pending as Promise<T>;
  }
  const run = readApi<T>(url, path, init, softAuth, readKey);
  if (isShareable) {
    inFlightReads.set(readKey, run);
    const done = () => inFlightReads.delete(readKey);
    run.then(done, done);
  }
  return run;
}

async function readApi<T>(
  url: string,
  path: string,
  init: RequestInit,
  softAuth: boolean | undefined,
  readKey: string,
): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (!headers.has("Content-Type") && init.body) {
    headers.set("Content-Type", "application/json");
  }

  const token = getToken();
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const conditional = Boolean(readKey) && init.cache !== "no-store";
  const known = conditional ? readValidators.get(readKey) : undefined;
  if (known && !headers.has("If-None-Match")) headers.set("If-None-Match", known.etag);

  const response = await fetch(url, {
    ...init,
    headers,
  });

  if (response.status === 304 && known) {
    try {
      return JSON.parse(known.text) as T;
    } catch {
      readValidators.delete(readKey);
    }
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  if (conditional && response.ok) rememberRead(readKey, response.headers.get("etag"), text);
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!response.ok) {
    // Only force logout when a bearer token was sent and rejected (and not a soft badge poll).
    const sentAuth = headers.has("Authorization");
    if (
      response.status === 401 &&
      typeof window !== "undefined" &&
      !path.includes("/auth/login") &&
      sentAuth &&
      !softAuth &&
      softAuthDepth === 0
    ) {
      clearSession();
      const next = `${window.location.pathname}${window.location.search}`;
      if (!window.location.pathname.includes("/workspace/login")) {
        window.location.assign(`/workspace/login?next=${encodeURIComponent(next)}`);
      }
    }
    const message = String(
      (data && typeof data === "object" && "error" in data && (data as { error: unknown }).error) ||
      (data && typeof data === "object" && "message" in data && (data as { message: unknown }).message) ||
      `API Error: ${response.status}`
    );
    throw new ApiError(response.status, message, data);
  }

  return data as T;
}

export const api = {
  get: <T = any>(endpoint: string, options?: FetchApiOptions) => fetchApi<T>(endpoint, options),
  post: <T = any>(endpoint: string, body?: unknown, options?: FetchApiOptions) =>
    fetchApi<T>(endpoint, {
      ...options,
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  put: <T = any>(endpoint: string, body?: unknown, options?: FetchApiOptions) =>
    fetchApi<T>(endpoint, {
      ...options,
      method: "PUT",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  patch: <T = any>(endpoint: string, body?: unknown, options?: FetchApiOptions) =>
    fetchApi<T>(endpoint, {
      ...options,
      method: "PATCH",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  delete: <T = any>(endpoint: string, options?: FetchApiOptions) =>
    fetchApi<T>(endpoint, { ...options, method: "DELETE" }),
};

/** @deprecated Prefer getApiBaseUrl(); kept for older imports */
export const API_URL = typeof window !== "undefined" ? "/api" : BACKEND_API_ORIGIN;
