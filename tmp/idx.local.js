"use strict";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import dotenv from "dotenv";
import crypto from "crypto";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
dotenv.config();
const app = express();
const prisma = new PrismaClient();
function departmentRoleKeys(department) {
  const map = {
    "Transport Admin": ["Transport Manager", "Platform Admin"],
    "Fleet Operations": ["Fleet Operations", "Fuel Management", "Fuel Manager"],
    "Tracking Operations": ["Tracking", "Tracking Operations"],
    "Loading Operations": ["Loading", "Loading Operations"],
    "Lubricant": ["Lubricant", "Lubricant Manager", "Lubricant Operations", "Fuel Manager"],
    "Fuel Management": ["Fleet Operations", "Fuel Manager", "Lubricant"],
    "Engineering and Maintenance": ["Engineering"],
    "Parts and Store": ["Parts & Store", "Parts and Store", "Inventory", "Head of Inventory", "Store Floor Attendant"],
    "Accounts": ["Accounts", "Accountant"],
    "HR and Personnel": ["HR", "HR & Personnel", "HR and Personnel"],
    "Security": ["Security", "Gate Security", "Gate"],
    "Drivers": ["Driver"]
  };
  return map[department] || [department];
}
const JWT_SECRET = process.env.JWT_SECRET || (process.env.ALLOW_INSECURE_JWT_FALLBACK === "1" ? "karigo-super-secret-key-2026" : "");
if (!JWT_SECRET) {
  console.error("FATAL: JWT_SECRET is not set. Add it to /var/www/fleetopsx-api/.env and restart.");
  process.exit(1);
}
app.use(helmet());
const CORS_ALLOWLIST = new Set(
  (process.env.CORS_ORIGINS || "https://karigo-command-center.vercel.app,https://fleetopsx.vercel.app,http://localhost:5264,http://localhost:5173,http://127.0.0.1:5264,http://127.0.0.1:5173").split(",").map((s) => s.trim()).filter(Boolean)
);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || CORS_ALLOWLIST.has(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400
  })
);
app.use(morgan("dev"));
const jsonBody = express.json({ limit: "4mb" });
app.use(
  (req, res, next) => req.method === "POST" && /^\/api\/drivers\/[^/]+\/licence$/.test(req.path) ? next() : jsonBody(req, res, next)
);
const authenticate = (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
};
const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) return res.status(403).json({ error: "Forbidden: Insufficient privileges" });
    const held = Array.isArray(req.user.roles) ? req.user.roles : [req.user.role];
    if (!roles.some((r) => held.includes(r))) {
      return res.status(403).json({ error: "Forbidden: Insufficient privileges" });
    }
    next();
  };
};
async function partnerCompanyForUser(userId, email, role) {
  if (role !== "Customer Portals (External)") return void 0;
  const dbUser = await prisma.user.findUnique({ where: { id: userId }, select: { partnerCompanyName: true, companyLogo: true, email: true } });
  if (dbUser?.partnerCompanyName) return dbUser.partnerCompanyName;
  const domain = email.split("@")[1] || "";
  if (domain.includes("sabasteel")) return "Saba Steel";
  const label = domain.split(".")[0] || "Partner";
  return label.charAt(0).toUpperCase() + label.slice(1);
}
function samePartnerCompany(a, b) {
  const x = (a || "").trim().toLowerCase();
  const y = (b || "").trim().toLowerCase();
  return !!x && !!y && x === y;
}
function partnerCompanyFromEmailFallback(email, role) {
  if (role !== "Customer Portals (External)") return void 0;
  const domain = email.split("@")[1] || "";
  if (domain.includes("sabasteel")) return "Saba Steel";
  const label = domain.split(".")[0] || "Partner";
  return label.charAt(0).toUpperCase() + label.slice(1);
}
async function partnerCompanies() {
  const [users, trips] = await Promise.all([
    prisma.user.findMany({
      where: { role: "Customer Portals (External)" },
      select: { partnerCompanyName: true, email: true }
    }),
    prisma.trip.findMany({
      where: { NOT: { customer: null } },
      select: { customer: true },
      distinct: ["customer"]
    })
  ]);
  const out = /* @__PURE__ */ new Map();
  for (const u of users) {
    const name = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, "Customer Portals (External)") || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const row = out.get(key) || { company: name, accounts: 0, source: "Portal Account" };
    row.accounts += 1;
    out.set(key, row);
  }
  for (const t of trips) {
    const name = String(t.customer || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!out.has(key)) out.set(key, { company: name, accounts: 0, source: "Dispatch History" });
  }
  return Array.from(out.values()).sort((a, b) => a.company.localeCompare(b.company));
}
async function canonicalPartnerCompany(name) {
  const typed = String(name || "").trim();
  if (!typed) return null;
  const list = await partnerCompanies();
  const key = typed.toLowerCase();
  return list.find((p) => p.company.toLowerCase() === key)?.company || typed;
}
function userPayload(user) {
  const initials = user.name.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  const extraRoles = String(user.roles || "").split(",").map((r) => r.trim()).filter(Boolean);
  const baseRoles = user.role === "Platform Admin" ? [user.role, "Transport Manager"] : [user.role];
  const roles = Array.from(/* @__PURE__ */ new Set([...baseRoles, ...extraRoles]));
  const username = user.email.split("@")[0];
  return {
    id: user.id,
    email: user.email,
    username,
    name: user.name,
    role: user.role,
    roles,
    roleNames: roles,
    department: user.role,
    status: user.status || "Active",
    lastActive: "Just now",
    initials,
    companyId: user.tenantId || "tnt_001",
    partnerCompanyName: user.partnerCompanyName || partnerCompanyFromEmailFallback(user.email, user.role),
    companyLogo: user.companyLogo || null,
    phone: user.phone || void 0,
    passwordResetRequired: Boolean(user.passwordResetRequired)
  };
}
async function notify(category, title, body, severity = "info", audience, meta) {
  const filed = classifyNotification({ category, title, body, audience });
  const actionRoles = meta?.actionRoles ?? [];
  return prisma.notification.create({
    data: {
      category,
      title,
      body,
      severity,
      time: "Just now",
      read: false,
      audience: audience ?? null,
      module: meta?.module || filed.module,
      eventKey: meta?.eventKey ?? null,
      refId: meta?.refId ?? null,
      refLabel: meta?.refLabel ?? null,
      actionRoles,
      actionRequired: actionRoles.length > 0
    }
  });
}
const NOTIFICATION_MODULES = [
  { module: "Gate Security", match: /gate|security|checkpoint|departure|return/i },
  { module: "Tracking", match: /track|location|checkpoint|delay/i },
  { module: "Engineering", match: /engineer|work order|repair|maintenance|parts|inventory|defect/i, action: /awaiting|approval|requisition|requested/i },
  { module: "Fuel & Lubricant", match: /diesel|lubricant|fuel|tank|pump|restock|disburs/i, action: /authoriz|approval|withdraw|awaiting/i },
  { module: "HR & Personnel", match: /hr|licence|license|driver|staff|duty/i },
  { module: "Accounts", match: /expense|accounts|invoice|claim/i, action: /pending|clarification|approval/i },
  { module: "Partners", match: /partner|customer portal|request submitted/i },
  { module: "Fleet Operations", match: /dispatch|assignment|truck|tail|asset|fleet|approv|declin/i, action: /awaiting|pending|assignment needed|approval|sent back|action required/i }
];
function classifyNotification(input) {
  const haystack = [input.category, input.title, input.body].filter(Boolean).join(" ");
  for (const entry of NOTIFICATION_MODULES) {
    if (entry.match.test(haystack)) {
      return {
        module: entry.module,
        actionRequired: entry.action ? entry.action.test(haystack) : false
      };
    }
  }
  return { module: "System", actionRequired: false };
}
function unreadForUser(req) {
  const me = String(req.user?.id || "");
  return { read: false, NOT: { readBy: { has: me } } };
}
async function notificationScope(req) {
  const role = req.user?.role || "";
  if (role === "Customer Portals (External)") {
    let companyTag = null;
    try {
      const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { partnerCompanyName: true, email: true } });
      const company = u?.partnerCompanyName?.trim();
      if (company) companyTag = "Partner:" + company;
    } catch {
    }
    if (companyTag) {
      return { OR: [{ audience: null }, { audience: { contains: companyTag } }, { audience: { equals: "Partner" } }] };
    }
    return { OR: [{ audience: null }, { audience: { contains: "Partner" } }] };
  }
  const held = (Array.isArray(req.user?.roles) ? req.user.roles : [role]).filter(Boolean);
  return {
    OR: [
      { audience: null },
      ...held.map((r) => ({ audience: { contains: r } })),
      { audience: { contains: String(req.user.id) } }
    ]
  };
}
function dispatchRef(tripId) {
  const id = String(tripId || "");
  if (/^DIS-/i.test(id)) return "DIS-" + id.slice(4).toUpperCase();
  if (/^REQ-/i.test(id)) return "DIS-" + id.slice(4).toUpperCase();
  const clean = id.replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
  return "DIS-" + clean.slice(-5).padStart(5, "0");
}
const TRIP_STATUS_NOTICES = {
  "Approved": { category: "Approvals", title: "Request Approved", body: (t) => `Dispatch ${dispatchRef(t.id)} was approved and is awaiting truck assignment.`, audience: "Partner,Transport Manager,Fleet Operations", severity: "success", module: "Fleet Operations", actionRoles: ["Fleet Operations"] },
  "Scheduled": { category: "Operations", title: "Truck Assigned", body: (t) => `Dispatch ${dispatchRef(t.id)} is fully assigned (${t.truckReg} \xB7 ${t.driverName}) and scheduled for ${t.dropoff}.`, audience: "Partner,Transport Manager,Fleet Operations,Tracking,Loading", severity: "success", module: "Fleet Operations" },
  "En Route": { category: "Operations", title: "Truck Departed", body: (t) => `Dispatch ${dispatchRef(t.id)} departed \u2014 truck ${t.truckReg} is En Route to ${t.dropoff}.`, audience: "Partner,Transport Manager,Fleet Operations,Security,Tracking", severity: "info", module: "Gate Security" },
  "Delayed": { category: "Operations", title: "Dispatch Delayed", body: (t) => `Dispatch ${dispatchRef(t.id)} has been marked Delayed.`, audience: "Partner,Transport Manager,Fleet Operations,Tracking", severity: "warning", module: "Tracking", actionRoles: ["Tracking"] },
  // returning-notice-removed
  "Completed": { category: "Operations", title: "Delivery Completed", body: (t) => `Dispatch ${dispatchRef(t.id)} completed delivery to ${t.dropoff}.`, audience: "Partner,Transport Manager,Fleet Operations,Tracking", severity: "success", module: "Fleet Operations" },
  "Stopped": { category: "Approvals", title: "Request Declined", body: (t) => `Dispatch ${dispatchRef(t.id)} was declined/stopped by Transport Manager.`, audience: "Partner,Transport Manager", severity: "error", module: "Fleet Operations" }
};
app.use("/api", (req, res, next) => {
  if (req.method === "GET") return next();
  res.on("finish", () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const path = String(req.path).replace(/^\/+/, "").replace(/^api\//, "");
    const authPath = path.startsWith("auth/");
    if (authPath && path !== "auth/logout") return;
    (async () => {
      const segs = path.split("/").filter(Boolean);
      const byId = /:|id$/i.test(segs[segs.length - 1] || "") || req.params?.id;
      const moduleMap = {
        trips: "Dispatch",
        users: "Accounts",
        drivers: "HR",
        trucks: "Fleet",
        tails: "Fleet",
        gate: "Security",
        tracking: "Tracking",
        expenses: "Accounts",
        fuel: "Fuel",
        lubricant: "Lubricant",
        "fuel-prices": "Fuel",
        inventory: "Inventory",
        "inventory-requisitions": "Inventory",
        procurement: "Procurement",
        "work-orders": "Engineering",
        notifications: "Comms",
        conversations: "Comms",
        tenants: "Platform",
        audit: "Platform",
        "login-reports": "Platform"
      };
      const moduleName = moduleMap[segs[0]] || segs[0] || "System";
      const verbMap = { POST: "Created", PATCH: "Updated", PUT: "Updated", DELETE: "Deleted" };
      const action = authPath ? "Logged Out" : (verbMap[req.method] || req.method) + " " + moduleName;
      const recordRef = req.body && (req.body.name || req.body.title || req.body.customerConsignee || req.body.defect) || req.params && req.params.id || segs[segs.length - 1] || req.path;
      await prisma.auditLog.create({
        data: {
          user: req.user?.name || req.user?.email || "Anonymous",
          module: moduleName,
          action,
          record: String(recordRef).slice(0, 120),
          device: "Web",
          ip: (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "\u2014").toString()
        }
      }).catch(() => {
      });
    })().catch(() => {
    });
  });
  next();
});
const __rlBuckets = /* @__PURE__ */ new Map();
const __RL_WINDOW_MS = 6e4;
const __RL_MAX = 6;
function __rlKey(req) {
  const ip = (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
  const body = req.body || {};
  const who = String(body.email || body.username || body.identifier || "").toLowerCase().trim();
  return ip + "|" + who;
}
function __rlRateLimit(req, res, next) {
  const now = Date.now();
  const key = __rlKey(req);
  const bucket = __rlBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    __rlBuckets.set(key, { count: 1, resetAt: now + __RL_WINDOW_MS });
    return next();
  }
  bucket.count += 1;
  if (bucket.count > __RL_MAX) {
    const retry = Math.ceil((bucket.resetAt - now) / 1e3);
    res.setHeader("Retry-After", String(retry));
    return res.status(429).json({ error: "Too many attempts. Try again in " + retry + "s." });
  }
  return next();
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of __rlBuckets) if (bucket.resetAt <= now) __rlBuckets.delete(key);
}, 12e4).unref();
if (typeof app !== "undefined" && app) {
  const __credPaths = [
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/partner/login",
    "/api/auth/partner/register",
    "/api/auth/forgot-password",
    "/api/auth/reset-password",
    "/api/users/me/password",
    // AUTHSETUP:RATELIMITED — the bootstrap endpoint is unauthenticated by
    // design (it creates the first admin), so it needs the same attempt
    // throttle as every other credential-writing route.
    "/api/auth/setup"
  ];
  const __rlWrapped = /* @__PURE__ */ new Set();
  for (const p of __credPaths) {
    if (__rlWrapped.has(p)) continue;
    app.post(p, __rlRateLimit);
    __rlWrapped.add(p);
  }
}
app.post("/api/auth/setup", async (_req, res) => {
  try {
    const existingAdmin = await prisma.user.findFirst({ where: { role: "Platform Admin" } });
    if (existingAdmin) return res.status(400).json({ error: "Admin already exists" });
    const hashedPassword = await bcrypt.hash("Admin@2026", 10);
    const admin = await prisma.user.create({
      data: { email: "admin@fleetopsx.com", password: hashedPassword, name: "System Admin", role: "Platform Admin" }
    });
    res.json({ message: "Admin created successfully", email: admin.email });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});
app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body?.email || req.body?.username || "").trim().toLowerCase();
  const { password } = req.body || {};
  try {
    if (!email || !password) return res.status(400).json({ error: "Email and password required" });
    let user = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
    const __loginIp = (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "\u2014").toString().split(",")[0].trim() || "\u2014";
    const __loginDevice = /android|iphone|ipad|mobile/i.test(String(req.headers["user-agent"] || "")) ? "Mobile" : "Web";
    const __reportFailed = (name, role, ip, device) => void prisma.loginReport.create({
      data: { userId: "", name: String(name).slice(0, 120), role, status: "Failed", ip, device }
    }).catch(() => {
    });
    if (!user && !String(req.body?.email || req.body?.username || "").includes("@")) {
      const wantedDept = String(req.body?.department || "").trim();
      const wantedRoles = wantedDept ? departmentRoleKeys(wantedDept) : null;
      const candidates = await prisma.user.findMany({
        where: { email: { startsWith: `${email}@`, mode: "insensitive" }, status: "Active" },
        orderBy: { createdAt: "asc" }
      });
      const holdsWanted = (u) => {
        const own = String(u.roles || "").split(",").map((r) => r.trim()).filter(Boolean).concat([u.role]);
        return wantedRoles ? own.some((r) => wantedRoles.includes(r)) : true;
      };
      const pool = wantedDept ? candidates.filter(holdsWanted) : candidates;
      if (wantedDept && pool.length === 0) {
        __reportFailed(email, "No Department", __loginIp, __loginDevice);
        return res.status(403).json({ error: `None of the accounts using username "${email}" belong to ${wantedDept}. Pick the department on your credentials, or leave the department blank.` });
      }
      for (const candidate of pool) {
        if (await bcrypt.compare(password, candidate.password)) {
          user = candidate;
          break;
        }
      }
      if (!user && candidates.length > 0) {
        __reportFailed(email, "Invalid Credentials", __loginIp, __loginDevice);
        return res.status(401).json({ error: "Invalid credentials" });
      }
    }
    if (!user) {
      __reportFailed(email, "Unknown Account", __loginIp, __loginDevice);
      return res.status(401).json({ error: "Invalid credentials" });
    }
    if (user.status === "Suspended") {
      __reportFailed(user.name, "Suspended", __loginIp, __loginDevice);
      return res.status(401).json({ error: "Your account has been suspended. Contact your administrator." });
    }
    if (user.status === "Deleted") {
      __reportFailed(user.name, "Deleted Account", __loginIp, __loginDevice);
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      __reportFailed(user.name, "Invalid Credentials", __loginIp, __loginDevice);
      return res.status(401).json({ error: "Invalid credentials" });
    }
    if (user.role === "Customer Portals (External)" && !user.partnerCompanyName) {
      const derived = await partnerCompanyForUser(user.id, user.email, user.role);
      if (derived) {
        await prisma.user.update({ where: { id: user.id }, data: { partnerCompanyName: derived } }).catch(() => {
        });
        user = { ...user, partnerCompanyName: derived };
      }
    }
    const rolesArr = String(user.roles || "").split(",").map((r) => r.trim()).filter(Boolean);
    const allRoles = Array.from(/* @__PURE__ */ new Set([user.role, ...rolesArr]));
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, roles: allRoles, name: user.name }, JWT_SECRET, { expiresIn: "30d" });
    await prisma.loginReport.create({
      data: { userId: user.id, name: user.name, role: user.role, status: "Success", ip: __loginIp, device: __loginDevice }
    });
    res.json({ token, user: userPayload(user) });
  } catch {
    res.status(500).json({ error: "Server error" });
  }
});
app.post("/api/auth/logout", authenticate, async (req, res) => {
  try {
    await prisma.loginReport.create({
      data: {
        userId: req.user.id,
        name: req.user.name || "",
        role: req.user.role || "",
        status: "Logout",
        ip: (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "\u2014").toString().split(",")[0].trim() || "\u2014",
        device: /android|iphone|ipad|mobile/i.test(String(req.headers["user-agent"] || "")) ? "Mobile" : "Web"
      }
    });
  } catch {
  }
  res.json({ ok: true });
});
async function sysTrail(module, action, record) {
  try {
    await prisma.auditLog.create({
      data: {
        user: "System",
        module,
        action,
        record: String(record).slice(0, 240),
        device: "Server",
        ip: "internal"
      }
    });
  } catch {
  }
}
app.get("/api/auth/me", authenticate, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (user && user.role === "Customer Portals (External)" && !user.partnerCompanyName) {
    const derived = await partnerCompanyForUser(user.id, user.email, user.role);
    if (derived) await prisma.user.update({ where: { id: user.id }, data: { partnerCompanyName: derived } });
  }
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user: userPayload(user) });
});
app.get("/api/users", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (_req, res) => {
  const rows = await prisma.user.findMany({ orderBy: { createdAt: "desc" } });
  const latestLogins = await prisma.loginReport.groupBy({ by: ["userId"], _max: { timestamp: true } });
  const lastLoginByUser = new Map(latestLogins.map((r) => [r.userId, r._max.timestamp]));
  res.json(rows.map((u) => ({
    ...userPayload(u),
    lastActive: lastLoginByUser.get(u.id) ? String(lastLoginByUser.get(u.id)) : "Never"
  })));
});
app.post("/api/users", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (req, res) => {
  try {
    const b = req.body || {};
    const firstName2 = String(b.firstName ?? "").trim();
    const surname = String(b.surname ?? "").trim();
    const name = String(b.name ?? [firstName2, surname].filter(Boolean).join(" ")).trim();
    const username = String(b.username ?? "").trim();
    const email = String(b.email ?? (username ? `${username}@petrolline.fleetopsx.com` : "")).trim().toLowerCase();
    const rolesList = Array.isArray(b.roles) && b.roles.length ? b.roles.map((r) => String(r).trim()).filter(Boolean) : [];
    const role = b.role || rolesList[0] || "Transport Manager";
    const password = b.password || "ChangeMe@2026";
    const tenantId = b.tenantId || b.companyId || null;
    const isPartnerUser = role === "Customer Portals (External)";
    let partnerCompanyName = isPartnerUser ? String(b.partnerCompanyName || b.company || b.companyName || b.name || "").trim().replace(/\s+/g, " ") || null : null;
    if (partnerCompanyName) {
      const canonicalCompany = await prisma.user.findFirst({
        where: { role: "Customer Portals (External)", partnerCompanyName: { equals: partnerCompanyName, mode: "insensitive" } },
        orderBy: { createdAt: "asc" },
        select: { partnerCompanyName: true }
      });
      if (canonicalCompany?.partnerCompanyName) partnerCompanyName = canonicalCompany.partnerCompanyName;
    }
    const companyLogo = isPartnerUser ? typeof b.companyLogo === "string" ? b.companyLogo : null : null;
    if (!name || !email || !email.includes("@")) {
      return res.status(400).json({ error: "Name and a valid email are required to create a user." });
    }
    const __createProblem = __passwordProblem(password);
    if (__createProblem) return res.status(400).json({ error: __createProblem });
    let usernameConflict = null;
    if (username) {
      const clash = await prisma.user.findMany({
        where: { email: { startsWith: `${username}@`, mode: "insensitive" }, status: "Active", NOT: { email: { equals: email, mode: "insensitive" } } },
        select: { email: true, role: true, name: true },
        take: 3
      });
      if (clash.length) usernameConflict = clash;
    }
    const existing = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
    if (existing) {
      return res.status(409).json({ error: `A user with this email already exists${username ? ` \u2014 try a different username (e.g. ${username}2)` : ""}` });
    }
    const hashed = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: {
        email,
        name,
        role,
        roles: rolesList.length ? rolesList.join(",") : null,
        password: hashed,
        phone: b.phone,
        tenantId,
        status: b.status || "Active",
        passwordResetRequired: b.passwordResetRequired !== false,
        partnerCompanyName,
        companyLogo
      }
    });
    const seededLoadingSites = isPartnerUser ? await seedDefaultPartnerSites(partnerCompanyName).catch(() => []) : [];
    void notify("Compliance", "New Staff Account", `Account created for ${user.name} (${user.role}). A first-login password reset is required.`, "success", "Transport Manager,Platform Admin,HR", { module: "HR & Personnel", eventKey: "staff.created", refId: user.id, refLabel: user.name });
    res.json({ ...userPayload(user), seededLoadingSites, usernameConflict });
  } catch (err) {
    const code = err?.code;
    if (code === "P2002") {
      return res.status(409).json({ error: "A user with this email already exists \u2014 try another username." });
    }
    console.error("POST /api/users failed:", err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
app.patch("/api/users/:id", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (req, res) => {
  try {
    const ALLOWED_USER_FIELDS = ["name", "role", "roles", "phone", "tenantId", "status", "password", "passwordResetRequired", "partnerCompanyName", "companyLogo"];
    const data = {};
    for (const key of ALLOWED_USER_FIELDS) {
      if (req.body?.[key] !== void 0) data[key] = req.body[key];
    }
    if (Array.isArray(data.roles)) data.roles = data.roles.join(",");
    const changingAccess = data.role !== void 0 || data.roles !== void 0 || data.status !== void 0;
    if (changingAccess && req.params.id === String(req.user?.id || "")) {
      return res.status(403).json({ error: "You cannot change your own role, roles or status on this account \u2014 ask another admin." });
    }
    let generatedTempPassword;
    if (req.body?.resetPassword === true) {
      const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: "User not found" });
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
      let suffix = "";
      for (let i = 0; i < 10; i++) suffix += chars[crypto.randomInt(chars.length)];
      generatedTempPassword = `Fx-${suffix}!9`;
      data.password = generatedTempPassword;
      data.passwordResetRequired = true;
    }
    if (data.password) {
      const __resetProblem = __passwordProblem(data.password);
      if (__resetProblem) return res.status(400).json({ error: __resetProblem });
      const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
      if (existing?.password && await bcrypt.compare(String(data.password), existing.password)) {
        return res.status(400).json({ error: "New password must be different from your current password." });
      }
      data.password = await bcrypt.hash(data.password, 10);
      if (data.passwordResetRequired === void 0) data.passwordResetRequired = true;
      void notify("Compliance", "Password Reset", `A new temporary password was issued for ${existing?.name || "your account"}. Please change it on next login.`, "warning", "Transport Manager,Platform Admin,HR", { module: "Accounts", eventKey: "account.password_reset" });
    }
    const user = await prisma.user.update({ where: { id: req.params.id }, data });
    if (data.status === "Suspended") {
      void notify("Compliance", "Account Suspended", ` ${user.name}'s account was suspended. Login access is revoked until reactivated.`, "error", "Transport Manager,Platform Admin,HR", { module: "Accounts", eventKey: "account.suspended" });
    }
    const payload = userPayload(user);
    if (generatedTempPassword) payload.tempPassword = generatedTempPassword;
    res.json(payload);
  } catch (err) {
    console.error(`PATCH /api/users/${req.params?.id} failed:`, err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
app.delete("/api/users/:id", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  try {
    await prisma.user.update({ where: { id: req.params.id }, data: { status: "Deleted" } });
    res.status(204).end();
  } catch (e) {
    if (String(e?.code) === "P2025") return res.status(404).json({ error: "User not found" });
    throw e;
  }
});
app.get("/api/users/username-conflicts", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (_req, res) => {
  const users = await prisma.user.findMany({ where: { status: "Active" }, select: { name: true, email: true, role: true, roles: true, createdAt: true }, orderBy: { createdAt: "asc" } });
  const byLocal = /* @__PURE__ */ new Map();
  for (const u of users) {
    const local = String(u.email || "").split("@")[0]?.toLowerCase();
    if (!local) continue;
    byLocal.set(local, [...byLocal.get(local) || [], u]);
  }
  const conflicts = [...byLocal.entries()].filter(([, list]) => list.length > 1).map(([local, list]) => ({ username: local, accounts: list }));
  res.json({ conflicts });
});
const __BLOCKED = /* @__PURE__ */ new Set([
  "password",
  "password1",
  "password123",
  "123456",
  "1234567",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty",
  "qwerty123",
  "abc123",
  "abc123456",
  "letmein",
  "welcome",
  "welcome1",
  "admin123",
  "admin@2026",
  "petroline",
  "petroline1",
  "petroline@2026",
  "iloveyou",
  "monkey",
  "dragon",
  "football",
  "passw0rd",
  "p@ssw0rd",
  "trustno1",
  "fleetopsx",
  "karigo"
]);
function __passwordProblem(pw) {
  const value = String(pw ?? "");
  if (value.length < 10) return "Password must be at least 10 characters long.";
  if (__BLOCKED.has(value.toLowerCase())) return "That password is too common \u2014 choose a longer, less predictable one.";
  if (/(.)\1{3,}/.test(value)) return "Password must not repeat the same character more than three times.";
  return null;
}
app.patch("/api/users/me/password", authenticate, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  try {
    const __pwProblem = __passwordProblem(newPassword);
    if (__pwProblem) {
      return res.status(400).json({ error: __pwProblem });
    }
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });
    const sameAsCurrent = currentPassword && await bcrypt.compare(String(currentPassword), user.password);
    if (currentPassword && !sameAsCurrent) {
      return res.status(400).json({ error: "Current password is incorrect." });
    }
    if (sameAsCurrent && String(newPassword) === String(currentPassword)) {
      return res.status(400).json({ error: "New password must be different from your current password." });
    }
    const hashed = await bcrypt.hash(String(newPassword), 10);
    await prisma.user.update({ where: { id: user.id }, data: { password: hashed, passwordResetRequired: false } });
    res.json({ ok: true });
  } catch (err) {
    console.error("PATCH /api/users/me/password failed:", err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
app.get("/api/tenants", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (_req, res) => {
  res.json(await prisma.tenant.findMany({ orderBy: { joinedAt: "desc" } }));
});
app.get("/api/tenants/slug/:slug", async (req, res) => {
  const tenant = await prisma.tenant.findFirst({
    where: { OR: [{ tenantSlug: req.params.slug }, { domain: req.params.slug }] }
  });
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  res.json(tenant);
});
app.post("/api/tenants", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  const { name, domain, logo, tenantSlug, status } = req.body;
  const tenant = await prisma.tenant.create({
    data: {
      name,
      domain,
      logo,
      tenantSlug: tenantSlug || domain,
      status: status || "Active"
    }
  });
  res.json(tenant);
});
app.patch("/api/tenants/:id", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  res.json(await prisma.tenant.update({ where: { id: req.params.id }, data: req.body }));
});
app.delete("/api/tenants/:id", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  await prisma.tenant.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
app.get("/api/trips", authenticate, async (req, res) => {
  const isPartner = req.user.role === "Customer Portals (External)";
  let partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (isPartner && partnerName) {
    const canonical = await prisma.user.findFirst({
      where: { role: "Customer Portals (External)", partnerCompanyName: { equals: partnerName, mode: "insensitive" }, id: { not: req.user.id } },
      orderBy: { createdAt: "asc" },
      select: { partnerCompanyName: true }
    });
    if (canonical?.partnerCompanyName) partnerName = canonical.partnerCompanyName;
  }
  const filter = isPartner && partnerName ? { customer: { equals: partnerName, mode: "insensitive" } } : {};
  res.json(await prisma.trip.findMany({ where: filter, orderBy: { createdAt: "desc" } }));
});
app.post("/api/trips", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Tracking", "Customer Portals (External)"), async (req, res) => {
  const isPartner = req.user.role === "Customer Portals (External)";
  const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  const onBehalfRaw = isPartner ? "" : String(req.body?.onBehalfOfPartner || req.body?.requestedForPartner || "").trim();
  const onBehalfCompany = onBehalfRaw ? await canonicalPartnerCompany(onBehalfRaw) : null;
  const raisedForPartner = !isPartner && !!onBehalfCompany;
  const raisedForCustomer = !isPartner && !raisedForPartner ? String(req.body.customer || "").trim() || null : null;
  const data = {
    driverName: req.body.driverName || "Unassigned",
    truckReg: req.body.truckReg || "Unassigned",
    tailType: req.body.tailType || null,
    // Partner requests carry their own truck type — the assignment PATCH below
    // writes tailType and must never clobber what was requested.
    requestedTruckType: req.body.requestedTruckType || req.body.truckType || req.body.tailType || null,
    pickup: req.body.pickup || "",
    dropoff: req.body.dropoff || "",
    // Optional: the street address at the destination, as the partner typed it.
    dropoffAddress: req.body.dropoffAddress || null,
    customerConsignee: req.body.customerConsignee || "",
    customer: isPartner ? partnerName : raisedForPartner ? onBehalfCompany : raisedForCustomer,
    cargo: req.body.cargo || "",
    loadingSite: req.body.loadingSite || null,
    tailNumber: req.body.tailNumber || null,
    // A request raised FOR a partner enters the lifecycle pending, exactly as
    // if the partner had raised it — it is a request, not a private draft.
    // PARTNER-LOCK (B6): a partner can never start its own dispatch lifecycle
    // however the client sends the payload — its request always enters as
    // 'Requested' and waits for the Transport Manager.
    status: isPartner ? "Requested" : req.body.status || (raisedForPartner ? "Requested" : "Draft")
  };
  if (raisedForPartner) {
    data.directCosts = {
      raisedOnBehalf: {
        company: onBehalfCompany,
        by: req.user?.name || req.user?.email || "Transport Manager",
        role: req.user?.role || "Transport Manager",
        at: (/* @__PURE__ */ new Date()).toISOString()
      }
    };
  }
  const trip = await prisma.trip.create({ data });
  if (raisedForPartner) {
    void notify(
      "Approvals",
      "New Delivery Request",
      `${onBehalfCompany} requested a ${data.tailType || "truck"} for ${data.customerConsignee || "a customer"} to ${data.dropoff} (raised by ${req.user?.name || "the Transport Manager"}).`,
      "info",
      `Partner:${onBehalfCompany},Transport Manager,Fleet Operations`,
      { module: "Partners", eventKey: "request.submitted_on_behalf", refId: trip.id, refLabel: dispatchRef(trip.id), actionRoles: ["Transport Manager", "Fleet Operations"] }
    );
  } else if (isPartner) {
    void notify("Approvals", "New Delivery Request", `${partnerName} requested a ${data.tailType || "truck"} for ${data.customerConsignee || "a customer"} to ${data.dropoff}.`, "info", "Transport Manager,Fleet Operations", { module: "Partners", eventKey: "request.submitted", refId: trip.id, refLabel: dispatchRef(trip.id), actionRoles: ["Transport Manager"] });
    void notify("Approvals", "Request Received", `We received your delivery request ${dispatchRef(trip.id)} \u2014 ${data.tailType || "truck"} for ${data.customerConsignee || "your customer"} to ${data.dropoff}. The Transport Manager will review it and you will be notified at every step.`, "info", `Partner:${partnerName}`, { module: "Partners", eventKey: "request.received", refId: trip.id, refLabel: dispatchRef(trip.id) });
  } else {
    void notify("Operations", "Dispatch Created", `Dispatch ${dispatchRef(trip.id)} created for ${data.customer || "internal operations"} (${data.pickup} \u2192 ${data.dropoff}).`, "info", "Transport Manager,Fleet Operations", { module: "Fleet Operations", eventKey: "dispatch.created", refId: trip.id, refLabel: dispatchRef(trip.id) });
  }
  res.json(trip);
});
app.get("/api/partners", authenticate, async (_req, res) => {
  try {
    res.json(await partnerCompanies());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/trips/:id", authenticate, async (req, res) => {
  const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
  if (!trip) return res.status(404).json({ error: "Trip not found" });
  const isPartner = req.user.role === "Customer Portals (External)";
  const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (isPartner && !samePartnerCompany(trip.customer, partnerName)) return res.status(403).json({ error: "Forbidden" });
  res.json(trip);
});
app.patch("/api/trips/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Security", "Tracking", "Customer Portals (External)"), async (req, res) => {
  const isPartner = req.user.role === "Customer Portals (External)";
  const PARTNER_EDITABLE_TRIP_FIELDS = [
    "requestedTruckType",
    "pickup",
    "dropoff",
    "customerConsignee",
    "cargo",
    "loadingSite",
    "dropoffAddress",
    // A partner may clear the TM's note once they have corrected the request.
    "partnerNote"
  ];
  const PARTNER_EDITABLE_STATUSES = ["Requested", "Awaiting Approval"];
  if (isPartner) {
    const existing = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "Request not found" });
    const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
    if (!samePartnerCompany(existing.customer, partnerName)) {
      return res.status(403).json({ error: "You can only modify requests raised by your own company." });
    }
    if (!PARTNER_EDITABLE_STATUSES.includes(existing.status)) {
      return res.status(403).json({ error: "This request can no longer be modified \u2014 it has already been processed." });
    }
  }
  const ALLOWED_TRIP_FIELDS = isPartner ? PARTNER_EDITABLE_TRIP_FIELDS : ["driverName", "truckReg", "requestedTruckType", "tailType", "pickup", "dropoff", "dropoffAddress", "customerConsignee", "customer", "cargo", "loadingSite", "revenue", "status", "directCosts", "tailNumber", "sendBackReason", "partnerNote", "estimatedDate", "startTime", "estimatedDays", "eta", "gateOutBy", "gateInBy"];
  const raw = { ...req.body };
  const data = {};
  for (const key of ALLOWED_TRIP_FIELDS) {
    if (raw[key] !== void 0) data[key] = raw[key];
  }
  if (Array.isArray(data.loadingSite)) {
    data.loadingSite = data.loadingSite.filter(Boolean).join(", ") || null;
  }
  const before = await prisma.trip.findUnique({ where: { id: req.params.id } });
  if (before && before.status === "Stopped" && data.status !== void 0 && data.status !== "Stopped") {
    const mayReopen = !isPartner && data.status === "Requested" && ["Transport Manager", "Platform Admin"].includes(req.user.role);
    if (!mayReopen) {
      return res.status(409).json({
        error: 'This request was declined and is closed \u2014 it cannot be set to "' + data.status + '". The Transport Manager can return it to the customer to re-raise instead.'
      });
    }
  }
  const gateActor = (() => {
    const direct = String(req.user?.name || "").trim();
    if (direct) return direct;
    const raw2 = String(req.user?.roles || req.user?.role || "").trim();
    const first = raw2.split(",")[0]?.trim();
    return first ? first.replace(/\b\w/g, (c) => c.toUpperCase()) : "Security";
  })();
  const completingNow = data.status === "Completed" && before && before.status !== "Completed";
  if (completingNow) {
    data.gateInBy = gateActor;
    if (!String(before.eta || data.eta || "").trim()) data.eta = data.eta || autoStamp(/* @__PURE__ */ new Date());
    const dcAudit = data.directCosts && typeof data.directCosts === "object" ? { ...data.directCosts } : before.directCosts && typeof before.directCosts === "object" ? { ...before.directCosts } : {};
    dcAudit.returnedBy = {
      by: gateActor,
      role: req.user?.role || "",
      at: (/* @__PURE__ */ new Date()).toISOString(),
      via: "trip-status-change"
    };
    data.directCosts = dcAudit;
    void notify(
      "Security",
      "Return logged outside the gate",
      dispatchRef(before.id) + " was completed (" + gateActor + ", " + String(req.user?.role || "") + "). If the truck is not physically back, restore it from this dispatch.",
      "warning",
      "Transport Manager,Platform Admin,Security",
      { module: "Gate Security", eventKey: "gate.remote_return", refId: before.id, refLabel: dispatchRef(before.id), actionRoles: ["Transport Manager"] }
    );
  }
  const isGateAccount = ["Security", "Gate Security", "Gate"].includes(String(req.user?.role || "")) || /(^|,)(security|gate)(,|$)/i.test(String(req.user?.roles || ""));
  if (isGateAccount && before && before.status !== data.status) {
    if (data.status === "En Route") {
      data.gateOutBy = gateActor;
      if (!String(before.startTime || "").trim()) data.startTime = data.startTime || autoStamp(/* @__PURE__ */ new Date());
    }
    if (data.status === "Completed") {
      data.gateInBy = gateActor;
      if (!String(before.eta || "").trim()) data.eta = data.eta || autoStamp(/* @__PURE__ */ new Date());
    }
  }
  if (data.status === "Scheduled" && before) {
    const ownReg = String(data.truckReg ?? before.truckReg ?? "").trim();
    if (ownReg) {
      const ownKeys = truckKeysOf({ truckReg: ownReg, tailNumber: String(data.tailNumber ?? before.tailNumber ?? "") });
      const openSiblings = await prisma.trip.findMany({
        where: {
          id: { not: before.id },
          status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed"] }
        },
        select: { id: true, truckReg: true, driverName: true, status: true, tailNumber: true }
      });
      const clash = openSiblings.filter((t) => truckKeysOf(t).some((k) => ownKeys.includes(k)));
      if (clash.length) {
        const listing = clash.map((t) => dispatchRef(t.id) + " (" + t.status + (t.driverName ? " \xB7 " + t.driverName : "") + ", " + String(t.truckReg) + ")").join("; ");
        return res.status(409).json({
          error: clash.length === 1 ? "This truck already carries an open dispatch \u2014 " + listing + ". Close or reassign that dispatch before scheduling another on the same truck." : clash.length + " open dispatches already name this truck \u2014 " + listing + ". Close or reassign them before scheduling another on the same truck.",
          conflict: clash.map((t) => t.id)
        });
      }
    }
  }
  if (!isPartner && before && (data.truckReg !== void 0 || data.tailNumber !== void 0)) {
    const newReg = String(data.truckReg ?? before.truckReg ?? "").trim();
    const newTail = String(data.tailNumber ?? before.tailNumber ?? "").trim();
    const regChanged = Boolean(newReg) && newReg !== String(before.truckReg ?? "").trim();
    const tailChanged = Boolean(newTail) && newTail !== String(before.tailNumber ?? "").trim();
    if (regChanged || tailChanged) {
      const regHeadToken = TRUCK_KEY(String(newReg).split("/")[0] || "");
      const regTailToken = TRUCK_KEY(String(newReg).includes("/") ? String(newReg).split("/")[1] : "");
      const tailToken = TRUCK_KEY(newTail);
      const [trucks, tails] = await Promise.all([prisma.truck.findMany(), prisma.tail.findMany()]);
      const headRow = regHeadToken ? trucks.find((t) => TRUCK_KEY(t.cabId) === regHeadToken || TRUCK_KEY(t.registration) === regHeadToken) : void 0;
      const tailRow = tailToken || regTailToken ? tails.find((t) => TRUCK_KEY(t.number) === (tailToken || regTailToken)) : void 0;
      if (headRow || tailRow) {
        const openSiblings = await prisma.trip.findMany({
          where: {
            id: { not: before.id },
            status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed"] }
          },
          select: { id: true, truckReg: true, driverName: true, status: true, tailNumber: true }
        });
        const heldKeys = /* @__PURE__ */ new Set();
        if (headRow) {
          heldKeys.add(TRUCK_KEY(headRow.cabId));
          heldKeys.add(TRUCK_KEY(headRow.registration));
        }
        const tailHeldKey = tailRow ? TRUCK_KEY(tailRow.number) : "";
        const tailHeldBy = (t) => {
          if (!tailHeldKey) return false;
          const own = [t.tailNumber, String(t.truckReg || "").split("/")[1]].map((v) => TRUCK_KEY(v)).filter(Boolean);
          return own.includes(tailHeldKey);
        };
        const headHeldBy = (t) => Boolean(headRow) && truckKeysOf(t).some((k) => heldKeys.has(k));
        const blocking = openSiblings.filter((t) => headHeldBy(t) || tailHeldBy(t));
        if (blocking.length) {
          const headBlocked = blocking.some((t) => headHeldBy(t));
          const who = headBlocked ? "Truck " + String(headRow.cabId || headRow.registration) + (headRow.registration ? " (" + headRow.registration + ")" : "") : "Tail " + String(tailRow.number);
          const listing = blocking.slice(0, 3).map((t) => dispatchRef(t.id) + " (" + t.status + (t.driverName ? " \xB7 " + t.driverName : "") + ", " + String(t.truckReg) + ")").join("; ");
          return res.status(409).json({
            error: who + " is already held by an open dispatch \u2014 " + listing + ". Close or reassign that dispatch first, or pick another " + (headBlocked ? "truck" : "tail") + ". The assignment was not saved.",
            conflict: blocking.map((t) => t.id)
          });
        }
      }
    }
  }
  if (isGateAccount && data.status === "Stopped" && before && ["Scheduled", "En Route", "Loaded"].includes(before.status)) {
    data.gateOutBy = gateActor;
    data.gateInBy = null;
    data.eta = null;
    void notify("Security", "Truck Stopped At Gate", `Dispatch ${dispatchRef(before.id)} was stopped at the gate by ${gateActor} (asset/crew problem). The Transport Manager must re-approve before it can leave.`, "warning", "Transport Manager,Platform Admin,Fleet Operations", {
      module: "Gate Security",
      eventKey: "gate.stopped",
      refId: before.id,
      refLabel: dispatchRef(before.id),
      actionRoles: ["Transport Manager"]
    });
  }
  if (isGateAccount && data.status === "Delayed" && before && ["En Route", "Loaded"].includes(before.status)) {
    data.gateInBy = gateActor;
  }
  const trip = await prisma.trip.update({ where: { id: req.params.id }, data });
  const movingHome = String(trip.status) === "Completed";
  const movingOut = ["En Route", "Loaded", "Offloading", "Returning", "Delayed"].includes(String(trip.status));
  if (movingHome) {
    void coupleTruckRegistry(trip, "home");
    void coupleTailRegistry(trip, "home");
  } else if (movingOut) {
    void coupleTruckRegistry(trip, "out");
    void coupleTailRegistry(trip, "out");
  }
  if (String(trip.status) === "Completed" && before && before.status !== "Completed" && trip.driverName) {
    try {
      await prisma.driver.updateMany({
        where: { name: trip.driverName, status: { in: ["On Trip", "Active"] } },
        data: { status: "Active" }
      });
    } catch (e) {
      console.error("return could not free the driver:", e?.message || e);
    }
  }
  if (trip.status === "Scheduled" && !trip.dispatchedAt) {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { dispatchedAt: /* @__PURE__ */ new Date() } });
    trip.dispatchedAt = stamped.dispatchedAt;
  }
  if (trip.status === "Approved" && !trip.approvedAt) {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { approvedAt: /* @__PURE__ */ new Date() } });
    trip.approvedAt = stamped.approvedAt;
  }
  const assignmentWritten = raw.driverName !== void 0 || raw.truckReg !== void 0 || raw.tailNumber !== void 0;
  if (assignmentWritten && !trip.assignedAt && trip.status !== "Requested" && trip.status !== "Draft") {
    const stamped = await prisma.trip.update({ where: { id: trip.id }, data: { assignedAt: /* @__PURE__ */ new Date() } });
    trip.assignedAt = stamped.assignedAt;
  }
  const notice = TRIP_STATUS_NOTICES[trip.status];
  const noticeMeta = notice;
  if (notice && before && before.status !== trip.status) {
    const audience = notice.audience.includes("Partner") && trip.customer ? notice.audience + ",Partner:" + trip.customer : notice.audience;
    void notify(notice.category, notice.title, notice.body(trip), notice.severity, audience, {
      module: noticeMeta.module,
      eventKey: "dispatch." + String(trip.status).toLowerCase(),
      refId: trip.id,
      refLabel: dispatchRef(trip.id),
      actionRoles: noticeMeta.action ?? []
    });
  }
  res.json(trip);
});
app.delete("/api/trips/:id", authenticate, async (req, res) => {
  const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
  if (!trip) return res.status(404).json({ error: "Trip not found" });
  const isPartner = req.user.role === "Customer Portals (External)";
  if (isPartner) {
    const partnerName = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
    if (!samePartnerCompany(trip.customer, partnerName) || !["Requested", "Awaiting Approval"].includes(trip.status)) {
      return res.status(403).json({ error: "Only pending requests you created can be deleted." });
    }
  } else if (req.user.role !== "Platform Admin") {
    return res.status(403).json({ error: "Forbidden: Insufficient privileges" });
  }
  await prisma.trip.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
app.get("/api/expenses", authenticate, async (_req, res) => {
  res.json(await prisma.expense.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/expenses", authenticate, authorize("Transport Manager", "Platform Admin", "Accounts", "Fleet Operations", "HR"), async (req, res) => {
  const ALLOWED_EXPENSE_FIELDS = ["requester", "department", "type", "category", "amount", "description", "status"];
  const data = {};
  for (const key of ALLOWED_EXPENSE_FIELDS) if (req.body?.[key] !== void 0) data[key] = req.body[key];
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: "amount must be a non-negative number" });
  data.amount = amount;
  res.json(await prisma.expense.create({ data }));
});
app.patch("/api/expenses/:id", authenticate, authorize("Transport Manager", "Platform Admin", "Accounts", "Fleet Operations", "HR"), async (req, res) => {
  const existing = await prisma.expense.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Expense not found" });
  const ALLOWED_EXPENSE_FIELDS = ["requester", "department", "type", "category", "amount", "description", "status"];
  const data = {};
  for (const key of ALLOWED_EXPENSE_FIELDS) if (req.body?.[key] !== void 0) data[key] = req.body[key];
  if (data.amount !== void 0) {
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: "amount must be a non-negative number" });
    data.amount = amount;
  }
  res.json(await prisma.expense.update({ where: { id: req.params.id }, data }));
});
app.get("/api/work-orders", authenticate, async (_req, res) => {
  res.json(await prisma.workOrder.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/work-orders", authenticate, authorize("Engineering", "Platform Admin", "Transport Manager", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const truckReg = String(req.body?.truckReg || "").trim();
  const defect = String(req.body?.defect || "").trim();
  if (!truckReg) return res.status(400).json({ error: "Name the truck this job is for." });
  if (!defect) return res.status(400).json({ error: "Log the defect the workshop must fix." });
  const ALLOWED_WO_FIELDS = ["truckReg", "defect", "category", "priority", "mechanic", "reportedBy", "cost", "notes", "status", "severity", "inspectedBy", "startedAt", "estimatedReadyAt", "completedAt"];
  const data = {};
  for (const key of ALLOWED_WO_FIELDS) if (req.body?.[key] !== void 0) data[key] = req.body[key];
  res.json(await prisma.workOrder.create({ data }));
});
app.patch("/api/work-orders/:id", authenticate, authorize("Engineering", "Platform Admin", "Transport Manager", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const ALLOWED_WO_FIELDS = ["truckReg", "defect", "category", "priority", "mechanic", "reportedBy", "cost", "notes", "status", "severity", "inspectedBy", "startedAt", "estimatedReadyAt", "completedAt"];
  if (req.body?.cost !== void 0 && (!Number.isFinite(Number(req.body.cost)) || Number(req.body.cost) < 0)) {
    return res.status(400).json({ error: "cost must be a non-negative number" });
  }
  if (req.body?.status !== void 0 && !["Reported", "Diagnosing", "Awaiting Parts", "Repairing", "Testing", "Completed", "Cancelled"].includes(String(req.body.status))) {
    return res.status(400).json({ error: "Unknown work-order status: " + String(req.body.status) });
  }
  const data = {};
  if (req.body?.status === "Completed" && !req.body?.completedAt) data.completedAt = /* @__PURE__ */ new Date();
  for (const key of ALLOWED_WO_FIELDS) if (req.body?.[key] !== void 0) data[key] = req.body[key];
  res.json(await prisma.workOrder.update({ where: { id: req.params.id }, data }));
});
app.delete("/api/work-orders/:id", authenticate, authorize("Engineering", "Platform Admin", "Transport Manager"), async (req, res) => {
  await prisma.workOrder.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
});
app.get("/api/engineering/technicians", authenticate, async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: {
        status: "Active",
        OR: [{ role: { contains: "Engin" } }, { roles: { contains: "Engin" } }]
      },
      select: { name: true },
      orderBy: { name: "asc" }
    });
    res.json(users.map((u) => u.name).filter(Boolean));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/engineering/inspections", authenticate, authorize("Engineering", "Engineering & Maintenance", "Engineering and Maintenance", "Platform Admin", "Transport Manager", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const headId = String(req.body?.headId || "").trim() || null;
  const tailId = String(req.body?.tailId || "").trim() || null;
  const truckReg = String(req.body?.truckReg || "").trim();
  const result = String(req.body?.result || "").trim();
  const defect = String(req.body?.defect || "").trim();
  const severity = String(req.body?.severity || "").trim();
  const inspectedBy = String(req.body?.inspectedBy || req.user?.name || "").trim();
  const assignedTo = String(req.body?.assignedTo || "").trim();
  const parts = Array.isArray(req.body?.parts) ? req.body.parts : [];
  if (!headId && !tailId) return res.status(400).json({ error: "Choose the truck that was inspected." });
  if (!["no-issues", "issues"].includes(result)) return res.status(400).json({ error: "result must be no-issues or issues." });
  if (result === "issues" && !defect) return res.status(400).json({ error: "Log the defect that was found." });
  try {
    const by = actingUser(req);
    if (result === "no-issues") {
      if (headId) await prisma.truck.updateMany({ where: { id: headId }, data: { status: "Available" } });
      if (tailId) await prisma.tail.updateMany({ where: { id: tailId }, data: { status: "Available" } });
      const open = await prisma.workOrder.findMany({ where: { truckReg, status: { notIn: ["Completed", "Cancelled"] } }, orderBy: { createdAt: "desc" }, take: 1 });
      if (open.length) {
        await prisma.workOrder.update({ where: { id: open[0].id }, data: { status: "Completed", completedAt: /* @__PURE__ */ new Date(), inspectedBy: inspectedBy || by } });
      }
      await notify("Engineering", "Check-up passed \u2014 truck available", `${truckReg} passed inspection by ${inspectedBy || by} and is back to Available.`, "success", "Engineering,Fleet Operations,Transport Manager,Platform Admin", { module: "Engineering", eventKey: "engineering.checkup_passed", refLabel: truckReg });
      return res.json({ ok: true, result, truckReg });
    }
    if (headId) await prisma.truck.updateMany({ where: { id: headId }, data: { status: "Maintenance" } });
    if (tailId) await prisma.tail.updateMany({ where: { id: tailId }, data: { status: "Maintenance" } });
    const job = await prisma.workOrder.create({
      data: {
        truckReg,
        defect,
        category: "General",
        priority: severity === "Critical (Grounded)" ? "Critical" : severity.startsWith("Major") ? "High" : "Medium",
        mechanic: assignedTo || "",
        reportedBy: inspectedBy || by,
        cost: 0,
        notes: `Check-up: ${defect}`,
        status: "Reported",
        severity: severity || null,
        inspectedBy: inspectedBy || by
      }
    });
    let group = null;
    const validParts = parts.filter((p) => String(p?.part || "").trim() && Math.trunc(Number(p?.quantity)) > 0);
    if (validParts.length) {
      group = "EG-" + Math.random().toString(36).slice(2, 8).toUpperCase();
      for (const p of validParts) {
        await prisma.inventoryRequisition.create({
          data: {
            workOrder: job.id,
            truckReg,
            mechanic: inspectedBy || by,
            part: String(p.part).trim(),
            itemId: String(p.itemId || "") || null,
            quantity: Math.trunc(Number(p.quantity)),
            reason: defect,
            unitCost: Number(p.unitCost) || 0,
            status: "Awaiting HOE Review",
            requestGroup: group,
            description: defect,
            targetType: tailId && !headId ? "Truck Tail" : "Truck Head"
          }
        });
      }
    }
    await notify("Engineering", "Defect logged \u2014 truck under maintenance", `${truckReg}: ${defect} (${severity || "severity not set"}) \u2014 inspected by ${inspectedBy || by}.${group ? ` Parts ${group} awaiting HOE review.` : ""}`, "warning", "Engineering,Transport Manager,Platform Admin", { module: "Engineering", eventKey: "engineering.defect_logged", refId: job.id, refLabel: truckReg });
    res.status(201).json({ ok: true, result, job, group });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/gate/backfill", authenticate, authorize("Security", "Platform Admin", "Transport Manager"), async (req, res) => {
  const plate = String(req.body?.plate || "").trim();
  if (!plate) return res.status(400).json({ error: "plate (cap number or registration) is required" });
  const driverName = String(req.body?.driverName || "").trim() || "Unassigned (pre-app trip)";
  const head = String(req.body?.head || "").trim();
  const tailNumber = String(req.body?.tailNumber || "").trim() || null;
  const tailType = String(req.body?.tailType || "").trim() || null;
  const note = String(req.body?.note || "").trim();
  const consignee = String(req.body?.customer || "").trim() || "Pre-app dispatch";
  const when = req.body?.leftAt ? new Date(req.body.leftAt) : /* @__PURE__ */ new Date();
  const stamp = isNaN(when.getTime()) ? (/* @__PURE__ */ new Date()).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : when.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  try {
    const trip = await prisma.trip.create({
      data: {
        driverName,
        truckReg: head ? plate.toUpperCase().startsWith(head.toUpperCase() + " (") ? plate : head + " (" + plate + ")" : plate,
        tailNumber,
        tailType,
        pickup: "Yard",
        dropoff: String(req.body?.dropoff || "").trim() || note || "Pre-app movement (backfilled)",
        customerConsignee: consignee,
        customer: String(req.body?.customer || "").trim() || null,
        cargo: "Backfilled \u2014 departed before go-live",
        status: "En Route",
        startTime: stamp,
        gateOutBy: (req.user?.name || "Security") + " (backfill)"
      }
    });
    res.json({ ok: true, tripId: trip.id, reference: dispatchRef(trip.id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
const TRUCK_KEY = (v) => String(v || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
function truckKeysOf(trip) {
  const out = /* @__PURE__ */ new Set();
  for (const v of [trip?.truckReg, trip?.tailNumber]) {
    const whole = TRUCK_KEY(v);
    if (whole.length > 3) out.add(whole);
    for (const token of String(v || "").split(/[^0-9a-zA-Z]+/)) {
      const k = TRUCK_KEY(token);
      if (k && k.length > 3) out.add(k);
    }
  }
  return Array.from(out);
}
function truckMatches(truck, keys) {
  const own = [TRUCK_KEY(truck?.registration), TRUCK_KEY(truck?.cabId)].filter((k) => k.length > 3);
  return own.some((o) => keys.includes(o));
}
async function coupleTruckRegistry(trip, movement) {
  try {
    const keys = truckKeysOf(trip);
    if (!keys.length) return 0;
    const trucks = await prisma.truck.findMany();
    const named = trucks.filter((t) => truckMatches(t, keys));
    let moved = 0;
    for (const truck of named) {
      const current = String(truck.status || "");
      if (movement === "out") {
        if (current === "Out of Yard") continue;
        await prisma.truck.update({ where: { id: truck.id }, data: { status: "Out of Yard" } });
        moved += 1;
      } else {
        if (current === "Check Up" || current === "Maintenance" || current === "Accident") continue;
        await prisma.truck.update({ where: { id: truck.id }, data: { status: "Check Up" } });
        moved += 1;
      }
    }
    return moved;
  } catch (e) {
    console.error("[yard] couple failed:", e?.message || e);
    return 0;
  }
}
async function coupleTailRegistry(trip, movement) {
  try {
    const code = String(trip.tailNumber || (String(trip.truckReg || "").split("/")[1] || "")).trim();
    const key = TRUCK_KEY(code);
    if (!key || key.length < 3) return 0;
    const tails = await prisma.tail.findMany();
    const tail = tails.find((t) => TRUCK_KEY(t.number) === key);
    if (!tail) return 0;
    const current = String(tail.status || "");
    if (movement === "out") {
      if (current === "Out of Yard") return 0;
      await prisma.tail.update({ where: { id: tail.id }, data: { status: "Out of Yard" } });
    } else {
      if (current === "Check Up" || current === "Maintenance" || current === "Accident") return 0;
      await prisma.tail.update({ where: { id: tail.id }, data: { status: "Check Up" } });
    }
    return 1;
  } catch (e) {
    console.error("[yard] tail couple failed:", e?.message || e);
    return 0;
  }
}
app.post("/api/gate/return", authenticate, authorize("Security", "Platform Admin", "Transport Manager"), async (req, res) => {
  const raw = String(req.body?.truck || req.body?.plate || "").trim();
  if (!raw) return res.status(400).json({ error: "truck (cap number or plate) is required" });
  if (!req.body?.confirmed) {
    return res.status(428).json({ error: "Confirm the truck is physically back in the yard before logging the return (send confirmed: true)." });
  }
  const actor = req.user?.name || req.user?.email || "Security";
  const stamp = (/* @__PURE__ */ new Date()).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
  try {
    const key = TRUCK_KEY(raw);
    const SAFE_MIN_KEY = 4;
    const tokens = raw.split(/[\s/]+/).map((v) => TRUCK_KEY(v)).filter((k) => k.length >= 3);
    if (key.length < 3) {
      return res.status(400).json({ error: "That input is too short to match a truck safely \u2014 type the full cap number or plate." });
    }
    const trucks = await prisma.truck.findMany();
    const ownKeys = (t) => [TRUCK_KEY(t.registration), TRUCK_KEY(t.cabId)].filter((k) => k.length >= SAFE_MIN_KEY);
    const truck = trucks.find((t) => [...tokens, key].some((m) => ownKeys(t).includes(m))) || null;
    const matchKeys = truck ? [...tokens, key, ...ownKeys(truck)] : [...tokens, key];
    const open = await prisma.trip.findMany({
      where: {
        status: { in: ["En Route", "Loaded", "Offloading", "Returning", "Delayed"] }
      }
    });
    const stillOpen = open.filter((t) => {
      const keys = truckKeysOf(t);
      return keys.some((k) => matchKeys.includes(k));
    });
    if (stillOpen.length > 3) {
      return res.status(409).json({ error: stillOpen.length + ' dispatches matched "' + raw + '" \u2014 too many to close on one return. Type the exact cap number or plate.' });
    }
    const openAny = await prisma.trip.findMany({
      where: { status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed"] } },
      select: { id: true, truckReg: true, tailNumber: true }
    });
    const closedIds = new Set(stillOpen.map((t) => String(t.id)));
    const stillBookedTruck = openAny.some(
      (t2) => !closedIds.has(String(t2.id)) && truckKeysOf(t2).some((k) => matchKeys.includes(k))
    );
    const stillBookedTailKeys = /* @__PURE__ */ new Set();
    for (const t2 of openAny) {
      if (closedIds.has(String(t2.id))) continue;
      for (const v of [t2.tailNumber, String(t2.truckReg || "").split("/")[1]]) {
        const k = TRUCK_KEY(v);
        if (k.length > 3) stillBookedTailKeys.add(k);
      }
    }
    let closed = 0;
    const freed = [];
    let tailsReleased = 0;
    for (const trip of stillOpen) {
      const dc = trip.directCosts && typeof trip.directCosts === "object" ? { ...trip.directCosts } : {};
      dc.returnedBy = {
        by: actor,
        role: req.user?.role || "",
        at: (/* @__PURE__ */ new Date()).toISOString(),
        confirmed: true,
        note: closed === 0 && stillOpen.length === 1 ? "Gate return logged" : `Part of ${stillOpen.length} dispatch(es) closed by this return`
      };
      await prisma.trip.update({
        where: { id: trip.id },
        data: { status: "Completed", eta: trip.eta || stamp, gateInBy: trip.gateInBy || actor, directCosts: dc }
      });
      closed += 1;
      const tailCode = String(trip.tailNumber || (String(trip.truckReg || "").split("/")[1] || "")).trim();
      if (tailCode) {
        const tk = TRUCK_KEY(tailCode);
        const tails = await prisma.tail.findMany();
        const tailRow = tails.find((t) => TRUCK_KEY(t.number) === tk);
        if (tailRow && !stillBookedTailKeys.has(tk) && !["Check Up", "Maintenance", "Accident"].includes(String(tailRow.status))) {
          await prisma.tail.update({ where: { id: tailRow.id }, data: { status: "Check Up" } });
          tailsReleased += 1;
        }
      }
      if (trip.driverName && trip.driverName !== "Unassigned") {
        await prisma.driver.updateMany({
          where: { name: trip.driverName, status: { in: ["On Trip", "Active"] } },
          data: { status: "Active" }
        });
        freed.push(trip.driverName);
      }
    }
    if (truck && !["Check Up", "Maintenance", "Accident"].includes(String(truck.status))) {
      try {
        const tailCandidates = [raw, ...stillOpen.map((t) => String(t.tailNumber || (String(t.truckReg || "").split("/")[1] || "")))].map((v) => TRUCK_KEY(v)).filter((k) => k.length > 2);
        if (tailCandidates.length) {
          const tails = await prisma.tail.findMany();
          for (const tailRow of tails) {
            const tn = TRUCK_KEY(tailRow.number);
            if (tailCandidates.some((k) => k === tn) && !stillBookedTailKeys.has(tn) && !["Check Up", "Maintenance", "Accident"].includes(String(tailRow.status))) {
              await prisma.tail.update({ where: { id: tailRow.id }, data: { status: "Check Up" } });
              tailsReleased += 1;
              break;
            }
          }
        }
      } catch (_) {
      }
      if (!stillBookedTruck) {
        await prisma.truck.update({ where: { id: truck.id }, data: { status: "Check Up" } });
      }
    }
    try {
      await notify(
        "Security",
        "Truck returned",
        (truck ? truck.cabId + " (" + truck.registration + ")" : raw) + " was logged back into the yard by " + actor + (closed ? ". " + closed + " open dispatch" + (closed === 1 ? "" : "es") + " closed with it." : "."),
        "success",
        "Transport Manager,Security,Fleet Operations,Engineering",
        { module: "Gate Security", eventKey: "gate.truck_returned" }
      );
    } catch (_) {
    }
    res.json({
      ok: true,
      // The word the register actually wears at the end of this return: when a
      // Scheduled booking keeps the truck, the response reports THAT, not a
      // Check Up that was never written true.
      truck: truck ? { id: truck.id, capId: truck.cabId, registration: truck.registration, status: stillBookedTruck ? String(truck.status || "Booked") : "Check Up" } : null,
      dispatchClosed: closed,
      driversFreed: freed,
      tailsReleased,
      stamp
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
const AUTO_OPEN_MOVING = ["En Route", "Loaded", "Offloading", "Returning", "Delayed"];
function autoStamp(value) {
  const date = value ? new Date(value) : /* @__PURE__ */ new Date();
  const when = isNaN(date.getTime()) ? /* @__PURE__ */ new Date() : date;
  return when.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}
async function autoReconcileGateDepartures() {
  try {
    const moving = await prisma.trip.findMany({ where: { status: { in: AUTO_OPEN_MOVING } } });
    let stamped = 0;
    for (const trip of moving) {
      if (String(trip.startTime ?? "").trim()) continue;
      const costs = trip.directCosts && typeof trip.directCosts === "object" ? { ...trip.directCosts } : {};
      if (costs.autoReconciledDeparture) continue;
      costs.autoReconciledDeparture = true;
      costs.autoReconciledAt = (/* @__PURE__ */ new Date()).toISOString();
      await prisma.trip.update({
        where: { id: trip.id },
        data: {
          // The best evidence of when it really left, in that order of trust.
          startTime: autoStamp(trip.dispatchedAt || trip.assignedAt || trip.approvedAt || trip.createdAt),
          gateOutBy: "Auto-reconciled (departure predates the gate log)",
          directCosts: costs
        }
      });
      stamped += 1;
    }
    if (stamped) {
      console.log("[gate-reconcile] departure stamped on " + stamped + " moving dispatch" + (stamped === 1 ? "" : "es") + " that had none.");
    }
    return stamped;
  } catch (e) {
    console.error("[gate-reconcile] failed:", e?.message || e);
    return 0;
  }
}
async function syncDriverDuty() {
  try {
    const OPEN_TRIP_STATUSES = ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed", "Stopped"];
    const openTrips = await prisma.trip.findMany({
      where: { status: { in: OPEN_TRIP_STATUSES } },
      select: { driverName: true, truckReg: true, tailNumber: true }
    });
    const headKeyOf = (v) => {
      const k = TRUCK_KEY(String(v || "").split(/[/\s]+/)[0]);
      return k && k.length >= 3 ? k : null;
    };
    const onTrip = await prisma.driver.findMany({
      where: { status: "On Trip" },
      select: { id: true, name: true, truckReg: true, truckReg2: true }
    });
    let flipped = 0;
    const freedNames = [];
    for (const d of onTrip) {
      if (["Suspended", "Off Duty", "Deleted"].includes(String(d.status))) continue;
      const nameKey = String(d.name || "").trim().toLowerCase();
      const own = [d.truckReg, d.truckReg2].map((v) => headKeyOf(v)).filter(Boolean);
      const stillOn = openTrips.some((t) => {
        if (String(t.driverName || "").trim().toLowerCase() === nameKey) return true;
        const headKey = headKeyOf(String(t.truckReg || "").trim());
        const tailKey = headKeyOf(String(t.tailNumber || "").trim());
        return own.includes(headKey) || own.includes(tailKey);
      });
      if (!stillOn) {
        await prisma.driver.update({ where: { id: d.id }, data: { status: "Active" } });
        flipped++;
        freedNames.push(String(d.name || "").trim());
      }
    }
    if (flipped) {
      console.log("[driver-duty] freed " + flipped + " driver(s) the dispatch list no longer holds.");
      void sysTrail(
        "HR",
        "System Freed",
        "Auto duty-sync released " + flipped + " driver(s) no longer on an open dispatch: " + freedNames.join(", ")
      );
    }
    return flipped;
  } catch (e) {
    console.error("[driver-duty] sync failed:", e?.message || e);
    return 0;
  }
}
void syncDriverDuty();
setInterval(() => void syncDriverDuty(), 10 * 60 * 1e3);
async function sweepReturnedTrucks() {
  try {
    const trucks = await prisma.truck.findMany();
    const homeKeys = /* @__PURE__ */ new Set();
    for (const t of trucks) {
      if (String(t.status || "") !== "Check Up") continue;
      for (const v of [t.registration, t.cabId]) {
        const k = TRUCK_KEY(v);
        if (k.length >= 4) homeKeys.add(k);
      }
    }
    if (homeKeys.size === 0) return 0;
    const gateReturns = await prisma.gateEntry.findMany({ where: { type: "Return" } });
    const homeStampBy = /* @__PURE__ */ new Map();
    for (const ge of gateReturns) {
      const stamp = new Date(ge.timestamp).getTime();
      if (isNaN(stamp)) continue;
      for (const k of String(ge.truckReg || "").split(/[^0-9a-zA-Z]+/).map((v) => TRUCK_KEY(v)).filter((k2) => k2.length > 3)) {
        const cur = homeStampBy.get(k);
        if (!cur || stamp > cur) homeStampBy.set(k, stamp);
      }
    }
    const open = await prisma.trip.findMany({
      where: { status: { in: ["En Route", "Loaded", "Offloading", "Returning", "Delayed"] } }
    });
    const ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1e3;
    const now = Date.now();
    const doomed = [];
    for (const t of open) {
      if (!truckKeysOf(t).some((k) => Array.from(homeKeys).some((h) => k === h))) continue;
      const born = new Date(t.createdAt || 0).getTime();
      const touched = new Date(t.updatedAt || "").getTime();
      if (!isNaN(born) && now - born < ACTIVE_WINDOW_MS) continue;
      if (!isNaN(touched) && now - touched < ACTIVE_WINDOW_MS) continue;
      const lastCp = await prisma.trackingCheckpoint.findFirst({
        where: { tripId: t.id },
        orderBy: { at: "desc" }
      });
      if (lastCp) {
        const seen = new Date(lastCp.at).getTime();
        if (!isNaN(seen) && now - seen < ACTIVE_WINDOW_MS) continue;
      }
      const setOut = (function() {
        for (const v of [t.startTime, t.createdAt]) {
          if (!v) continue;
          const d = new Date(String(v).replace(", ", " ")).getTime();
          if (!isNaN(d)) return d;
          const dRaw = new Date(v).getTime();
          if (!isNaN(dRaw)) return dRaw;
        }
        return 0;
      })();
      let gateHomeAfterDeparture = false;
      for (const k of truckKeysOf(t)) {
        const home = homeStampBy.get(k);
        if (home !== void 0 && (!setOut || home > setOut)) {
          gateHomeAfterDeparture = true;
          break;
        }
      }
      if (!gateHomeAfterDeparture) continue;
      doomed.push(t);
    }
    let closed = 0;
    for (const trip of doomed) {
      try {
        const dc = trip.directCosts && typeof trip.directCosts === "object" ? { ...trip.directCosts } : {};
        dc.returnedBy = {
          by: "Return self-heal",
          role: "System",
          at: (/* @__PURE__ */ new Date()).toISOString(),
          confirmed: true,
          note: "Gate already logged this truck home \u2014 the open dispatch was closed automatically."
        };
        await prisma.trip.update({
          where: { id: trip.id },
          data: {
            status: "Completed",
            eta: trip.eta || autoStamp(/* @__PURE__ */ new Date()),
            // S.1-PETROLINE-STAMP (24 Oct 2026, owner instruction): the desk stamp
            // is the STATION, never a person — the front office must never read
            // a phantom guard or a confusing system note. The truthful audit
            // stays on the record's directCosts.returnedBy object; the readable
            // stamp reads the desk:
            gateInBy: trip.gateInBy || "S.1 Petroline",
            directCosts: dc
          }
        });
        closed += 1;
        void sysTrail(
          "Dispatch",
          "System Closed",
          (String(trip.driverName || "").trim() || "unassigned") + " \xB7 " + (trip.truckReg || "\u2014") + " \xB7 dispatch " + dispatchRef(trip.id) + " closed by the auto-return sweep (gate return proof + 12h dormant)."
        );
        const tailCode = String(trip.tailNumber || (String(trip.truckReg || "").split("/")[1] || "")).trim();
        if (tailCode) {
          const tk = TRUCK_KEY(tailCode);
          const tails = await prisma.tail.findMany();
          const tailRow = tails.find((t) => TRUCK_KEY(t.number) === tk);
          if (tailRow && ["Out of Yard", "Assigned", "Available"].includes(String(tailRow.status))) {
            await prisma.tail.update({ where: { id: tailRow.id }, data: { status: "Check Up" } });
            void sysTrail("Fleet", "System Updated", "Tail " + tailCode + " returned to Check Up by the auto-return sweep after " + dispatchRef(trip.id) + " closed.");
          }
        }
      } catch (e) {
        console.error("[return-sweep] could not close a stale dispatch:", e?.message || e);
      }
    }
    if (closed) {
      try {
        const remaining = await prisma.trip.findMany({
          where: { status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed", "Stopped"] } },
          select: { driverName: true }
        });
        const held = new Set(remaining.map((t) => String(t.driverName || "").trim().toLowerCase()).filter(Boolean));
        const names = Array.from(new Set(doomed.map((t) => String(t.driverName || "").trim()).filter((n) => n && !/^unassigned$/i.test(n))));
        for (const name of names) {
          if (held.has(name.toLowerCase())) continue;
          await prisma.driver.updateMany({
            where: { name, status: { in: ["On Trip", "Active"] } },
            data: { status: "Active" }
          });
        }
        void sysTrail("HR", "System Freed", "Auto-return sweep released driver(s) back to Active: " + (names.length ? names.join(", ") : "none"));
      } catch (e) {
        console.error("[return-sweep] driver release failed:", e?.message || e);
      }
      console.log("[return-sweep] closed " + closed + " stale dispatch(es) naming a truck already sent home.");
    }
    return closed;
  } catch (e) {
    console.error("[return-sweep] failed:", e?.message || e);
    return 0;
  }
}
void sweepReturnedTrucks();
setInterval(() => void sweepReturnedTrucks(), 5 * 60 * 1e3);
function gatePlateKey(v) {
  return String(v || "").trim().toUpperCase().split(/[\s/]+/)[0] || "";
}
async function gateCycleAssetsOut(truckReg, tailNumber) {
  const norm = (v) => String(v || "").trim().toUpperCase();
  try {
    if (norm(truckReg)) {
      const trucks = await prisma.truck.findMany();
      const truck = trucks.find((t) => norm(t.registration) === norm(truckReg) || norm(t.cabId) === norm(truckReg));
      if (truck && ["Active", "Available", "Assigned", "Check Up"].includes(String(truck.status))) {
        await prisma.truck.update({ where: { id: truck.id }, data: { status: "Out of Yard" } });
      }
    }
    if (norm(tailNumber)) {
      const tails = await prisma.tail.findMany();
      const tail = tails.find((t) => norm(t.number) === norm(tailNumber));
      if (tail && ["Available", "Assigned"].includes(String(tail.status))) {
        await prisma.tail.update({ where: { id: tail.id }, data: { status: "Out of Yard" } });
      }
    }
  } catch (e) {
    console.error("gate cycle (out) bookkeeping failed:", e?.message || e);
  }
}
async function gateCycleDriverOnTrip(driverName) {
  const name = String(driverName || "").trim();
  if (!name || /^unassigned$/i.test(name)) return;
  try {
    await prisma.driver.updateMany({
      where: { name, status: { in: ["Available", "Active"] } },
      data: { status: "On Trip" }
    });
  } catch (e) {
    console.error("gate cycle (driver out) failed:", e?.message || e);
  }
}
app.get("/api/gate", authenticate, async (_req, res) => {
  res.json(await prisma.gateEntry.findMany({ orderBy: { timestamp: "desc" } }));
});
app.post("/api/gate", authenticate, authorize("Security", "Gate Security", "Gate", "Platform Admin", "Transport Manager"), async (req, res) => {
  const entry = await prisma.gateEntry.create({ data: req.body });
  if (entry.type === "Departure" && (entry.truckReg || entry.driver)) {
    try {
      const stampTokens = new Set(
        String(entry.truckReg || "").split(/[^0-9a-zA-Z]+/).map((v) => TRUCK_KEY(v)).filter((k) => k.length > 3)
      );
      const stampDriver = String(entry.driver || "").trim().toUpperCase();
      const OPEN_TRIP_STATUSES = ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed"];
      const candidates = await prisma.trip.findMany({ where: { status: { in: OPEN_TRIP_STATUSES } } });
      const trip = stampTokens.size ? candidates.find((t) => truckKeysOf(t).some((k) => stampTokens.has(k))) || null : (
        // The driver-name fallback ONLY when the stamp ran without a readable
        // truck — a guard names the truck first, so a plate in hand must never
        // let a name sweep other trucks' dispatches.
        candidates.find(
          (t) => Boolean(stampDriver) && String(t.driverName || "").trim().toUpperCase() === stampDriver
        ) || null
      );
      if (trip) {
        await prisma.trip.update({
          where: { id: trip.id },
          data: {
            status: "En Route",
            startTime: trip.startTime || autoStamp(entry.timestamp)
          }
        });
      }
      const tailKey = String(trip?.tailNumber || "").trim() || (String(entry.truckReg || "").includes("/") ? String(entry.truckReg).split("/")[1].trim() : "");
      await gateCycleAssetsOut(entry.truckReg, tailKey);
      await gateCycleDriverOnTrip(entry.driver);
    } catch (e) {
      console.error("gate departure cycle failed:", e?.message || e);
    }
  }
  if (entry.type === "Return" && (entry.truckReg || entry.driver)) {
    try {
      const OPEN_TRIP_STATUSES = ["En Route", "Loaded", "Offloading", "Returning", "Delayed"];
      const returnTokens = new Set(
        String(entry.truckReg || "").split(/[^0-9a-zA-Z]+/).map((v) => TRUCK_KEY(v)).filter((k) => k.length > 3)
      );
      const driverName = String(entry.driver || "").trim().toUpperCase();
      const openTrips = await prisma.trip.findMany({ where: { status: { in: OPEN_TRIP_STATUSES } } });
      const matches = openTrips.filter((t) => {
        if (returnTokens.size && truckKeysOf(t).some((k) => returnTokens.has(k))) return true;
        return !returnTokens.size && Boolean(driverName) && String(t.driverName || "").trim().toUpperCase() === driverName;
      });
      const trip = matches[0] || null;
      if (trip) {
        const actor = req.user?.name || req.user?.email || "Security";
        let lastClosed = null;
        for (const mt of matches) {
          lastClosed = await prisma.trip.update({
            where: { id: mt.id },
            // return-stamp-on-gate-return: the return stamp the gate log shows is
            // `eta` — leaving it empty made the board print the bare word
            // "Returned" where every other row shows a real date+time.
            data: { status: "Completed", eta: mt.eta || autoStamp(entry.timestamp), gateInBy: mt.gateInBy || actor }
          });
        }
        const closed = lastClosed || trip;
        const plateKeyOf = (v) => {
          const k = String(v || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
          return k.length >= 3 ? k : null;
        };
        const closedNames = new Set(
          matches.map((mt) => String(mt.driverName || "").trim().toUpperCase()).filter(Boolean)
        );
        const closedPlates = new Set(
          matches.flatMap((mt) => [plateKeyOf(String(mt.truckReg || "").split(/[\s/]+/)[0]), plateKeyOf(mt.tailNumber)]).filter(Boolean)
        );
        const remaining = openTrips.filter((t) => !matches.some((m) => m.id === t.id));
        const remainingNames = new Set(remaining.map((t) => String(t.driverName || "").trim().toUpperCase()).filter(Boolean));
        const remainingPlates = new Set(
          remaining.flatMap((t) => [plateKeyOf(String(t.truckReg || "").split(/[\s/]+/)[0]), plateKeyOf(t.tailNumber)]).filter(Boolean)
        );
        const roster = await prisma.driver.findMany({
          select: { id: true, name: true, status: true, truckReg: true, truckReg2: true }
        });
        for (const d of roster) {
          const status = String(d.status || "");
          if (status !== "On Trip") continue;
          if (["Suspended", "Off Duty", "Deleted"].includes(status)) continue;
          const nameKey = String(d.name || "").trim().toUpperCase();
          const dPlates = [plateKeyOf(d.truckReg), plateKeyOf(d.truckReg2)].filter(Boolean);
          const onThisReturn = closedNames.has(nameKey) || dPlates.some((k) => closedPlates.has(k));
          if (!onThisReturn) continue;
          const stillOut = remainingNames.has(nameKey) || dPlates.some((k) => remainingPlates.has(k));
          if (!stillOut) {
            await prisma.driver.update({ where: { id: d.id }, data: { status: "Active" } });
          }
        }
        try {
          if (returnTokens.size) {
            const trucks = await prisma.truck.findMany();
            const truckRow = trucks.find(
              (t) => [t.registration, t.cabId].flatMap((v) => String(v || "").split(/[^0-9a-zA-Z]+/)).map((w) => TRUCK_KEY(w)).filter((k) => k.length > 2).some((k) => returnTokens.has(k))
            );
            let truckBusyElsewhere = false;
            if (truckRow) {
              const openTripsForTruck = await prisma.trip.findMany({
                where: { status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed"] } },
                select: { id: true, truckReg: true }
              });
              truckBusyElsewhere = openTripsForTruck.some((t2) => t2.id !== closed.id && String(t2.truckReg || "").trim().toUpperCase() === String(truckRow.registration || "").trim().toUpperCase());
            }
            if (truckRow && !truckBusyElsewhere && !["Check Up", "Maintenance", "Accident"].includes(String(truckRow.status))) {
              await prisma.truck.update({ where: { id: truckRow.id }, data: { status: "Check Up" } });
            }
            const tailCode = String(closed.tailNumber || "").trim();
            if (tailCode) {
              const tailRow = await prisma.tail.findUnique({ where: { number: tailCode } });
              if (tailRow && ["Out of Yard", "Assigned", "Available"].includes(String(tailRow.status))) {
                await prisma.tail.update({ where: { id: tailRow.id }, data: { status: "Check Up" } });
              }
            }
          }
        } catch (e2) {
          console.error("gate return asset cycle failed:", e2?.message || e2);
        }
        void notify("Gate Security", "Dispatch Completed", "Truck " + closed.truckReg + " is back in the yard \u2014 dispatch " + dispatchRef(closed.id) + " closed and the driver freed.", "info", "Transport Manager,Fleet Operations,Security,Tracking", { module: "Gate Security", eventKey: "dispatch.completed", refId: closed.id, refLabel: dispatchRef(closed.id) });
      }
    } catch (e) {
      console.error("gate return could not close the dispatch:", e?.message || e);
    }
  }
  const gateAudience = ["Fleet Operations", "Security", "Transport Manager"];
  const gateTrip = entry.tripId ? await prisma.trip.findUnique({ where: { id: entry.tripId }, select: { customer: true } }).catch(() => null) : null;
  if (gateTrip?.customer) gateAudience.push("Partner:" + gateTrip.customer);
  void notify("Security", entry.type === "Return" ? "Gate Return Logged" : "Gate Departure Logged", `Truck ${entry.truckReg} (${entry.driver}) \u2014 ${entry.type} logged at the gate.`, "info", gateAudience.join(","), { module: "Gate Security", eventKey: entry.type === "Return" ? "gate.return" : "gate.departure", refId: entry.tripId ?? entry.id, refLabel: entry.truckReg });
  res.json(entry);
});
const SITE_SEP = "|";
function splitSites(raw) {
  const list = [];
  for (const part of String(raw || "").split(SITE_SEP)) {
    const v = part.trim().replace(/\s+/g, " ");
    if (v && !list.some((s) => s.toLowerCase() === v.toLowerCase())) list.push(v);
  }
  return list;
}
function joinSites(list) {
  return list.join(SITE_SEP);
}
function siteKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
async function readPartnerSites(company) {
  if (!company) return [];
  const rows = await prisma.$queryRawUnsafe('SELECT "loadingSites" FROM "User" WHERE "partnerCompanyName" ILIKE $1', company);
  const merged = [];
  for (const row of rows) {
    for (const site of splitSites(row.loadingSites)) {
      if (!merged.some((m) => m.toLowerCase() === site.toLowerCase())) merged.push(site);
    }
  }
  return merged;
}
async function writePartnerSites(company, sites) {
  if (!company) return;
  await prisma.$executeRawUnsafe('UPDATE "User" SET "loadingSites" = $1 WHERE "partnerCompanyName" ILIKE $2', joinSites(sites), company);
}
const DEFAULT_PARTNER_SITES = {
  petroline: ["ENL", "Eco Support", "Dangote", "Port and Cargo", "Niger Dock", "Joseph Dam"]
};
function defaultPartnerSites(company) {
  const key = String(company || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!key) return [];
  const exact = DEFAULT_PARTNER_SITES[key];
  if (exact) return exact;
  for (const [name, sites] of Object.entries(DEFAULT_PARTNER_SITES)) {
    if (name.length >= 6 && key.startsWith(name)) return sites;
  }
  return [];
}
async function seedDefaultPartnerSites(company) {
  const seed = defaultPartnerSites(company);
  if (!company || seed.length === 0) return [];
  const existing = await readPartnerSites(company);
  if (existing.length > 0) return existing;
  await writePartnerSites(company, seed);
  return seed;
}
async function addPartnerSites(company, names) {
  if (!company) return [];
  const sites = await readPartnerSites(company);
  let changed = false;
  for (const name of names) {
    const v = String(name || "").trim().replace(/\s+/g, " ");
    if (!v) continue;
    if (!sites.some((s) => s.toLowerCase() === v.toLowerCase())) {
      sites.push(v);
      changed = true;
    }
  }
  if (changed) await writePartnerSites(company, sites);
  return sites;
}
async function resolveSiteCompany(req) {
  const own = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
  if (own) return own;
  const held = Array.isArray(req.user.roles) ? req.user.roles : [req.user.role];
  const canCurate = held.some((r) => ["Transport Manager", "Platform Admin", "HR"].includes(r));
  if (!canCurate) return null;
  const asked = String(req.query?.company || req.body?.company || "").trim();
  return asked || null;
}
app.get("/api/partner-sites", authenticate, async (req, res) => {
  try {
    const company = await resolveSiteCompany(req);
    if (!company) return res.json({ company: null, sites: [] });
    res.json({ company, sites: await readPartnerSites(company) });
  } catch (err) {
    console.error("GET /api/partner-sites failed:", err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
app.post("/api/partner-sites", authenticate, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().replace(/\s+/g, " ");
    if (!name) return res.status(400).json({ error: "A loading site name is required." });
    const company = await resolveSiteCompany(req);
    if (!company) return res.status(400).json({ error: "No partner company to attach this loading site to." });
    const before = await readPartnerSites(company);
    const sites = await addPartnerSites(company, [name]);
    res.json({ company, sites, added: sites.length !== before.length });
  } catch (err) {
    console.error("POST /api/partner-sites failed:", err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
app.delete("/api/partner-sites", authenticate, async (req, res) => {
  try {
    const name = String(req.query?.name || req.body?.name || "").trim();
    const company = await resolveSiteCompany(req);
    if (!company) return res.status(400).json({ error: "No partner company to update." });
    const sites = (await readPartnerSites(company)).filter((s) => s.toLowerCase() !== name.toLowerCase());
    await writePartnerSites(company, sites);
    res.json({ company, sites });
  } catch (err) {
    console.error("DELETE /api/partner-sites failed:", err?.message || err);
    res.status(500).json({ error: "Server error" });
  }
});
const LEG_STATUS = {
  loading: "Loaded",
  "in transit": "En Route",
  "at destination": "Offloading",
  offloaded: "Offloading"
  // NO 'return' MAPPING (Fortune/Daniel, 21 Oct 2026): Tracking logging a
  // "Return" checkpoint used to flip the dispatch to Returning — which the
  // gate log reads as the truck already home, so Security lost the track while
  // the truck was still on the road. Tracking now STOPS at Offloading; only
  // Security's gate (or the TM) closes the circle to Completed.
};
const ON_ROAD_RANK = {
  Scheduled: 0,
  Loaded: 1,
  "En Route": 2,
  Offloading: 3,
  Returning: 4,
  Completed: 5
};
function statusFromLeg(current, leg) {
  const target = LEG_STATUS[String(leg || "").trim().toLowerCase()];
  if (!target) return null;
  const from = ON_ROAD_RANK[String(current || "").trim()];
  const to = ON_ROAD_RANK[target];
  if (from === void 0 || to === void 0) return null;
  return to > from ? target : null;
}
app.get("/api/tracking/:tripId", authenticate, async (req, res) => {
  const checkpoints = await prisma.trackingCheckpoint.findMany({
    where: { tripId: req.params.tripId },
    orderBy: { at: "desc" }
  });
  res.json(checkpoints);
});
app.post("/api/tracking", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Security", "Tracking", "Loading", "Partner Loader"), async (req, res) => {
  const { tripId, location, leg } = req.body;
  if (!tripId || !location || !leg) return res.status(400).json({ error: "Missing required fields" });
  {
    const held = Array.isArray(req.user?.roles) ? req.user.roles : [String(req.user?.role || "")];
    const staff = ["Platform Admin", "Transport Manager", "Fleet Operations", "Security", "Tracking", "Loading"].some((r) => held.includes(r));
    if (!staff && String(leg).trim().toLowerCase() !== "loading") {
      return res.status(403).json({ error: "A loading site can only confirm loading." });
    }
  }
  const legTrim = String(leg || "").trim().toLowerCase();
  if (legTrim === "return" || legTrim === "returning") {
    return res.status(400).json({
      error: "Tracking stops at Offloading \u2014 the return is logged by Security at the gate, not here."
    });
  }
  const siteKeyOf = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const siblings = await prisma.trackingCheckpoint.findMany({ where: { tripId } });
  const already = siblings.find(
    (cp) => String(cp.leg).trim().toLowerCase() === String(leg).trim().toLowerCase() && siteKeyOf(cp.location) === siteKeyOf(location)
  );
  if (already) {
    return res.json({ ...already, duplicate: true, loggedBy: already.loggedBy || null });
  }
  const checkpoint = await prisma.trackingCheckpoint.create({
    data: { tripId, location, leg }
  });
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (trip) {
      const undispatched = String(trip.status || "").trim() === "Scheduled";
      if (!undispatched) {
        const data = {};
        if (!trip.startTime || !String(trip.startTime).trim()) {
          data.startTime = (checkpoint.at instanceof Date ? checkpoint.at : /* @__PURE__ */ new Date()).toISOString();
        }
        const next = statusFromLeg(trip.status, leg);
        if (next) data.status = next;
        if (Object.keys(data).length > 0) {
          await prisma.trip.update({ where: { id: tripId }, data });
          const movedTrip = { ...trip, ...data };
          if (String(movedTrip.status) === "Completed") {
            void coupleTruckRegistry(movedTrip, "home");
            void coupleTailRegistry(movedTrip, "home");
          } else {
            void coupleTruckRegistry(movedTrip, "out");
            void coupleTailRegistry(movedTrip, "out");
          }
        }
      } else {
        console.log("[tracking] checkpoint held \u2014 dispatch " + dispatchRef(tripId) + " is still Scheduled; Security has not logged its departure, so nothing was moved.");
      }
    }
  } catch (e) {
    console.error("departure stamp failed", e?.message);
  }
  const checkpointTrip = await prisma.trip.findUnique({ where: { id: tripId }, select: { customer: true } }).catch(() => null);
  const checkpointAudience = ["Fleet Operations", "Tracking", "Loading", "Transport Manager"];
  if (checkpointTrip?.customer) checkpointAudience.push("Partner:" + checkpointTrip.customer);
  void notify("Operations", "New Location has been Logged", `Dispatch ${dispatchRef(tripId)} checkpoint recorded at ${location} (${leg}).`, "info", checkpointAudience.join(","), { module: "Tracking", eventKey: "tracking.checkpoint", refId: tripId, refLabel: dispatchRef(tripId) });
  res.json(checkpoint);
});
app.get("/api/trucks", authenticate, async (_req, res) => {
  res.json(await prisma.truck.findMany({ orderBy: { cabId: "asc" } }));
});
const truckCapKey = (v) => String(v ?? "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
async function nextFreeTruckCap() {
  const rows = await prisma.truck.findMany({ select: { cabId: true } });
  let max = 0;
  for (const r of rows) {
    const m = /^P(\d+)$/i.exec(String(r.cabId || "").trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P${max + 1}`;
}
app.post("/api/trucks", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  try {
    const data = { ...req.body };
    delete data.id;
    data.registration = String(data.registration ?? data.plate ?? "").trim();
    if (!data.registration) return res.status(400).json({ error: "The plate number is required \u2014 the cap alone does not identify the truck." });
    const cap = String(data.cabId ?? data.capNumber ?? "").trim();
    data.cabId = !cap || truckCapKey(cap) === truckCapKey(data.registration) ? await nextFreeTruckCap() : cap;
    delete data.capNumber;
    delete data.plate;
    res.json(await prisma.truck.create({ data }));
  } catch (e) {
    if (String(e?.code) === "P2002") return res.status(409).json({ error: "A truck with this number already exists" });
    throw e;
  }
});
app.patch("/api/trucks/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  try {
    const data = { ...req.body };
    delete data.id;
    if (data.registration !== void 0) data.registration = String(data.registration ?? "").trim();
    if (data.cabId !== void 0 || data.capNumber !== void 0) {
      const cap = String(data.cabId ?? data.capNumber ?? "").trim();
      if (!cap || truckCapKey(cap) === truckCapKey(data.registration ?? "")) {
        const row = await prisma.truck.findUnique({ where: { id: req.params.id }, select: { registration: true } });
        const refPlate = String(row?.registration ?? "").trim();
        if (!refPlate && !data.registration) return res.status(400).json({ error: "A truck with no plate cannot be saved \u2014 add the plate number." });
        data.cabId = await nextFreeTruckCap();
      } else data.cabId = cap;
      delete data.capNumber;
    }
    res.json(await prisma.truck.update({ where: { id: req.params.id }, data }));
  } catch (e) {
    if (String(e?.code) === "P2002") return res.status(409).json({ error: "A truck with this number already exists" });
    if (String(e?.code) === "P2025") return res.status(404).json({ error: "Truck not found" });
    throw e;
  }
});
app.delete("/api/trucks/:id", authenticate, authorize("Platform Admin", "Transport Manager"), async (req, res) => {
  await prisma.truck.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
app.get("/api/tails", authenticate, async (_req, res) => {
  res.json(await prisma.tail.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/tails", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const data = { number: req.body.number, type: req.body.type || null, status: req.body.status || "Available" };
  if (!data.number) return res.status(400).json({ error: "Tail number is required" });
  try {
    res.json(await prisma.tail.create({ data }));
  } catch (e) {
    if (String(e?.code) === "P2002") return res.status(409).json({ error: "A tail with this number already exists" });
    throw e;
  }
});
app.patch("/api/tails/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const data = { ...req.body };
  delete data.id;
  delete data.createdAt;
  delete data.updatedAt;
  res.json(await prisma.tail.update({ where: { id: req.params.id }, data }));
});
app.delete("/api/tails/:id", authenticate, authorize("Platform Admin", "Transport Manager"), async (req, res) => {
  await prisma.tail.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
const DRIVER_FIELDS = ["name", "phone", "staffId", "truckReg", "truckReg2", "category", "status", "licenseNumber", "licenseExpiry", "department", "guarantorName", "guarantorPhone", "licenseDocName"];
async function nextFreeDriverId() {
  const existing = await prisma.driver.findMany({ select: { staffId: true } });
  const used = new Set(existing.map((d) => (d.staffId || "").toUpperCase()));
  let n = 1;
  while (used.has("P" + String(n).padStart(4, "0"))) n++;
  return "P" + String(n).padStart(4, "0");
}
app.get("/api/drivers", authenticate, async (_req, res) => {
  const [drivers, openTrips, trucks] = await Promise.all([
    prisma.driver.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.trip.findMany({
      where: {
        status: { in: ["Scheduled", "En Route", "Loaded", "Offloading", "Returning", "Delayed", "Stopped"] }
      },
      select: { driverName: true, truckReg: true }
    }),
    prisma.truck.findMany()
  ]);
  const nameKeyOf = (v) => String(v || "").trim().toLowerCase();
  const capTokOf = (v) => String(v || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
  const nameBank = /* @__PURE__ */ new Map();
  for (const d of drivers) nameBank.set(nameKeyOf(d.name), (nameBank.get(nameKeyOf(d.name)) || 0) + 1);
  const capByToken = /* @__PURE__ */ new Map();
  for (const t of trucks) {
    const cap = capTokOf(t.cabId);
    for (const raw of [t.registration, t.cabId]) {
      for (const piece of String(raw || "").split(/[^0-9a-zA-Z]+/)) {
        const k = capTokOf(piece);
        if (k.length > 2) capByToken.set(k, cap);
      }
    }
  }
  const counts = /* @__PURE__ */ new Map();
  for (const d of drivers) counts.set(d.id, 0);
  for (const t of openTrips) {
    const nameKey = nameKeyOf(t.driverName);
    if (!nameKey || !nameBank.has(nameKey)) continue;
    const candidates = drivers.filter((d) => nameKeyOf(d.name) === nameKey);
    let owners = candidates;
    if (candidates.length > 1) {
      let tripCap = null;
      for (const piece of String(t.truckReg || "").split(/[^0-9a-zA-Z]+/)) {
        const c = capByToken.get(capTokOf(piece));
        if (c) {
          tripCap = c;
          break;
        }
      }
      const paired = tripCap ? candidates.filter((d) => [d.truckReg, d.truckReg2].some((v) => capTokOf(v) === tripCap)) : [];
      owners = paired.length ? paired : candidates.filter((d) => String(d.status) === "On Trip");
    }
    for (const d of owners) counts.set(d.id, (counts.get(d.id) || 0) + 1);
  }
  res.json(
    drivers.map(({ licenseDocument, ...d }) => ({
      ...d,
      hasLicenseDoc: Boolean(licenseDocument),
      openDispatches: counts.get(d.id) || 0
    }))
  );
});
app.post("/api/drivers", authenticate, authorize("Platform Admin", "Transport Manager", "HR", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name ?? "").trim();
    if (!name) return res.status(400).json({ error: "Driver name is required." });
    let staffId = String(b.staffId ?? b.employeeId ?? b.driverId ?? "").trim().toUpperCase();
    if (!staffId) staffId = await nextFreeDriverId();
    const dupe = await prisma.driver.findFirst({ where: { staffId } });
    if (dupe) {
      return res.status(409).json({ error: "Driver ID " + staffId + " is already assigned to " + dupe.name + "." });
    }
    const data = { name, staffId, status: b.status || "Active" };
    for (const key of DRIVER_FIELDS) {
      if (key === "name" || key === "staffId" || key === "status") continue;
      if (b[key] !== void 0 && b[key] !== null && String(b[key]).trim() !== "") data[key] = String(b[key]).trim();
    }
    const driver = await prisma.driver.create({ data });
    void notify("HR", "New Staff Onboarded", name + " (" + staffId + ") was added to the driver roster.", "success", "Transport Manager,HR", { module: "HR & Personnel", eventKey: "staff.onboarded", refLabel: name });
    res.json(driver);
  } catch (e) {
    console.error("POST /api/drivers failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not save the driver. Please try again." });
  }
});
app.patch("/api/drivers/:id", authenticate, authorize("Platform Admin", "Transport Manager", "HR", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  try {
    const b = req.body || {};
    const data = {};
    for (const key of DRIVER_FIELDS) {
      if (b[key] !== void 0) data[key] = b[key] === null ? null : String(b[key]).trim();
    }
    if (b.closeDispatches) {
      const OPEN_TRIP_STATUSES = ["En Route", "Loaded", "Offloading", "Returning", "Delayed"];
      const driver = await prisma.driver.findUnique({ where: { id: req.params.id } });
      const nextStatus = String(data.status ?? driver?.status ?? "").trim();
      const leavesEmployment = ["On Leave", "Off Duty", "Suspended"].includes(nextStatus);
      if (driver && driver.name && leavesEmployment) {
        const actor = req.user?.name || req.user?.email || "Transport Manager";
        const stuck = await prisma.trip.findMany({
          where: { driverName: driver.name, status: { in: OPEN_TRIP_STATUSES } }
        });
        for (const trip of stuck) {
          const closedTrip = await prisma.trip.update({
            where: { id: trip.id },
            data: { status: "Completed", gateInBy: trip.gateInBy || actor }
          });
          await coupleTruckRegistry(closedTrip, "home");
          await coupleTailRegistry(closedTrip, "home");
        }
        if (stuck.length) {
          void notify("HR & Personnel", "Driver Released", driver.name + " was released and " + stuck.length + " open dispatch" + (stuck.length === 1 ? "" : "es") + " closed with him.", "warning", "Transport Manager,HR & Personnel,Fleet Operations,Tracking", { module: "HR & Personnel", eventKey: "driver.released", refId: driver.id, refLabel: driver.staffId || driver.name });
        }
      }
    }
    if (data.staffId) {
      data.staffId = data.staffId.toUpperCase();
      const dupe = await prisma.driver.findFirst({ where: { staffId: data.staffId, NOT: { id: req.params.id } } });
      if (dupe) {
        return res.status(409).json({ error: "Driver ID " + data.staffId + " is already assigned to " + dupe.name + "." });
      }
    }
    res.json(await prisma.driver.update({ where: { id: req.params.id }, data }));
  } catch (e) {
    console.error("PATCH /api/drivers failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not update the driver." });
  }
});
app.post("/api/drivers/:id/licence", authenticate, authorize("Platform Admin", "Transport Manager", "HR", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), express.json({ limit: "16mb" }), async (req, res) => {
  const fileName = String(req.body?.fileName || "").trim();
  const dataUrl = String(req.body?.dataUrl || "");
  if (!fileName) return res.status(400).json({ error: "A file name is required." });
  const match = /^data:([a-z0-9.+\/-]+);base64,(.+)$/i.exec(dataUrl);
  if (!match) return res.status(400).json({ error: "The document must be sent as a base64 data URL." });
  const mime = match[1].toLowerCase();
  const bytes = Math.floor(match[2].length * 3 / 4);
  const allowed = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
  if (!allowed.includes(mime)) {
    return res.status(400).json({ error: "The licence must be a PDF or an image (JPG, PNG, WEBP)." });
  }
  if (bytes > 10 * 1024 * 1024) {
    return res.status(413).json({ error: "That file is larger than 10 MB." });
  }
  try {
    const row = await prisma.driver.update({
      where: { id: req.params.id },
      data: { licenseDocument: dataUrl, licenseDocName: fileName, licenseDocAt: /* @__PURE__ */ new Date() },
      select: { id: true, name: true, staffId: true, licenseDocName: true, licenseDocAt: true }
    });
    try {
      await notify(
        "HR & Personnel",
        "Licence Document Attached",
        row.licenseDocName + " was attached to " + row.name + " (" + row.staffId + ").",
        "info",
        "Transport Manager,HR & Personnel",
        { module: "HR & Personnel", eventKey: "staff.licence_document", refId: row.id, refLabel: row.staffId }
      );
    } catch (_) {
    }
    res.json({ ok: true, ...row, hasLicenseDoc: true });
  } catch (e) {
    if (String(e?.code) === "P2025") return res.status(404).json({ error: "Staff record not found" });
    console.error("POST /api/drivers/:id/licence failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not attach the document." });
  }
});
app.get("/api/drivers/:id/licence", authenticate, async (req, res) => {
  try {
    const row = await prisma.driver.findUnique({
      where: { id: req.params.id },
      select: { name: true, staffId: true, licenseDocName: true, licenseDocAt: true, licenseDocument: true }
    });
    if (!row) return res.status(404).json({ error: "Staff record not found" });
    res.json({
      fileName: row.licenseDocName || null,
      attachedAt: row.licenseDocAt || null,
      dataUrl: row.licenseDocument || null
    });
  } catch (e) {
    console.error("GET /api/drivers/:id/licence failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not read the document." });
  }
});
app.delete("/api/drivers/:id/licence", authenticate, authorize("Platform Admin", "Transport Manager", "HR", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  try {
    await prisma.driver.update({
      where: { id: req.params.id },
      data: { licenseDocument: null, licenseDocName: null, licenseDocAt: null }
    });
    res.status(204).end();
  } catch (e) {
    if (String(e?.code) === "P2025") return res.status(404).json({ error: "Staff record not found" });
    console.error("DELETE /api/drivers/:id/licence failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not remove the document." });
  }
});
app.delete("/api/drivers/:id", authenticate, authorize("Platform Admin", "Transport Manager", "HR", "Fleet Operations", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  try {
    await prisma.driver.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e) {
    console.error("DELETE /api/drivers failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not remove the driver." });
  }
});
app.delete("/api/gate/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Security"), async (req, res) => {
  try {
    await prisma.gateEntry.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e) {
    if (String(e?.code) === "P2025") return res.status(404).json({ error: "Gate entry not found" });
    res.status(500).json({ error: e?.message || "Could not delete gate entry" });
  }
});
async function writeMovement(row) {
  try {
    return await prisma.inventoryMovement.create({ data: row });
  } catch (e) {
    console.error("movement write failed:", e?.message);
    return null;
  }
}
const inventoryStatus = (stock, reorderLevel) => stock === 0 ? "Out of Stock" : stock <= reorderLevel ? "Low Stock" : "In Stock";
const actingUser = (req) => String(req?.user?.name || req?.user?.fullName || req?.user?.email || "System");
app.get("/api/inventory", authenticate, async (_req, res) => {
  res.json(await prisma.inventoryItem.findMany({ orderBy: { name: "asc" } }));
});
app.post("/api/inventory", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const stock = Number(req.body.stock ?? 0);
  const reorderLevel = Number(req.body.reorderLevel ?? 5);
  const status = stock === 0 ? "Out of Stock" : stock <= reorderLevel ? "Low Stock" : "In Stock";
  res.json(await prisma.inventoryItem.create({ data: { ...req.body, stock, reorderLevel, status } }));
});
app.patch("/api/inventory/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const existing = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Not found" });
  const ALLOWED_ITEM_FIELDS = ["name", "sku", "category", "stock", "reorderLevel", "unitCost", "vehicleCompatibility", "supplier", "location"];
  const body = {};
  for (const key of ALLOWED_ITEM_FIELDS) if (req.body?.[key] !== void 0) body[key] = req.body[key];
  if (body.stock != null && (!Number.isFinite(Number(body.stock)) || Number(body.stock) < 0)) {
    return res.status(400).json({ error: "stock must be a non-negative number" });
  }
  if (body.reorderLevel != null && (!Number.isFinite(Number(body.reorderLevel)) || Number(body.reorderLevel) < 0)) {
    return res.status(400).json({ error: "reorderLevel must be a non-negative number" });
  }
  if (body.unitCost != null && (!Number.isFinite(Number(body.unitCost)) || Number(body.unitCost) < 0)) {
    return res.status(400).json({ error: "unitCost must be a non-negative number" });
  }
  const stock = body.stock != null ? Number(body.stock) : existing.stock;
  const reorderLevel = body.reorderLevel != null ? Number(body.reorderLevel) : existing.reorderLevel;
  const status = stock === 0 ? "Out of Stock" : stock <= reorderLevel ? "Low Stock" : "In Stock";
  const updated = await prisma.inventoryItem.update({ where: { id: req.params.id }, data: { ...body, stock, reorderLevel, status } });
  const delta = stock - existing.stock;
  if (delta !== 0) {
    await writeMovement({
      itemId: existing.id,
      itemName: existing.name,
      sku: existing.sku,
      kind: delta < 0 ? "Write-off" : "Adjustment",
      quantity: delta,
      unitCost: existing.unitCost,
      value: Math.abs(delta) * existing.unitCost,
      note: "Stock edited on the store board",
      actedBy: actingUser(req)
    });
  }
  res.json(updated);
});
app.delete("/api/inventory/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  await prisma.inventoryItem.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
app.get("/api/inventory-movements", authenticate, async (req, res) => {
  const itemId = String(req.query.itemId || "");
  res.json(await prisma.inventoryMovement.findMany({
    where: itemId ? { itemId } : void 0,
    orderBy: { actedAt: "desc" },
    take: 500
  }));
});
app.post("/api/inventory/:id/purchase", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: "Item not found" });
  const qty = Math.floor(Number(req.body.qty ?? 0));
  if (!qty || qty <= 0) return res.status(400).json({ error: "A purchase needs a quantity." });
  const unitPrice = Number(req.body.unitPrice ?? 0) || item.unitCost;
  const vendor = String(req.body.vendor || "").trim();
  const existingQty = Math.max(0, item.stock);
  const existingCost = item.unitCost ?? 0;
  const wac = unitPrice > 0 && existingQty + qty > 0 ? (existingQty * existingCost + qty * unitPrice) / (existingQty + qty) : existingCost || unitPrice;
  const stock = item.stock + qty;
  const updated = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: {
      stock,
      status: inventoryStatus(stock, item.reorderLevel),
      unitCost: unitPrice > 0 ? wac : existingCost,
      supplier: vendor || item.supplier
    }
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: "Purchase",
    quantity: qty,
    unitCost: unitPrice,
    value: qty * unitPrice,
    vendor,
    reference: String(req.body.reference || ""),
    note: String(req.body.note || ""),
    actedBy: actingUser(req)
  });
  if (existingCost > 0 && unitPrice > existingCost * 1.15) {
    const pct = Math.round((unitPrice - existingCost) / existingCost * 100);
    await notify("Inventory", "Vendor price increase", `${item.name}: ${vendor || "the vendor"} moved the unit price from ${Math.round(existingCost).toLocaleString()} to ${Math.round(unitPrice).toLocaleString()} (+${pct}%).`, "warning", "Head of Inventory,Transport Manager", { module: "Inventory", eventKey: "inventory.price_increase", refId: item.id, refLabel: item.name, actionRoles: ["Head of Inventory"] });
  }
  const postStock = stock;
  if (postStock > 0) {
    let coverable = stock;
    const paused = await prisma.inventoryRequisition.findMany({
      where: { itemId: item.id, status: "Awaiting Procurement" },
      orderBy: { date: "asc" }
    });
    for (const ticket of paused) {
      if (ticket.quantity > coverable) continue;
      coverable -= ticket.quantity;
      await prisma.inventoryRequisition.update({
        where: { id: ticket.id },
        data: { status: "Awaiting Pickup" }
      });
      await notify("Inventory", "Back in stock \u2014 handoff resumed", `${item.name} is back on the shelf; ${ticket.part} for ${ticket.truckReg} returned to the store floor queue.`, "info", "Inventory,Head of Inventory,Store Floor Attendant,Engineering", { module: "Inventory", eventKey: "inventory.reactivated", refId: ticket.id, refLabel: ticket.part, actionRoles: ["Head of Inventory", "Store Floor Attendant", "Inventory"] });
    }
  }
  res.json(updated);
});
app.post("/api/inventory/:id/adjust", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: "Item not found" });
  const delta = Math.trunc(Number(req.body.delta ?? 0));
  if (!delta) return res.status(400).json({ error: "An adjustment needs a signed quantity." });
  const stock = Math.max(0, item.stock + delta);
  const applied = stock - item.stock;
  const updated = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: { stock, status: inventoryStatus(stock, item.reorderLevel) }
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: delta < 0 ? "Write-off" : "Adjustment",
    quantity: applied,
    unitCost: item.unitCost,
    value: Math.abs(applied) * item.unitCost,
    note: String(req.body.note || ""),
    reference: String(req.body.reference || ""),
    actedBy: actingUser(req)
  });
  res.json(updated);
});
app.post("/api/inventory/import", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const rows = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!rows.length) return res.status(400).json({ error: "No rows to import." });
  let created = 0;
  let updated = 0;
  const skipped = [];
  for (const row of rows) {
    const sku = String(row?.sku || "").trim();
    const name = String(row?.name || "").trim();
    if (!sku || !name) {
      skipped.push(name || sku || "a row with no name or SKU");
      continue;
    }
    const stock = Math.trunc(Number(row.stock ?? 0)) || 0;
    const reorderLevel = Math.trunc(Number(row.reorderLevel ?? 5)) || 0;
    const data = {
      name,
      category: String(row.category || "General").trim() || "General",
      stock,
      reorderLevel,
      unitCost: Number(row.unitCost ?? 0) || 0,
      location: String(row.location || "Main Store").trim() || "Main Store",
      supplier: String(row.supplier || "").trim(),
      vehicleCompatibility: String(row.vehicleCompatibility || row.compatibility || "").trim(),
      status: inventoryStatus(stock, reorderLevel)
    };
    const existing = await prisma.inventoryItem.findUnique({ where: { sku } });
    if (existing) {
      await prisma.inventoryItem.update({ where: { sku }, data });
      updated += 1;
    } else {
      await prisma.inventoryItem.create({ data: { sku, ...data } });
      created += 1;
    }
  }
  res.json({ created, updated, skipped });
});
app.get("/api/inventory-requisitions", authenticate, async (_req, res) => {
  res.json(await prisma.inventoryRequisition.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/inventory-requisitions", authenticate, async (req, res) => {
  const REQ_FIELDS = ["workOrder", "truckReg", "mechanic", "part", "itemId", "quantity", "reason", "unitCost", "decisionNote", "requestGroup", "description", "targetType"];
  const body = req.body || {};
  const data = {};
  for (const key of REQ_FIELDS) if (body[key] !== void 0) data[key] = body[key];
  for (const required of ["workOrder", "truckReg", "mechanic", "part", "quantity", "reason"]) {
    if (data[required] === void 0 || data[required] === null || String(data[required]).trim() === "") {
      return res.status(400).json({ error: `${required} is required to raise a requisition.` });
    }
  }
  res.json(await prisma.inventoryRequisition.create({ data }));
});
app.patch("/api/inventory-requisitions/:id", authenticate, async (req, res) => {
  const EDITABLE_REQUEST_FIELDS = ["status", "decisionNote", "quantity", "reason", "part", "mechanic", "truckReg", "workOrder", "description", "targetType", "requestGroup", "reviewedBy", "reviewedAt"];
  const body = req.body || {};
  const data = {};
  for (const key of EDITABLE_REQUEST_FIELDS) {
    if (body[key] !== void 0) data[key] = body[key];
  }
  if (data.status === "Released") {
    const current = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.id } });
    if (!current || !["Pending", "Awaiting Admin Approval"].includes(current.status)) {
      return res.status(400).json({ error: "This ticket has already moved down the line." });
    }
  }
  res.json(await prisma.inventoryRequisition.update({ where: { id: req.params.id }, data }));
});
app.post("/api/inventory-requisitions/group", authenticate, authorize("Engineering", "Engineering & Maintenance", "Engineering and Maintenance", "Platform Admin", "Transport Manager", "Fleet Field Ops", "Fleet Field Operations"), async (req, res) => {
  const targetType = String(req.body?.targetType || "").trim();
  const truckReg = String(req.body?.truckReg || "").trim();
  const description = String(req.body?.description || "").trim();
  const requestedBy = String(req.body?.requestedBy || req.user?.name || "").trim();
  const workOrder = String(req.body?.workOrder || "").trim();
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!["Truck Head", "Truck Tail", "Workshop"].includes(targetType)) return res.status(400).json({ error: "targetType must be Truck Head, Truck Tail or Workshop." });
  if (targetType !== "Workshop" && !truckReg) return res.status(400).json({ error: "Choose the truck this request is for." });
  if (!description) return res.status(400).json({ error: "Describe what the parts are needed for." });
  if (!lines.length) return res.status(400).json({ error: "Add at least one part line." });
  const group = "EG-" + Math.random().toString(36).slice(2, 8).toUpperCase();
  try {
    const created = [];
    for (const line of lines) {
      const part = String(line?.part || "").trim();
      const quantity = Math.trunc(Number(line?.quantity));
      if (!part || !Number.isFinite(quantity) || quantity <= 0) continue;
      created.push(await prisma.inventoryRequisition.create({
        data: {
          workOrder,
          truckReg: targetType === "Workshop" ? "WORKSHOP" : truckReg,
          mechanic: requestedBy,
          part,
          itemId: String(line?.itemId || "") || null,
          quantity,
          reason: String(line?.reason || "").trim(),
          unitCost: Number(line?.unitCost) || 0,
          status: "Awaiting HOE Review",
          requestGroup: group,
          description,
          targetType
        }
      }));
    }
    if (!created.length) return res.status(400).json({ error: "No valid part line was supplied." });
    await notify("Engineering", "Parts request needs HOE review", `${group} \u2022 ${created.length} line(s) for ${targetType === "Workshop" ? "the workshop" : truckReg}: ${description} \u2014 raised by ${requestedBy}.`, "warning", "Head of Engineering,Engineering Manager,Transport Manager,Platform Admin", { module: "Engineering", eventKey: "engineering.parts_submitted", refId: group, refLabel: truckReg || "Workshop", actionRoles: ["Head of Engineering", "Engineering Manager"] });
    res.status(201).json({ group, lines: created });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
function isEngineeringReviewer(user) {
  const roles = Array.isArray(user?.roles) ? user.roles : [user?.role, ...String(user?.roles || "").split(",")].filter(Boolean).map((r) => String(r).trim());
  return roles.some((r) => ["Head of Engineering", "Engineering Manager", "Platform Admin", "Transport Manager"].includes(r));
}
const HOE_REVIEW_ROLES = [
  "Engineering",
  "Engineering & Maintenance",
  "Engineering and Maintenance",
  "Head of Engineering",
  "Engineering Manager",
  "Platform Admin",
  "Transport Manager"
];
app.post("/api/inventory-requisitions/group/:group/review", authenticate, authorize(...HOE_REVIEW_ROLES), async (req, res) => {
  const group = String(req.params.group);
  const approve = req.body?.approve !== false;
  const note = String(req.body?.note || "").trim();
  const mods = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!isEngineeringReviewer(req.user)) return res.status(403).json({ error: "Only the Engineering Manager may review requests here." });
  try {
    const rows = await prisma.inventoryRequisition.findMany({ where: { requestGroup: group } });
    if (!rows.length) return res.status(404).json({ error: "Request group not found." });
    if (rows.some((r) => r.status !== "Awaiting HOE Review")) {
      return res.status(400).json({ error: "This request has already been reviewed." });
    }
    if (!approve && !note) return res.status(400).json({ error: "A reason is required to decline the request." });
    const by = actingUser(req);
    const now = /* @__PURE__ */ new Date();
    for (const row of rows) {
      const mod = mods.find((m) => String(m?.id) === row.id);
      const data = {
        status: approve ? "Awaiting Admin Approval" : "Rejected",
        reviewedBy: by,
        reviewedAt: now,
        decisionNote: note || null
      };
      if (approve && mod) {
        if (String(mod.part || "").trim()) data.part = String(mod.part).trim();
        const q = Math.trunc(Number(mod.quantity));
        if (Number.isFinite(q) && q > 0) data.quantity = q;
      }
      await prisma.inventoryRequisition.update({ where: { id: row.id }, data });
    }
    const head = rows[0];
    await notify("Engineering", approve ? "Parts request validated \u2014 TM approval needed" : "Parts request declined by HOE", `${group} for ${head.truckReg}: ${head.description || head.reason} \u2014 ${approve ? "validated by " + by + ", awaiting the Transfer Manager." : "declined: " + note}`, approve ? "info" : "warning", "Transport Manager,Engineering,Platform Admin,Parts & Store", { module: "Engineering", eventKey: approve ? "engineering.hoe_approved" : "engineering.hoe_declined", refId: group, refLabel: head.truckReg, actionRoles: approve ? ["Transport Manager"] : ["Engineering", "Head of Engineering", "Engineering Manager"] });
    res.json({ ok: true, group, approved: approve, count: rows.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/inventory-handoffs", authenticate, async (_req, res) => {
  const rows = await prisma.inventoryRequisition.findMany({
    where: { status: { in: ["Awaiting Pickup", "Awaiting Procurement"] } },
    orderBy: { date: "asc" }
  });
  res.json(rows);
});
app.post("/api/inventory-handoffs/:reqId/pick", authenticate, async (req, res) => {
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.reqId } });
  if (!requisition) return res.status(404).json({ error: "Requisition not found" });
  const picked = Boolean(req.body.picked);
  if (picked) {
    if (requisition.status !== "Awaiting Pickup") {
      return res.status(400).json({ error: "This ticket is not awaiting a handover." });
    }
    const updated2 = await prisma.inventoryRequisition.update({
      where: { id: requisition.id },
      data: { pickedBy: actingUser(req) }
    });
    return res.json(updated2);
  }
  const item = requisition.itemId ? await prisma.inventoryItem.findUnique({ where: { id: requisition.itemId } }) : null;
  if (item && item.stock > 0) {
    await prisma.inventoryMovement.create({
      data: {
        itemId: item.id,
        itemName: item.name,
        sku: item.sku,
        kind: "Write-off",
        quantity: -item.stock,
        unitCost: item.unitCost,
        value: item.stock * item.unitCost,
        note: "Attendant found the bin empty \u2014 count corrected",
        reference: requisition.id,
        actedBy: actingUser(req)
      }
    });
    await prisma.inventoryItem.update({ where: { id: item.id }, data: { stock: 0, status: "Out of Stock" } });
  }
  const updated = await prisma.inventoryRequisition.update({
    where: { id: requisition.id },
    data: { status: "Awaiting Procurement" }
  });
  await prisma.procurementRequest.create({
    data: {
      partName: requisition.part,
      quantity: requisition.quantity,
      linkedId: requisition.workOrder || requisition.id,
      truckReg: requisition.truckReg,
      status: "Requested"
    }
  }).catch(() => null);
  await notify("Inventory", "Out of stock \u2014 procurement needed", `${requisition.part} is not on the shelf for ${requisition.truckReg}. A procurement task has been raised.`, "warning", "Head of Inventory,Procurement,Transport Manager", { module: "Inventory", eventKey: "inventory.out_of_stock", refId: requisition.id, refLabel: requisition.part, actionRoles: ["Head of Inventory", "Procurement"] });
  res.json(updated);
});
app.post("/api/inventory-handoffs/:reqId/complete", authenticate, async (req, res) => {
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: req.params.reqId } });
  if (!requisition) return res.status(404).json({ error: "Requisition not found" });
  if (requisition.status !== "Awaiting Pickup") {
    return res.status(400).json({ error: "This ticket is not ready for sign-off." });
  }
  const signature = String(req.body.signature || "");
  if (!signature) {
    return res.status(400).json({ error: "The mechanic must sign before the part leaves the store." });
  }
  const item = requisition.itemId ? await prisma.inventoryItem.findUnique({ where: { id: requisition.itemId } }) : null;
  if (!item) return res.status(400).json({ error: "This ticket was not drawn from the store." });
  const qty = Math.max(0, Math.trunc(Number(req.body.qty ?? requisition.quantity)));
  if (item.stock < qty) {
    return res.status(409).json({ error: `Only ${item.stock} on the shelf \u2014 the handoff cannot complete.` });
  }
  const wac = item.unitCost ?? 0;
  const stock = item.stock - qty;
  const status = stock === 0 ? "Out of Stock" : stock <= item.reorderLevel ? "Low Stock" : "In Stock";
  const updatedItem = await prisma.inventoryItem.update({
    where: { id: item.id },
    data: { stock, status }
  });
  if ((stock <= item.reorderLevel || stock <= 0) && item.stock > Math.max(item.reorderLevel, 0)) {
    await notify(
      "Inventory",
      stock <= 0 ? "Stock depleted" : "Low stock alert",
      `${item.name} dropped to ${stock} on the shelf (threshold: ${item.reorderLevel}) after ${qty} \xD7 ${requisition.part} was released to ${requisition.truckReg}. Initiate procurement to replenish the line.`,
      "warning",
      "Transport Manager,Head of Inventory,Store Floor Attendant",
      { module: "Inventory", eventKey: "inventory.low_stock", refId: item.id, refLabel: item.name, actionRoles: ["Transport Manager"] }
    );
  }
  const releasedValue = qty * wac;
  const updated = await prisma.inventoryRequisition.update({
    where: { id: requisition.id },
    data: {
      status: "Released",
      handoffAt: /* @__PURE__ */ new Date(),
      pickedBy: requisition.pickedBy || actingUser(req),
      signature,
      releasedQty: qty,
      releasedValue
    }
  });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: "Issue",
    quantity: -qty,
    unitCost: wac,
    value: releasedValue,
    reference: requisition.id,
    truckReg: requisition.truckReg,
    note: requisition.part,
    actedBy: actingUser(req)
  });
  await notify("Inventory", "Part handed over", `${requisition.part} x${qty} signed out to ${requisition.truckReg} by ${requisition.mechanic || "the mechanic"} \u2014 ${Math.round(releasedValue).toLocaleString()} posted to the truck.`, "info", "Engineering,Head of Inventory,Transport Manager", { module: "Inventory", eventKey: "inventory.handoff_complete", refId: requisition.id, refLabel: requisition.part, actionRoles: [] });
  res.json({ requisition: updated, item: updatedItem, releasedValue });
});
app.post("/api/inventory/:id/reconcile", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: "Item not found" });
  const observed = Math.trunc(Number(req.body.observed ?? 0));
  const delta = observed - item.stock;
  if (!delta) return res.status(400).json({ error: "The count matches the book \u2014 nothing to reconcile." });
  const stock = Math.max(0, observed);
  const status = stock === 0 ? "Out of Stock" : stock <= item.reorderLevel ? "Low Stock" : "In Stock";
  const updated = await prisma.inventoryItem.update({ where: { id: item.id }, data: { stock, status } });
  await writeMovement({
    itemId: item.id,
    itemName: item.name,
    sku: item.sku,
    kind: delta < 0 ? "Write-off" : "Adjustment",
    quantity: delta,
    unitCost: item.unitCost,
    value: Math.abs(delta) * item.unitCost,
    note: String(req.body.reason || "Physical count") + " \u2014 variance flag",
    actedBy: actingUser(req)
  });
  await notify("Inventory", "Stock count variance", `${item.name}: book ${item.stock}, counted ${observed} (${delta > 0 ? "+" : ""}${delta}). Filed by ${actingUser(req)}.`, "warning", "Head of Inventory,Transport Manager", { module: "Inventory", eventKey: "inventory.variance", refId: item.id, refLabel: item.name, actionRoles: ["Head of Inventory"] });
  res.json(updated);
});
app.post("/api/inventory/:id/release", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store", "Fleet Field Ops", "Fleet Field Operations", "Engineering"), async (req, res) => {
  const qty = Number(req.body.qty ?? 0);
  const reqId = req.body.reqId;
  if (!reqId) return res.status(400).json({ error: "Release requires a valid requisition ID." });
  const requisition = await prisma.inventoryRequisition.findUnique({ where: { id: reqId } });
  if (!requisition || !["Pending", "Awaiting Admin Approval"].includes(requisition.status)) return res.status(400).json({ error: "Requisition not found or already processed." });
  const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ error: "Item not found" });
  await prisma.inventoryRequisition.update({
    where: { id: reqId },
    data: {
      status: item.stock >= qty ? "Awaiting Pickup" : "Awaiting Procurement",
      handoffAt: /* @__PURE__ */ new Date()
    }
  });
  await notify("Engineering", "Part approved \u2014 awaiting store handoff", `${requisition.part} for ${requisition.truckReg} approved. The store will pick it and hand it over.`, "info", "Inventory,Head of Inventory,Store Floor Attendant,Engineering", { module: "Inventory", eventKey: "inventory.handoff_pending", refId: requisition.id, refLabel: requisition.part, actionRoles: ["Head of Inventory", "Store Floor Attendant", "Inventory"] });
  res.json({ ok: true });
});
app.post("/api/fuel-restock-orders", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  const fuelType = String(req.body?.fuelType || "").trim();
  const quantity = Math.trunc(Number(req.body?.quantity));
  const unitPrice = Number(req.body?.unitPrice);
  const vendor = String(req.body?.vendor || "").trim();
  const note = String(req.body?.note || "").trim();
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: "fuelType must be Diesel or Gas" });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: "quantity must be a positive number of litres" });
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) return res.status(400).json({ error: "unitPrice is what the buy costs per litre \u2014 it prices the tank on receiving" });
  try {
    const po = await prisma.procurementRequest.create({
      data: {
        partName: fuelType + " restock \u2014 " + quantity.toLocaleString() + " L",
        quantity,
        linkedId: fuelType,
        kind: "Fuel",
        unitPrice,
        vendor: vendor || null,
        status: "Requested"
      }
    });
    await notify(
      "Fuel & Lubricant",
      "Restock order raised \u2014 " + fuelType,
      quantity.toLocaleString() + " L of " + fuelType + " at " + Math.round(unitPrice).toLocaleString() + "/L" + (vendor ? " from " + vendor : "") + " \u2014 " + actingUser(req) + " authorized the buy. Procurement to deliver.",
      "info",
      "Procurement,Head of Inventory,Lubricant,Transport Manager",
      { module: "Fuel & Lubricant", eventKey: "fuel.restock_ordered", refId: po.id, refLabel: po.partName, actionRoles: ["Procurement"] }
    );
    res.status(201).json(po);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/procurement", authenticate, async (_req, res) => {
  res.json(await prisma.procurementRequest.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/procurement", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store"), async (req, res) => {
  const b = req.body || {};
  const data = {};
  for (const key of ["partName", "quantity", "linkedId", "truckReg", "kind", "unitPrice", "vendor", "status", "requestedBy", "note"]) {
    if (b[key] !== void 0 && b[key] !== null) data[key] = b[key];
  }
  if (!String(data.partName ?? "").trim()) return res.status(400).json({ error: "partName is required \u2014 what is being bought?" });
  const qty = Math.trunc(Number(b.quantity));
  if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: "quantity must be a positive whole number" });
  data.quantity = qty;
  if (!String(data.linkedId ?? "").trim()) {
    data.linkedId = "PO-" + Date.now().toString(36).toUpperCase();
  }
  if (b.date !== void 0) {
    const raw = String(b.date ?? "").trim();
    if (raw) {
      const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T00:00:00.000Z" : raw);
      if (isNaN(d.getTime())) return res.status(400).json({ error: "date must be a date, e.g. 2026-10-22" });
      data.date = d;
    }
  }
  try {
    res.json(await prisma.procurementRequest.create({ data }));
  } catch (e) {
    console.error("POST /api/procurement failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not raise the procurement request." });
  }
});
app.patch("/api/procurement/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Parts & Store"), async (req, res) => {
  const before = await prisma.procurementRequest.findUnique({ where: { id: req.params.id } });
  if (!before) return res.status(404).json({ error: "Procurement request not found" });
  const pr = await prisma.procurementRequest.update({ where: { id: req.params.id }, data: req.body });
  if (req.body.status === "Procured" && before.status !== "Procured") {
    if (before.kind === "Fuel") {
      try {
        const fuelType = LUBRICANT_TYPES.includes(before.linkedId) ? before.linkedId : "Diesel";
        const stock = await prisma.lubricantStock.update({
          where: { fuelType },
          data: { quantity: { increment: before.quantity } }
        });
        const count = await prisma.lubricantRestock.count();
        const row = await prisma.lubricantRestock.create({
          data: {
            reference: lubricantRef(fuelType, count + 1),
            fuelType,
            quantity: before.quantity,
            loggedBy: "PO " + before.id.slice(0, 8) + " \u2014 received by " + actingUser(req),
            unitCost: before.unitPrice ?? null
          }
        });
        await notify(
          "Fuel & Lubricant",
          fuelType + " delivery received",
          "+" + before.quantity.toLocaleString() + " " + lubricantUnit(fuelType) + " received against PO " + before.id.slice(0, 8) + (before.vendor ? " (vendor " + before.vendor + ")" : "") + " \u2014 tank now " + stock.quantity.toLocaleString() + " " + lubricantUnit(fuelType) + ".",
          "success",
          "Lubricant,Lubricant Manager,Fleet Operations,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.restocked", refId: row.id, refLabel: row.reference }
        );
      } catch (e) {
        console.error("fuel PO receive failed:", e.message);
      }
    } else {
      await notify("Engineering", "Part Procured", `Procurement request ${pr.id} (${pr.partName}) marked as Procured.`, "success", void 0, { module: "Engineering", eventKey: "parts.procured", refId: pr.id, refLabel: pr.partName });
    }
  }
  res.json(pr);
});
app.get("/api/fuel", authenticate, async (_req, res) => {
  res.json(await prisma.fuelRequisition.findMany({ orderBy: { createdAt: "desc" } }));
});
app.post("/api/fuel", authenticate, async (req, res) => {
  const FUEL_FIELDS = ["tripId", "truckReg", "driverName", "requiredLitres", "approvedLitres", "expectedConsumption", "standardEfficiency", "odometer", "cost", "date"];
  const body = req.body || {};
  const data = {};
  for (const key of FUEL_FIELDS) if (body[key] !== void 0) data[key] = body[key];
  for (const required of ["tripId", "truckReg", "driverName"]) {
    if (data[required] === void 0 || data[required] === null || String(data[required]).trim() === "") {
      return res.status(400).json({ error: `${required} is required to raise a fuel requisition.` });
    }
  }
  res.json(await prisma.fuelRequisition.create({ data }));
});
app.patch("/api/fuel/:id", authenticate, authorize("Platform Admin", "Transport Manager", "Accounts", "Accountant"), async (req, res) => {
  const before = await prisma.fuelRequisition.findUnique({ where: { id: req.params.id } });
  if (!before) return res.status(404).json({ error: "Fuel record not found" });
  const fuel = await prisma.fuelRequisition.update({ where: { id: req.params.id }, data: req.body });
  const approvedNow = req.body.status === "Approved" && before.status !== "Approved";
  if (approvedNow) {
    const dup = await prisma.expense.findFirst({
      where: { requester: fuel.driverName, amount: fuel.cost, description: `Fuel for ${fuel.truckReg} / trip ${fuel.tripId}` }
    });
    if (!dup) {
      await prisma.expense.create({
        data: {
          requester: fuel.driverName,
          department: "Fleet Manager",
          type: "Fuel",
          category: "Fuel",
          amount: fuel.cost,
          description: `Fuel for ${fuel.truckReg} / trip ${fuel.tripId}`,
          status: "Approved"
        }
      });
    }
  }
  res.json(fuel);
});
app.get("/api/notifications/summary", authenticate, async (req, res) => {
  const rows = await prisma.notification.findMany({
    where: { AND: [await notificationScope(req), notDismissed(req)] },
    select: { module: true, category: true, title: true, body: true, read: true, readBy: true, actionRequired: true, actionRoles: true }
  });
  const me = String(req.user?.id || "");
  const byModule = {};
  let unread = 0;
  let action = 0;
  let actionAll = 0;
  for (const row of rows) {
    const moduleName = row.module || classifyNotification(row).module;
    const isRead = row.read || (row.readBy || []).includes(me);
    const needsMe = (row.actionRoles || []).some(
      (role) => [req.user?.role, ...Array.isArray(req.user?.roles) ? req.user.roles : []].includes(role)
    );
    const bucket = byModule[moduleName] = byModule[moduleName] || {
      module: moduleName,
      total: 0,
      unread: 0,
      action: 0,
      actionAll: 0
    };
    bucket.total += 1;
    if (!isRead) {
      bucket.unread += 1;
      unread += 1;
    }
    if (needsMe) actionAll += 1;
    if (needsMe && !isRead) {
      bucket.action += 1;
      bucket.actionAll += 1;
      action += 1;
    }
  }
  res.json({
    total: rows.length,
    unread,
    action,
    actionAll,
    modules: Object.values(byModule).sort((a, b) => b.unread - a.unread || a.module.localeCompare(b.module))
  });
});
app.get("/api/notifications/unread", authenticate, async (req, res) => {
  const count = await prisma.notification.count({
    where: { read: false, NOT: { readBy: { has: String(req.user?.id || "") } }, AND: [await notificationScope(req), notDismissed(req)] }
  });
  res.json({ count });
});
const LUBRICANT_TYPES = ["Diesel", "Gas"];
const LUBRICANT_WRITE_ROLES = [
  "Lubricant",
  "Lubricant Manager",
  "Lubricant Operations",
  "Inventory",
  "Fuel Manager",
  "Fleet Operations",
  "Transport Manager",
  "Platform Admin"
];
function lubricantRef(fuelType, seq) {
  return (fuelType === "Diesel" ? "DSL-" : "GAS-") + String(seq).padStart(5, "0");
}
async function ensureLubricantStock(fuelType) {
  return prisma.lubricantStock.upsert({
    where: { fuelType },
    update: {},
    create: { fuelType, quantity: 0, minLevel: fuelType === "Diesel" ? 2e3 : 100 }
  });
}
function lubricantUnit(fuelType) {
  return fuelType === "Gas" ? "KG" : "LITRES";
}
async function lubricantPrices() {
  const rows = await prisma.fuelPrice.findMany();
  const out = { Diesel: 0, Gas: 0 };
  for (const r of rows) if (LUBRICANT_TYPES.includes(r.fuelType)) out[r.fuelType] = r.pricePerLitre;
  return out;
}
const LUBRICANT_RELEASED_STATUSES = ["Scheduled", "Loaded", "En Route", "Offloading", "Returning", "Delayed", "Completed"];
function lubricantGate(status) {
  return LUBRICANT_RELEASED_STATUSES.includes(String(status ?? "").trim()) ? "released" : "waiting";
}
function tripLubricantRequest(directCosts) {
  const dc = directCosts && typeof directCosts === "object" ? directCosts : {};
  const type = LUBRICANT_TYPES.includes(dc.lubricantType) ? dc.lubricantType : null;
  const qty = Number(dc.lubricantQuantity);
  if (!type || !Number.isFinite(qty) || qty <= 0) return null;
  return { fuelType: type, quantity: qty };
}
function tripLubricantApproval(directCosts) {
  const dc = directCosts && typeof directCosts === "object" ? directCosts : {};
  const litres = Number(dc.lubricantApprovedLitres);
  if (!Number.isFinite(litres) || litres <= 0) return null;
  return {
    litres,
    by: String(dc.lubricantApprovedBy || ""),
    at: String(dc.lubricantApprovedAt || "")
  };
}
async function lubricantPending(limit = 200) {
  const trips = await prisma.trip.findMany({ orderBy: { createdAt: "desc" }, take: 500 });
  const disbursed = await prisma.lubricantDisbursal.findMany({ select: { tripId: true } });
  const done = new Set(disbursed.map((d) => d.tripId));
  const pending = [];
  for (const t of trips) {
    if (done.has(t.id)) continue;
    if (["Stopped", "Declined", "Completed", "Returning", "Returned"].includes(String(t.status))) continue;
    const req = tripLubricantRequest(t.directCosts);
    if (!req) continue;
    pending.push({ trip: t, request: req, gate: lubricantGate(t.status) });
    if (pending.length >= limit) break;
  }
  return pending;
}
function lubricantKey(value) {
  return String(value || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
}
async function lubricantTripVehicles(trips) {
  const [drivers, heads, tails] = await Promise.all([
    prisma.driver.findMany(),
    prisma.truck.findMany(),
    prisma.tail.findMany()
  ]);
  const driverById = new Map(drivers.map((d) => [d.id, d]));
  const headById = new Map(heads.map((h) => [h.id, h]));
  const tailById = new Map(tails.map((t) => [t.id, t]));
  const headByKey = /* @__PURE__ */ new Map();
  for (const h of heads) {
    for (const key of [lubricantKey(h.registration), lubricantKey(h.cabId)]) {
      if (key && !headByKey.has(key)) headByKey.set(key, h);
    }
  }
  const tailByKey = /* @__PURE__ */ new Map();
  for (const t of tails) {
    const key = lubricantKey(t.number);
    if (key && !tailByKey.has(key)) tailByKey.set(key, t);
  }
  const driverByName = /* @__PURE__ */ new Map();
  const driverByPhone = /* @__PURE__ */ new Map();
  for (const d of drivers) {
    const name = String(d.name || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (name && !driverByName.has(name)) driverByName.set(name, d);
    const phone = String(d.phone || "").replace(/\D/g, "").slice(-10);
    if (phone && !driverByPhone.has(phone)) driverByPhone.set(phone, d);
  }
  const out = {};
  for (const t of trips) {
    const parts = String(t.truckReg || "").split("/").map((p) => p.trim()).filter(Boolean);
    const headKey = parts.length > 1 ? parts[0] : void 0;
    const tailKey = lubricantKey(t.tailNumber) || lubricantKey(parts.length > 1 ? parts[1] : parts[0]);
    const head = t.headId && headById.get(t.headId) || (headKey ? headByKey.get(lubricantKey(headKey)) : void 0) || null;
    const tail = t.tailId && tailById.get(t.tailId) || (tailKey ? tailByKey.get(tailKey) : void 0) || null;
    const driver = t.driverId && driverById.get(t.driverId) || driverByName.get(String(t.driverName || "").trim().toLowerCase().replace(/\s+/g, " ")) || null;
    out[t.id] = { driver: driver || null, head: head || null, tail: tail || null };
  }
  return out;
}
app.get("/api/lubricant/overview", authenticate, async (_req, res) => {
  try {
    const stocks = await Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock));
    const [prices, restockCount, disbursals, pending] = await Promise.all([
      lubricantPrices(),
      prisma.lubricantRestock.count(),
      prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: "desc" } }),
      lubricantPending()
    ]);
    const startOfDay = /* @__PURE__ */ new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const today = disbursals.filter((d) => new Date(d.createdAt) >= startOfDay);
    const dayLitres = { Diesel: 0, Gas: 0 };
    let dayAmount = 0;
    for (const d of today) {
      dayLitres[d.fuelType] = (dayLitres[d.fuelType] || 0) + d.quantity;
      dayAmount += d.amount;
    }
    res.json({
      stocks: stocks.map((s) => ({ ...s, unit: lubricantUnit(s.fuelType), low: s.quantity < s.minLevel })),
      prices,
      counts: { restock: restockCount, disbursal: disbursals.length, requests: pending.length },
      daily: { litres: dayLitres, amount: dayAmount, trucks: new Set(today.map((d) => d.tripId)).size },
      totals: {
        litres: LUBRICANT_TYPES.reduce((acc, t) => {
          acc[t] = disbursals.filter((d) => d.fuelType === t).reduce((s, d) => s + d.quantity, 0);
          return acc;
        }, {}),
        amount: disbursals.reduce((s, d) => s + d.amount, 0)
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/lubricant/restocks", authenticate, async (_req, res) => {
  try {
    const rows = await prisma.lubricantRestock.findMany({ orderBy: { createdAt: "desc" } });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/lubricant/restocks", authenticate, authorize(...LUBRICANT_WRITE_ROLES), async (req, res) => {
  const fuelType = String(req.body?.fuelType || "").trim();
  const quantity = Number(req.body?.quantity);
  const loggedBy = actingUser(req);
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: "fuelType must be Diesel or Gas" });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: "quantity must be a positive number" });
  const unitCost = Number(req.body?.unitCost);
  const restockCost = Number.isFinite(unitCost) && unitCost > 0 ? unitCost : null;
  try {
    const count = await prisma.lubricantRestock.count();
    const row = await prisma.lubricantRestock.create({
      data: { reference: lubricantRef(fuelType, count + 1), fuelType, quantity, loggedBy, unitCost: restockCost }
    });
    const stock = await prisma.lubricantStock.update({
      where: { fuelType },
      data: { quantity: { increment: quantity } }
    });
    try {
      await notify(
        "Lubricant",
        fuelType + " Restocked",
        "+" + quantity.toLocaleString() + " " + lubricantUnit(fuelType) + " logged by " + loggedBy + " \u2014 available now " + stock.quantity.toLocaleString() + " " + lubricantUnit(fuelType) + ".",
        "success",
        "Lubricant,Lubricant Manager,Fleet Operations,Transport Manager",
        { module: "Fuel & Lubricant", eventKey: "fuel.restocked" }
      );
    } catch (_) {
    }
    res.status(201).json({ ...row, stock: { ...stock, unit: lubricantUnit(fuelType) } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/lubricant/requests", authenticate, async (_req, res) => {
  try {
    const pending = await lubricantPending();
    const vehicles = await lubricantTripVehicles(pending.map((p) => p.trip));
    const prices = await lubricantPrices();
    res.json(pending.map(({ trip, request }) => ({
      ...trip,
      ...vehicles[trip.id],
      request,
      approval: tripLubricantApproval(trip.directCosts),
      approvedByFleetOps: !!trip.directCosts?.lubricantApprovedLitres,
      unitPrice: prices[request.fuelType] || 0,
      estimatedAmount: (prices[request.fuelType] || 0) * request.quantity
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/lubricant/disbursals", authenticate, async (_req, res) => {
  try {
    const rows = await prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: "desc" }, take: 1e3 });
    const trips = rows.length ? await prisma.trip.findMany({ where: { id: { in: Array.from(new Set(rows.map((r) => r.tripId))) } } }) : [];
    const vehicles = await lubricantTripVehicles(trips);
    const tripById = new Map(trips.map((t) => [t.id, t]));
    res.json(rows.map((r) => {
      const trip = tripById.get(r.tripId);
      return {
        ...r,
        unit: lubricantUnit(r.fuelType),
        reference: dispatchRef(r.tripId),
        ...vehicles[r.tripId] || { driver: null, head: null, tail: null },
        approval: tripLubricantApproval(trip ? trip.directCosts : null),
        trip: trip || null
      };
    }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/lubricant/disbursals", authenticate, authorize(...LUBRICANT_WRITE_ROLES), async (req, res) => {
  const tripId = String(req.body?.tripId || "").trim();
  const fuelType = String(req.body?.fuelType || "").trim();
  const quantity = Number(req.body?.quantity);
  const dispensedBy = String(req.body?.dispensedBy || "").trim();
  if (!tripId) return res.status(400).json({ error: "tripId is required" });
  if (!LUBRICANT_TYPES.includes(fuelType)) return res.status(400).json({ error: "fuelType must be Diesel or Gas" });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: "quantity must be a positive number" });
  if (!dispensedBy) return res.status(400).json({ error: "dispensedBy is required" });
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) return res.status(404).json({ error: "Dispatch not found" });
    const duplicate = await prisma.lubricantDisbursal.findFirst({ where: { tripId } });
    if (["Stopped", "Declined"].includes(String(trip.status ?? "").trim())) {
      return res.status(409).json({
        error: dispatchRef(tripId) + " was " + (String(trip.status).toLowerCase() === "stopped" ? "declined" : String(trip.status).toLowerCase()) + " \u2014 there is nothing to dispense for."
      });
    }
    if (lubricantGate(trip.status) !== "released") {
      return res.status(409).json({
        error: "The Transport Manager has not cleared " + dispatchRef(tripId) + " yet (status: " + (String(trip.status || "Requested") || "Requested") + ") \u2014 his approval is the release; ask him to approve the dispatch first."
      });
    }
    if (duplicate) {
      return res.status(409).json({
        error: "Lubricant was already dispensed for " + dispatchRef(tripId) + " (" + duplicate.quantity.toLocaleString() + " " + lubricantUnit(duplicate.fuelType) + " by " + duplicate.dispensedBy + "). One disbursal per dispatch."
      });
    }
    const authorizedLitres = tripLubricantApproval(trip.directCosts);
    if (authorizedLitres && quantity > authorizedLitres.litres) {
      return res.status(409).json({
        error: "The Transport Manager authorized " + authorizedLitres.litres.toLocaleString() + " " + lubricantUnit(fuelType) + " for " + dispatchRef(tripId) + " \u2014 " + quantity.toLocaleString() + " cannot be dispensed. Ask for the extra litres first."
      });
    }
    const stock = await ensureLubricantStock(fuelType);
    if (quantity > stock.quantity) {
      return res.status(409).json({
        error: "Only " + stock.quantity.toLocaleString() + " " + lubricantUnit(fuelType) + " of " + fuelType + " is in the tank \u2014 restock before dispensing " + quantity.toLocaleString() + "."
      });
    }
    const prices = await lubricantPrices();
    const unitPrice = prices[fuelType] || 0;
    if (unitPrice <= 0) {
      return res.status(409).json({ error: "The Transport Manager has not set the " + fuelType + " price per litre yet \u2014 the cost cannot be computed." });
    }
    const row = await prisma.lubricantDisbursal.create({
      data: {
        tripId,
        fuelType,
        quantity,
        dispensedBy,
        unitPrice,
        amount: Math.round(quantity * unitPrice * 100) / 100,
        destination: trip.dropoff || null
      }
    });
    const after = await prisma.lubricantStock.update({
      where: { fuelType },
      data: { quantity: { decrement: quantity } }
    });
    try {
      await notify(
        "Lubricant",
        "Successful " + fuelType.toLowerCase() + " disbursal",
        quantity.toLocaleString() + " " + lubricantUnit(fuelType) + " \u2022 " + dispatchRef(tripId) + " \u2022 \u20A6" + row.amount.toLocaleString() + " \u2022 dispensed by " + dispensedBy,
        "success",
        "Lubricant,Lubricant Manager,Fleet Operations,Transport Manager",
        { module: "Fuel & Lubricant", eventKey: "fuel.dispensed", refId: tripId, refLabel: dispatchRef(tripId) }
      );
      if (after.quantity < after.minLevel) {
        await notify(
          "Lubricant",
          fuelType + " Inventory is running low",
          "Current Stock: " + after.quantity.toLocaleString() + " " + lubricantUnit(fuelType) + " (minimum " + after.minLevel.toLocaleString() + ")",
          "warning",
          "Lubricant,Lubricant Manager,Fleet Operations,Transport Manager",
          {
            module: "Fuel & Lubricant",
            eventKey: "fuel.low_stock",
            refLabel: fuelType,
            // Buying more is the Transport Manager's decision.
            actionRoles: ["Transport Manager"]
          }
        );
      }
    } catch (_) {
    }
    res.status(201).json({ ...row, unit: lubricantUnit(fuelType), reference: dispatchRef(tripId), stock: after });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.patch("/api/lubricant/disbursals/:id", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  const status = String(req.body?.status || "").trim();
  const note = String(req.body?.note || "").trim();
  if (!["Pending", "Approved", "Declined"].includes(status)) {
    return res.status(400).json({ error: "status must be Pending, Approved or Declined" });
  }
  try {
    const row = await prisma.lubricantDisbursal.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Disbursal record not found" });
    const reviewedBy = req.user.name || req.user.email || "Transport Manager";
    const updated = await prisma.lubricantDisbursal.update({
      where: { id: row.id },
      data: { status, reviewedBy, reviewedAt: /* @__PURE__ */ new Date(), reviewNote: note || null }
    });
    try {
      const unit = lubricantUnit(row.fuelType);
      const what = row.quantity.toLocaleString() + " " + unit + " for " + dispatchRef(row.tripId);
      await notify(
        "Lubricant",
        status === "Approved" ? "Disbursal endorsed" : status === "Declined" ? "Disbursal flagged" : "Disbursal reopened",
        status === "Approved" ? what + " endorsed by " + reviewedBy + "." : status === "Declined" ? what + " was flagged by " + reviewedBy + (note ? " \u2014 " + note : "") + "." : "The review of " + what + " was reopened.",
        status === "Declined" ? "warning" : "success",
        "Lubricant,Lubricant Manager,Fleet Operations,Transport Manager",
        {
          module: "Fuel & Lubricant",
          eventKey: status === "Approved" ? "fuel.disbursal_endorsed" : status === "Declined" ? "fuel.disbursal_flagged" : "fuel.disbursal_reopened",
          refId: row.id,
          refLabel: dispatchRef(row.tripId)
        }
      );
    } catch (_) {
    }
    res.json(updated);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/trips/:id/voucher", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  const status = String(req.body?.status || "").trim();
  const note = String(req.body?.note || "").trim();
  if (!["Pending", "Approved", "Declined"].includes(status)) {
    return res.status(400).json({ error: "status must be Pending, Approved or Declined" });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: "Dispatch not found" });
    const dc = trip.directCosts && typeof trip.directCosts === "object" ? { ...trip.directCosts } : {};
    const by = req.user.name || req.user.email || "Transport Manager";
    dc.voucher = { status, by, at: (/* @__PURE__ */ new Date()).toISOString(), note: note || null };
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      await notify(
        "Accounts",
        "Voucher " + (status === "Approved" ? "approved" : status === "Declined" ? "declined" : "reopened"),
        what + "'s direct-cost voucher was " + (status === "Approved" ? "approved" : status === "Declined" ? "declined" : "reopened") + " by " + by + (note ? " \u2014 " + note : "") + ".",
        status === "Declined" ? "warning" : "success",
        "Accounts,Transport Manager,Fleet Operations",
        { module: "Accounts", eventKey: "accounts.voucher_" + status.toLowerCase(), refId: trip.id, refLabel: what }
      );
    } catch (_) {
    }
    res.json({ ok: true, tripId: trip.id, voucher: updated.directCosts?.voucher ?? null });
  } catch (e) {
    console.error("POST /api/trips/:id/voucher failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not record the voucher decision." });
  }
});
const DIRECT_COST_KEYS = ["tripAllowance", "returnWaybill", "motorBoy", "ticket", "extraAllowance", "bonus"];
const DISBURSEMENT_STATUSES = ["Disbursed (Funds Released to Driver)", "Reconciled (Journey Concluded)"];
const PENDING_DISBURSAL = "Pending Disbursal";
function costSheet(trip) {
  return trip && trip.directCosts && typeof trip.directCosts === "object" ? { ...trip.directCosts } : {};
}
app.post("/api/trips/:id/disbursement", authenticate, authorize("Accounts", "Accountant", "Platform Admin"), async (req, res) => {
  const body = req.body || {};
  const status = String(body.status || "").trim();
  if (status && status !== PENDING_DISBURSAL && !DISBURSEMENT_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Unknown disbursement status: " + status });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: "Dispatch not found" });
    const dc = costSheet(trip);
    const amounts = body.amounts && typeof body.amounts === "object" ? body.amounts : {};
    let corrected = 0;
    for (const key of DIRECT_COST_KEYS) {
      if (!(key in amounts)) continue;
      const value = Number(amounts[key]);
      if (!Number.isFinite(value) || value < 0) {
        return res.status(400).json({ error: key + " must be a number of naira or more" });
      }
      if (Number(dc[key] || 0) !== value) corrected += 1;
      dc[key] = value;
    }
    const by = req.user.name || req.user.email || "Accounts";
    if (status === PENDING_DISBURSAL) {
      delete dc.disbursement;
    } else {
      dc.disbursement = {
        paymentMethod: String(body.paymentMethod || "").trim(),
        bankRef: String(body.bankRef || "").trim(),
        officer: String(body.officer || "").trim(),
        status,
        at: (/* @__PURE__ */ new Date()).toISOString(),
        by
      };
    }
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      const message = status === PENDING_DISBURSAL ? what + " was reopened by Accounts - the disbursal captured against it was withdrawn." : what + " was " + (status === DISBURSEMENT_STATUSES[1] ? "reconciled" : "disbursed") + " by " + by + (dc.disbursement.paymentMethod ? " via " + dc.disbursement.paymentMethod : "") + (dc.disbursement.bankRef ? " (ref " + dc.disbursement.bankRef + ")" : "") + (corrected ? " - " + corrected + " cost figure(s) corrected on capture" : "") + ".";
      await notify(
        "Accounts",
        "Direct cost " + (status === PENDING_DISBURSAL ? "disbursal reopened" : "disbursed"),
        message,
        status === PENDING_DISBURSAL ? "warning" : "success",
        "Accounts,Transport Manager,Fleet Operations",
        {
          module: "Accounts",
          eventKey: "accounts.disbursement_" + (status === PENDING_DISBURSAL ? "reopened" : "captured"),
          refId: trip.id,
          refLabel: what
        }
      );
    } catch (_) {
    }
    res.json({ ok: true, tripId: trip.id, directCosts: updated.directCosts });
  } catch (e) {
    console.error("POST /api/trips/:id/disbursement failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not record the disbursal." });
  }
});
app.post("/api/trips/:id/direct-cost", authenticate, authorize("Accounts", "Accountant", "Platform Admin"), async (req, res) => {
  const body = req.body || {};
  const key = String(body.key || "").trim();
  const label = String(body.label || "").trim();
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ error: "Amount must be a number of naira or more" });
  }
  if (!key && !label) {
    return res.status(400).json({ error: "Name the cost, or pick the category it belongs to" });
  }
  if (key && !DIRECT_COST_KEYS.includes(key)) {
    return res.status(400).json({ error: "Unknown direct cost category: " + key });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!trip) return res.status(404).json({ error: "Dispatch not found" });
    const dc = costSheet(trip);
    const by = req.user.name || req.user.email || "Accounts";
    const at = (/* @__PURE__ */ new Date()).toISOString();
    if (key) {
      dc[key] = amount;
    } else {
      const extras = Array.isArray(dc.extras) ? dc.extras.slice() : [];
      const existing = extras.findIndex((line) => String(line?.label || "").toLowerCase() === label.toLowerCase());
      if (existing >= 0) extras[existing] = { ...extras[existing], amount, at, by };
      else extras.push({ label, amount, at, by });
      dc.extras = extras;
    }
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { directCosts: dc } });
    try {
      const what = dispatchRef(trip.id);
      await notify(
        "Accounts",
        "Direct cost added",
        what + ": " + (key || label) + " recorded at NGN " + amount.toLocaleString() + " by " + by + ".",
        "info",
        "Accounts,Transport Manager,Fleet Operations",
        { module: "Accounts", eventKey: "accounts.direct_cost_added", refId: trip.id, refLabel: what }
      );
    } catch (_) {
    }
    res.json({ ok: true, tripId: trip.id, directCosts: updated.directCosts });
  } catch (e) {
    console.error("POST /api/trips/:id/direct-cost failed:", e?.message || e);
    res.status(500).json({ error: e?.message || "Could not record the cost." });
  }
});
app.get("/api/lubricant/notifications", authenticate, async (_req, res) => {
  try {
    const [stocks, pending, disbursals, restocks, pushed, fuelDesk] = await Promise.all([
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock)),
      lubricantPending(20),
      prisma.lubricantDisbursal.findMany({ orderBy: { createdAt: "desc" }, take: 20 }),
      prisma.lubricantRestock.findMany({ orderBy: { createdAt: "desc" }, take: 10 }),
      // The rows above are built from the events themselves, so OUR OWN persisted
      // Lubricant alerts are skipped here — they are what the bell is for, and the
      // page was otherwise showing every restock and disbursal twice.
      prisma.notification.findMany({ where: { AND: [{ category: { not: "Lubricant" } }, { audience: { contains: "Lubricant" } }] }, orderBy: { createdAt: "desc" }, take: 30 }),
      // The desk's OWN queue: a walk-in buyer with a paper slip, or an internal
      // draw (a mechanic washing an engine). These live in FuelRequest, not on a
      // dispatch, so they are listed here rather than in the trip feed below —
      // this page is where the diesel attendant looks.
      // (Order matters: this must stay LAST, or `pushed` and `fuelDesk` swap and
      // the feed silently shows neither.)
      prisma.fuelRequest.findMany({ where: { status: { in: ["Requested", "Authorized"] } }, orderBy: { createdAt: "desc" }, take: 20 })
    ]);
    const vehicles = await lubricantTripVehicles(pending.map((p) => p.trip));
    const feed = [];
    for (const s of stocks) {
      if (s.quantity < s.minLevel) {
        feed.push({
          id: "low-" + s.fuelType,
          kind: "low-stock",
          severity: "warning",
          title: s.fuelType + " Inventory is running low",
          body: "Current Stock: " + s.quantity.toLocaleString() + " " + lubricantUnit(s.fuelType),
          at: s.updatedAt
        });
      }
    }
    for (const { trip, request } of pending) {
      const v = vehicles[trip.id] || {};
      feed.push({
        id: "wait-" + trip.id,
        kind: "request",
        severity: "info",
        tripId: trip.id,
        title: "New Dispatch waiting for Lubricant",
        body: (v.driver?.name || trip.driverName || "Unassigned") + " \u2022 " + dispatchRef(trip.id) + " \u2022 " + request.quantity.toLocaleString() + " " + lubricantUnit(request.fuelType),
        at: trip.assignedAt || trip.updatedAt || trip.createdAt
      });
    }
    for (const d of disbursals) {
      feed.push({
        id: "dis-" + d.id,
        kind: "disbursal",
        severity: "success",
        tripId: d.tripId,
        title: "Successful " + String(d.fuelType).toLowerCase() + " disbursal",
        body: d.quantity.toLocaleString() + " " + lubricantUnit(d.fuelType) + " \u2022 " + dispatchRef(d.tripId),
        at: d.createdAt
      });
    }
    for (const f of fuelDesk) {
      const unit = lubricantUnit(f.fuelType);
      feed.push({
        id: "fuel-" + f.id,
        kind: "fuel-request",
        severity: f.status === "Authorized" ? "info" : "warning",
        title: "New " + f.fuelType + " request \u2014 " + f.quantity.toLocaleString() + " " + unit + " (" + f.reference + ")",
        body: (f.source === "Walk-In Sale" ? "Walk-in buyer" : "Internal draw") + " \u2022 " + f.requestedBy + (f.requestedFor ? " \u2022 " + f.requestedFor : "") + (f.purpose ? " \u2022 " + f.purpose : "") + (f.status === "Authorized" ? " \u2022 cleared, dispense at the pump" : " \u2022 the desk dispenses it"),
        at: f.createdAt
      });
    }
    for (const r of restocks) {
      feed.push({
        id: "res-" + r.id,
        kind: "restock",
        severity: "success",
        title: String(r.fuelType) + " restocked",
        body: r.reference + " \u2022 +" + r.quantity.toLocaleString() + " " + lubricantUnit(r.fuelType) + " \u2022 " + r.loggedBy,
        at: r.createdAt
      });
    }
    for (const n of pushed) {
      feed.push({
        id: "note-" + n.id,
        kind: "note",
        severity: n.severity,
        persisted: true,
        title: n.title,
        body: n.body,
        at: n.createdAt
      });
    }
    feed.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    res.json(feed);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/fuel-prices", authenticate, async (req, res) => {
  try {
    res.json(await prisma.fuelPrice.findMany({ orderBy: { fuelType: "asc" } }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.put("/api/fuel-prices", authenticate, authorize("Transport Manager", "Platform Admin"), async (req, res) => {
  const t = String(req.body?.fuelType || "").trim();
  const p = Number(req.body?.pricePerLitre);
  if (!["Diesel", "Gas"].includes(t)) return res.status(400).json({ error: "fuelType must be Diesel or Gas" });
  if (!Number.isFinite(p) || p <= 0) return res.status(400).json({ error: "pricePerLitre must be a positive number" });
  try {
    const row = await prisma.fuelPrice.upsert({
      where: { fuelType: t },
      update: { pricePerLitre: p, updatedBy: req.user.name || req.user.email },
      create: { fuelType: t, pricePerLitre: p, updatedBy: req.user.name || req.user.email }
    });
    try {
      await notify(
        "Operations",
        "Fuel Price Updated",
        `${t} price is now \u20A6${p.toLocaleString()} per litre (set by ${req.user.name || "Transport Manager"}).`,
        "info",
        "Transport Manager,Fleet Operations",
        { module: "Fuel & Lubricant", eventKey: "fuel.price_updated", refLabel: t }
      );
    } catch (_) {
    }
    res.json(row);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
const FUEL_REQUEST_SOURCES = ["Walk-In Sale", "Internal Use"];
const FUEL_REQUEST_DESK_ROLES = [
  "Lubricant",
  "Lubricant Manager",
  "Lubricant Operations",
  "Fuel Manager",
  "Fuel Management",
  "Fleet Operations",
  "Transport Manager",
  "Platform Admin"
];
function fuelRequestRef(seq) {
  return "FQ-" + String(seq).padStart(5, "0");
}
function normaliseFuelSource(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (/walk|customer|buyer|external|sale|yard buy/.test(raw)) return "Walk-In Sale";
  return "Internal Use";
}
async function createFuelRequestRow(data) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const seq = await prisma.fuelRequest.count() + 1 + attempt;
    try {
      return await prisma.fuelRequest.create({ data: { ...data, reference: fuelRequestRef(seq) } });
    } catch (e) {
      if (e?.code !== "P2002") throw e;
    }
  }
  throw new Error("Could not allocate a fuel request reference");
}
function mayWorkFuelDesk(req) {
  const held = Array.isArray(req.user?.roles) ? req.user.roles : [String(req.user?.role || "")];
  return FUEL_REQUEST_DESK_ROLES.some((r) => held.includes(r));
}
const isFuelPartner = (req) => String(req.user?.role || "") === "Customer Portals (External)";
app.post("/api/fuel-requests", authenticate, async (req, res) => {
  if (isFuelPartner(req)) {
    return res.status(403).json({ error: "Partner accounts cannot open a tank draw \u2014 raise it with the fuel desk." });
  }
  const asked = String(req.body?.fuelType || "Diesel");
  const fuelType = LUBRICANT_TYPES.includes(asked) ? asked : "Diesel";
  const quantity = Number(req.body?.quantity);
  const requestedBy = String(req.body?.requestedBy || req.user?.name || "").trim();
  const source = normaliseFuelSource(req.body?.source);
  const typedFor = String(req.body?.requestedFor || "").trim();
  const requestedFor = typedFor ? await canonicalPartnerCompany(typedFor).catch(() => typedFor) : null;
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "quantity is what is asked for \u2014 it must be a positive number of litres" });
  }
  if (!requestedBy) {
    return res.status(400).json({ error: "requestedBy is who is asking: the buyer on the slip, the mechanic, or the department" });
  }
  try {
    const row = await createFuelRequestRow({
      fuelType,
      quantity,
      source,
      requestedBy,
      requestedById: req.user?.id || null,
      requestedByEmail: req.user?.email || null,
      requestedFor,
      purpose: String(req.body?.purpose || "").trim() || null,
      buyerPhone: String(req.body?.buyerPhone || "").trim() || null,
      plateNumber: String(req.body?.plateNumber || "").trim() || null,
      note: String(req.body?.note || "").trim() || null,
      status: "Requested",
      targetType: String(req.body?.targetType || "").trim() || null
    });
    try {
      const unit = lubricantUnit(row.fuelType);
      const who = source === "Walk-In Sale" ? row.requestedBy + " is at the desk to buy" : row.requestedBy + " raised an internal draw" + (requestedFor ? " for " + requestedFor : "");
      await notify(
        "Lubricant",
        "New " + row.fuelType + " request \u2014 " + row.quantity.toLocaleString() + " " + unit,
        row.reference + " \u2022 " + who + ": " + row.quantity.toLocaleString() + " " + unit + " of " + row.fuelType + (row.purpose ? " \u2022 " + row.purpose : "") + ". The diesel desk dispenses it.",
        "warning",
        "Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager",
        {
          module: "Fuel & Lubricant",
          eventKey: "fuel.request_raised",
          refId: row.id,
          refLabel: row.reference,
          actionRoles: ["Lubricant", "Lubricant Manager", "Fuel Manager"]
        }
      );
    } catch (_) {
    }
    res.status(201).json({ ...row, unit: lubricantUnit(row.fuelType) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/fuel-requests", authenticate, async (req, res) => {
  try {
    const statuses = String(req.query?.status || "").split(",").map((s) => s.trim()).filter(Boolean);
    const source = String(req.query?.source || "").trim();
    const where = {};
    if (statuses.length) where.status = { in: statuses };
    if (source) where.source = normaliseFuelSource(source);
    if (isFuelPartner(req)) {
      const company = await partnerCompanyForUser(req.user.id, req.user.email, req.user.role);
      where.requestedFor = { equals: company || "\0", mode: "insensitive" };
    } else if (String(req.query?.mine || "") === "1") {
      where.requestedById = String(req.user?.id || "");
    }
    const limit = Math.min(Number(req.query?.limit) || 200, 500);
    const [rows, prices, tanks, all] = await Promise.all([
      prisma.fuelRequest.findMany({ where, orderBy: { createdAt: "desc" }, take: limit }),
      lubricantPrices(),
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock)),
      prisma.fuelRequest.findMany({ select: { status: true, source: true } })
    ]);
    const counts = { requested: 0, authorized: 0, dispensed: 0, declined: 0, walkIn: 0, internal: 0 };
    for (const r of all) {
      if (r.status === "Requested") counts.requested += 1;
      else if (r.status === "Authorized") counts.authorized += 1;
      else if (r.status === "Dispensed") counts.dispensed += 1;
      else if (r.status === "Declined") counts.declined += 1;
      if (r.source === "Walk-In Sale") counts.walkIn += 1;
      else counts.internal += 1;
    }
    res.json({
      requests: rows.map((r) => ({
        ...r,
        unit: lubricantUnit(r.fuelType),
        unitPrice: r.unitPrice || prices[r.fuelType] || 0,
        estimatedAmount: r.amount || Math.round((prices[r.fuelType] || 0) * r.quantity * 100) / 100
      })),
      counts,
      tanks: tanks.map((s) => ({ ...s, unit: lubricantUnit(s.fuelType), low: s.quantity < s.minLevel })),
      prices
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/fuel-requests/desk", authenticate, async (req, res) => {
  if (isFuelPartner(req) && !mayWorkFuelDesk(req)) {
    return res.status(403).json({ error: "The fuel desk is a yard screen." });
  }
  try {
    const [waiting, cleared, dispensed, prices, tanks] = await Promise.all([
      prisma.fuelRequest.findMany({ where: { status: "Requested" }, orderBy: { createdAt: "asc" } }),
      prisma.fuelRequest.findMany({ where: { status: "Authorized" }, orderBy: { createdAt: "asc" } }),
      prisma.fuelRequest.findMany({ where: { status: "Dispensed" }, orderBy: { dispensedAt: "desc" }, take: 50 }),
      lubricantPrices(),
      Promise.all(LUBRICANT_TYPES.map(ensureLubricantStock))
    ]);
    const startOfDay = /* @__PURE__ */ new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const today = dispensed.filter((r) => r.dispensedAt && new Date(r.dispensedAt) >= startOfDay);
    const decorate = (r) => ({
      ...r,
      unit: lubricantUnit(r.fuelType),
      unitPrice: r.unitPrice || prices[r.fuelType] || 0
    });
    res.json({
      desk: "Lubricant",
      waiting: waiting.map(decorate),
      cleared: cleared.map(decorate),
      today: today.map(decorate),
      recent: dispensed.map(decorate),
      counts: {
        waiting: waiting.length,
        cleared: cleared.length,
        dispensedToday: today.length,
        litresToday: today.reduce((s, r) => s + r.quantity, 0),
        salesToday: today.reduce((s, r) => s + r.amount, 0),
        unpaid: dispensed.filter((r) => r.paymentStatus === "Unpaid").length
      },
      tanks: tanks.map((s) => ({ ...s, unit: lubricantUnit(s.fuelType), low: s.quantity < s.minLevel })),
      prices,
      generatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.patch("/api/fuel-requests/:id", authenticate, async (req, res) => {
  if (!mayWorkFuelDesk(req)) {
    return res.status(403).json({ error: "Only the fuel desk, Fleet Operations or the Transport Manager decide on a tank draw." });
  }
  const hasStatus = req.body?.status !== void 0 && String(req.body?.status || "").trim() !== "";
  const wanted = String(req.body?.status || "").trim();
  if (hasStatus && !["Requested", "HOE Approved", "Authorized", "Declined"].includes(wanted)) {
    return res.status(400).json({ error: "status must be Requested, HOE Approved, Authorized or Declined" });
  }
  if (hasStatus && wanted === "Authorized") {
    const current = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (current && current.source === "Internal Use" && current.targetType && !["HOE Approved", "Authorized"].includes(current.status)) {
      return res.status(400).json({ error: "This engineering draw needs HOE review before the Transport Manager authorises it." });
    }
  }
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Fuel request not found" });
    const wantsFields = req.body?.quantity !== void 0 || req.body?.fuelType !== void 0 || req.body?.requestedFor !== void 0 || req.body?.purpose !== void 0 || req.body?.plateNumber !== void 0 || req.body?.note !== void 0;
    if (row.status === "Dispensed" && (hasStatus || wantsFields)) {
      return res.status(409).json({
        error: row.reference + " was already dispensed (" + row.quantity.toLocaleString() + " " + lubricantUnit(row.fuelType) + " by " + (row.dispensedBy || "the desk") + ") \u2014 one draw per request."
      });
    }
    const by = req.user?.name || req.user?.email || "Fuel desk";
    const reason = String(req.body?.reason || "").trim();
    const data = {};
    if (hasStatus) data.status = wanted;
    if (hasStatus && wanted === "Authorized") {
      data.authorizedBy = by;
      data.authorizedAt = /* @__PURE__ */ new Date();
      data.declinedBy = null;
      data.declinedAt = null;
      data.declineReason = null;
    } else if (hasStatus && wanted === "Declined") {
      data.declinedBy = by;
      data.declinedAt = /* @__PURE__ */ new Date();
      data.declineReason = reason || null;
    } else if (hasStatus) {
      data.authorizedBy = null;
      data.authorizedAt = null;
    }
    if (req.body?.quantity !== void 0) {
      const litres = Number(req.body.quantity);
      if (!Number.isFinite(litres) || litres <= 0) {
        return res.status(400).json({ error: "quantity must be a positive number of litres" });
      }
      data.quantity = litres;
    }
    if (req.body?.fuelType !== void 0) {
      const t = String(req.body.fuelType || "").trim();
      if (!["Diesel", "Gas"].includes(t)) return res.status(400).json({ error: "fuelType must be Diesel or Gas" });
      data.fuelType = t;
    }
    if (req.body?.requestedFor !== void 0) data.requestedFor = String(req.body.requestedFor || "").trim() || null;
    if (req.body?.purpose !== void 0) data.purpose = String(req.body.purpose || "").trim() || null;
    if (req.body?.plateNumber !== void 0) data.plateNumber = String(req.body.plateNumber || "").trim() || null;
    if (req.body?.note !== void 0) data.note = String(req.body.note || "").trim() || null;
    if (!hasStatus && !wantsFields && !req.body?.paymentStatus && req.body?.paymentRef === void 0) {
      return res.status(400).json({ error: "Nothing to update." });
    }
    const paymentStatus = String(req.body?.paymentStatus || "").trim();
    if (["Paid", "Unpaid", "Credit"].includes(paymentStatus)) data.paymentStatus = paymentStatus;
    if (req.body?.paymentRef !== void 0) data.paymentRef = String(req.body.paymentRef || "").trim() || null;
    const updated = await prisma.fuelRequest.update({ where: { id: row.id }, data });
    try {
      const unit = lubricantUnit(row.fuelType);
      const what = row.reference + " \u2022 " + row.quantity.toLocaleString() + " " + unit + " of " + row.fuelType;
      if ((data.quantity !== void 0 || data.fuelType !== void 0) && (!hasStatus || wanted === "Requested")) {
        const nowFuel = String(data.fuelType ?? row.fuelType);
        await notify(
          "Lubricant",
          "Tank draw corrected \u2014 " + row.reference,
          row.reference + " was corrected by " + by + ": now " + Number(data.quantity ?? row.quantity).toLocaleString() + " " + lubricantUnit(nowFuel) + " of " + nowFuel + " for " + ((data.requestedFor ?? row.requestedFor) || row.requestedBy) + ".",
          "info",
          "Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.request_corrected", refId: row.id, refLabel: row.reference }
        );
      } else if (hasStatus && wanted === "Authorized") {
        await notify(
          "Lubricant",
          "Diesel request cleared \u2014 dispense " + row.quantity.toLocaleString() + " " + unit,
          what + " for " + (row.requestedFor || row.requestedBy) + " was authorized by " + by + ". Take it to the pump.",
          "info",
          "Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.request_authorized", refId: row.id, refLabel: row.reference, actionRoles: ["Lubricant", "Lubricant Manager", "Fuel Manager"] }
        );
      } else if (wanted === "Declined") {
        await notify(
          "Lubricant",
          "Diesel request declined \u2014 " + row.reference,
          what + " was declined by " + by + (reason ? " \u2014 " + reason : "") + ".",
          "warning",
          "Lubricant,Lubricant Manager,Fuel Manager,Transport Manager,Fleet Operations",
          { module: "Fuel & Lubricant", eventKey: "fuel.request_declined", refId: row.id, refLabel: row.reference }
        );
      }
      if (paymentStatus === "Paid" && row.status === "Dispensed") {
        await notify(
          "Lubricant",
          "Payment recorded \u2014 " + row.reference,
          what + " marked paid" + (data.paymentRef ? " (" + data.paymentRef + ")" : "") + " by " + by + ".",
          "success",
          "Lubricant,Lubricant Manager,Fleet Operations,Accounts,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.request_paid", refId: row.id, refLabel: row.reference }
        );
      }
    } catch (_) {
    }
    res.json({ ...updated, unit: lubricantUnit(updated.fuelType) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/fuel-requests/:id/hoe-review", authenticate, authorize(...HOE_REVIEW_ROLES), async (req, res) => {
  const approve = req.body?.approve !== false;
  const reason = String(req.body?.reason || "").trim();
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Fuel request not found" });
    if (!isEngineeringReviewer(req.user)) return res.status(403).json({ error: "Only the Engineering Manager may review requests here." });
    if (row.status !== "Requested") return res.status(400).json({ error: "This request has already been reviewed." });
    if (!approve && !reason) return res.status(400).json({ error: "A reason is required to decline the request." });
    const by = actingUser(req);
    const updated = await prisma.fuelRequest.update({
      where: { id: row.id },
      data: approve ? { status: "HOE Approved", reviewedBy: by, reviewedAt: /* @__PURE__ */ new Date() } : { status: "Declined", declinedBy: by, declinedAt: /* @__PURE__ */ new Date(), declineReason: reason }
    });
    await notify("Lubricant", approve ? "Lubricant draw validated \u2014 TM authorisation needed" : "Lubricant draw declined by HOE", `${row.reference} \u2022 ${row.quantity.toLocaleString()} L of ${row.fuelType} for ${row.targetType || "engineering use"} \u2014 ${approve ? "validated by " + by + ", awaiting the Transfer Manager." : "declined: " + reason}`, approve ? "info" : "warning", "Transport Manager,Lubricant,Head of Engineering,Engineering Manager,Engineering,Platform Admin", { module: "Fuel & Lubricant", eventKey: approve ? "fuel.hoe_approved" : "fuel.hoe_declined", refId: row.id, refLabel: row.reference, actionRoles: approve ? ["Transport Manager"] : ["Engineering", "Head of Engineering", "Engineering Manager"] });
    res.json(updated);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/fuel-requests/:id/dispense", authenticate, async (req, res) => {
  if (!mayWorkFuelDesk(req)) {
    return res.status(403).json({ error: "Only the fuel desk, Fleet Operations or the Transport Manager dispense from the tank." });
  }
  try {
    const row = await prisma.fuelRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Fuel request not found" });
    if (row.status === "Declined") {
      return res.status(409).json({ error: row.reference + " was declined" + (row.declineReason ? " \u2014 " + row.declineReason : "") + ". Raise a new request instead." });
    }
    if (row.status === "Dispensed") {
      return res.status(409).json({
        error: row.reference + " was already dispensed: " + row.quantity.toLocaleString() + " " + lubricantUnit(row.fuelType) + " by " + (row.dispensedBy || "the desk") + "."
      });
    }
    const quantity = Number(req.body?.quantity ?? row.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity must be a positive number of litres" });
    }
    const stock = await ensureLubricantStock(row.fuelType);
    if (quantity > stock.quantity) {
      return res.status(409).json({
        error: "Only " + stock.quantity.toLocaleString() + " " + lubricantUnit(row.fuelType) + " of " + row.fuelType + " is in the tank \u2014 restock before dispensing " + quantity.toLocaleString() + "."
      });
    }
    const prices = await lubricantPrices();
    let unitPrice = prices[row.fuelType] || 0;
    const typedPrice = Number(req.body?.unitPrice);
    const ownsPricing = ["Transport Manager", "Platform Admin"].includes(String(req.user?.role || "")) || Array.isArray(req.user?.roles) && req.user.roles.some((r) => ["Transport Manager", "Platform Admin"].includes(r));
    if (Number.isFinite(typedPrice) && typedPrice > 0) {
      if (!ownsPricing) {
        return res.status(403).json({ error: "The price per litre is the Transport Manager's \u2014 the desk cannot type a cost." });
      }
      unitPrice = typedPrice;
    }
    if (unitPrice <= 0) {
      return res.status(409).json({ error: "The Transport Manager has not set the " + row.fuelType + " price per litre yet \u2014 the amount cannot be computed." });
    }
    const by = String(req.body?.dispensedBy || "").trim() || req.user?.name || req.user?.email || "Fuel desk";
    const paymentStatus = ["Paid", "Unpaid", "Credit"].includes(String(req.body?.paymentStatus || "").trim()) ? String(req.body.paymentStatus).trim() : row.paymentStatus || "Unpaid";
    const amount = Math.round(quantity * unitPrice * 100) / 100;
    const now = /* @__PURE__ */ new Date();
    const updated = await prisma.fuelRequest.update({
      where: { id: row.id },
      data: {
        quantity,
        unitPrice,
        amount,
        status: "Dispensed",
        dispensedBy: by,
        dispensedAt: now,
        paymentStatus,
        paymentRef: String(req.body?.paymentRef || "").trim() || row.paymentRef || null,
        // A desk that clears and draws in one motion still leaves the stamp.
        authorizedBy: row.authorizedBy || by + " (at the pump)",
        authorizedAt: row.authorizedAt || now,
        note: String(req.body?.note || "").trim() || row.note || null
      }
    });
    const after = await prisma.lubricantStock.update({
      where: { fuelType: row.fuelType },
      data: { quantity: { decrement: quantity } }
    });
    try {
      const unit = lubricantUnit(row.fuelType);
      await notify(
        "Lubricant",
        "Successful " + row.fuelType.toLowerCase() + " disbursal at the desk",
        quantity.toLocaleString() + " " + unit + " of " + row.fuelType + " \u2022 " + row.reference + " \u2022 \u20A6" + amount.toLocaleString() + " \u2022 dispensed by " + by + (paymentStatus === "Paid" ? " (paid)" : " (" + paymentStatus.toLowerCase() + ")") + ".",
        "success",
        "Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager,Accounts",
        { module: "Fuel & Lubricant", eventKey: "fuel.dispensed", refId: row.id, refLabel: row.reference }
      );
      if (after.quantity < after.minLevel) {
        await notify(
          "Lubricant",
          row.fuelType + " Inventory is running low",
          "Current Stock: " + after.quantity.toLocaleString() + " " + unit + " (minimum " + after.minLevel.toLocaleString() + ")",
          "warning",
          "Lubricant,Lubricant Manager,Fuel Manager,Fleet Operations,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.low_stock", refLabel: row.fuelType, actionRoles: ["Transport Manager"] }
        );
      }
      if (paymentStatus === "Unpaid") {
        await notify(
          "Lubricant",
          "Payment pending \u2014 " + row.reference,
          "\u20A6" + amount.toLocaleString() + " for " + quantity.toLocaleString() + " " + unit + " of " + row.fuelType + " (" + (row.requestedFor || row.requestedBy) + ") is still UNPAID. Collect it at the desk.",
          "warning",
          "Lubricant,Lubricant Manager,Fleet Operations,Accounts,Transport Manager",
          { module: "Fuel & Lubricant", eventKey: "fuel.payment_pending", refId: row.id, refLabel: row.reference, actionRoles: ["Lubricant", "Lubricant Manager"] }
        );
      }
    } catch (_) {
    }
    res.status(201).json({ ...updated, unit: lubricantUnit(row.fuelType), stock: after });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/worklist", authenticate, async (req, res) => {
  try {
    const me = String(req.user?.id || "");
    const myRoles = Array.from(new Set([
      String(req.user?.role || ""),
      ...Array.isArray(req.user?.roles) ? req.user.roles : []
    ].filter(Boolean)));
    const partner = isFuelPartner(req);
    const company = partner ? await partnerCompanyForUser(req.user.id, req.user.email, req.user.role) : null;
    const desk = mayWorkFuelDesk(req);
    const seesDispatch = !partner;
    const fuelWhere = partner ? { requestedFor: { equals: company || "\0", mode: "insensitive" }, status: { in: ["Requested", "Authorized", "Dispensed"] } } : { status: { in: desk ? ["Requested", "Authorized"] : ["Requested", "Authorized"] } };
    const [fuel, mine, trips, pending] = await Promise.all([
      prisma.fuelRequest.findMany({ where: fuelWhere, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.fuelRequest.findMany({ where: { requestedById: me }, orderBy: { createdAt: "desc" }, take: 25 }),
      seesDispatch ? prisma.trip.findMany({ where: { status: { in: ["Requested", "Awaiting Approval"] } }, orderBy: { createdAt: "desc" }, take: 100 }) : prisma.trip.findMany({ where: { customer: { equals: company || "\0", mode: "insensitive" } }, orderBy: { createdAt: "desc" }, take: 25 }),
      desk ? lubricantPending(50) : Promise.resolve([])
    ]);
    res.json({
      user: { id: me, name: req.user?.name || null, role: req.user?.role || null, roles: myRoles, partnerCompany: company || null },
      fuelRequests: fuel.map((r) => ({
        id: r.id,
        reference: r.reference,
        fuelType: r.fuelType,
        quantity: r.quantity,
        unit: lubricantUnit(r.fuelType),
        source: r.source,
        status: r.status,
        requestedBy: r.requestedBy,
        requestedFor: r.requestedFor,
        purpose: r.purpose,
        amount: r.amount,
        paymentStatus: r.paymentStatus,
        createdAt: r.createdAt,
        needs: r.status === "Requested" ? "Clear it at the desk" : "Dispense at the pump"
      })),
      dispatchRequests: trips.map((t) => ({
        id: t.id,
        reference: dispatchRef(t.id),
        status: t.status,
        customer: t.customer,
        requestedTruckType: t.requestedTruckType,
        pickup: t.pickup,
        dropoff: t.dropoff,
        cargo: t.cargo,
        customerConsignee: t.customerConsignee,
        createdAt: t.createdAt,
        raisedOnBehalf: t.directCosts?.raisedOnBehalf || null
      })),
      pumpQueue: pending.map(({ trip, request, gate }) => ({
        tripId: trip.id,
        reference: dispatchRef(trip.id),
        fuelType: request.fuelType,
        quantity: request.quantity,
        unit: lubricantUnit(request.fuelType),
        gate,
        truckReg: trip.truckReg,
        driverName: trip.driverName,
        dropoff: trip.dropoff
      })),
      mine: mine.map((r) => ({
        id: r.id,
        reference: r.reference,
        status: r.status,
        fuelType: r.fuelType,
        quantity: r.quantity,
        unit: lubricantUnit(r.fuelType),
        source: r.source,
        dispensedBy: r.dispensedBy,
        dispensedAt: r.dispensedAt,
        createdAt: r.createdAt
      })),
      counts: {
        fuelWaiting: fuel.filter((r) => r.status === "Requested").length,
        fuelCleared: fuel.filter((r) => r.status === "Authorized").length,
        dispatchWaiting: trips.filter((t) => ["Requested", "Awaiting Approval"].includes(String(t.status))).length,
        pumpQueue: pending.length
      },
      generatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
const PUSH_SEND_URL = "https://exp.host/--/api/v2/push/send";
const PUSH_PRICE_ROLES = ["Transport Manager", "Platform Admin", "Accounts", "Finance"];
const pushHttps = require("https");
app.post("/api/push-tokens", authenticate, async (req, res) => {
  const token = String(req.body?.token || "").trim();
  if (!/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) {
    return res.status(400).json({ error: "A valid Expo push token is required." });
  }
  const platform = String(req.body?.platform || "").slice(0, 16) || null;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "PushToken" ("token", "userId", "platform", "createdAt", "updatedAt") VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ON CONFLICT ("token") DO UPDATE SET "userId" = EXCLUDED."userId", "platform" = EXCLUDED."platform", "updatedAt" = (now() AT TIME ZONE 'UTC')`,
    token,
    String(req.user.id),
    platform
  );
  res.json({ ok: true });
});
app.delete("/api/push-tokens", async (req, res) => {
  const token = String(req.body?.token || "").trim();
  if (token) await prisma.$executeRawUnsafe('DELETE FROM "PushToken" WHERE "token" = $1', token);
  res.json({ ok: true });
});
function pushPost(payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const request = pushHttps.request(
      PUSH_SEND_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "Content-Length": Buffer.byteLength(body) }
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            resolve(null);
          }
        });
      }
    );
    request.on("error", () => resolve(null));
    request.setTimeout(15e3, () => {
      request.destroy();
      resolve(null);
    });
    request.write(body);
    request.end();
  });
}
function pushWithoutPrices(text) {
  return text.replace(/\s*[\u2022\u00B7]\s*\u20A6\s?[\d,.]+/g, "").replace(/\s*\u20A6\s?[\d,.]+/g, "").trim();
}
let pushBusy = false;
async function pushNewNotifications() {
  if (pushBusy) return;
  pushBusy = true;
  try {
    const rows = await prisma.$queryRawUnsafe(
      `UPDATE "Notification" SET "pushedAt" = (now() AT TIME ZONE 'UTC') WHERE "id" IN (SELECT "id" FROM "Notification" WHERE "pushedAt" IS NULL AND "createdAt" > (now() AT TIME ZONE 'UTC') - INTERVAL '30 minutes' ORDER BY "createdAt" ASC LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING "id", "title", "body", "module", "eventKey", "refId", "actionRoles"`
    );
    if (!rows.length) return;
    const holders = await prisma.$queryRawUnsafe('SELECT "token", "userId" FROM "PushToken"');
    if (!holders.length) return;
    const tokensOf = /* @__PURE__ */ new Map();
    for (const h of holders) {
      const key = String(h.userId);
      tokensOf.set(key, [...tokensOf.get(key) || [], String(h.token)]);
    }
    const people = (await prisma.user.findMany({ where: { status: "Active" } })).filter(
      (u) => tokensOf.has(String(u.id))
    );
    const ids = rows.map((r) => r.id);
    const messages = [];
    for (const u of people) {
      const roles = Array.from(
        /* @__PURE__ */ new Set([u.role, ...String(u.roles || "").split(",").map((r) => r.trim()).filter(Boolean)])
      );
      const asReader = { user: { id: u.id, email: u.email, name: u.name, role: u.role, roles }, query: {}, params: {}, headers: {} };
      let visible = [];
      try {
        visible = await prisma.notification.findMany({
          where: { AND: [{ id: { in: ids } }, await notificationScope(asReader), notDismissed(asReader)] },
          select: { id: true }
        });
      } catch (e) {
        console.error("[push] could not read the feed of", u.id, e);
        continue;
      }
      const seesPrices = roles.some((r) => PUSH_PRICE_ROLES.includes(r));
      for (const v of visible) {
        const row = rows.find((r) => String(r.id) === String(v.id));
        if (!row) continue;
        const mustAct = (row.actionRoles || []).some((r) => roles.includes(r));
        const text = String(row.body || "");
        for (const to of tokensOf.get(String(u.id)) || []) {
          messages.push({
            to,
            title: mustAct ? "Action needed: " + row.title : row.title,
            body: (seesPrices ? text : pushWithoutPrices(text)).slice(0, 300),
            sound: "default",
            priority: mustAct ? "high" : "default",
            channelId: mustAct ? "action" : "updates",
            data: {
              notificationId: String(row.id),
              userId: String(u.id),
              module: row.module || null,
              eventKey: row.eventKey || null,
              refId: row.refId || null,
              actionRequired: mustAct
            }
          });
        }
      }
    }
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const reply = await pushPost(chunk);
      const tickets = Array.isArray(reply?.data) ? reply.data : [];
      for (let k = 0; k < tickets.length; k += 1) {
        if (tickets[k]?.details?.error === "DeviceNotRegistered") {
          await prisma.$executeRawUnsafe('DELETE FROM "PushToken" WHERE "token" = $1', chunk[k].to).catch(() => {
          });
        }
      }
    }
    if (messages.length) console.log("[push] sent", messages.length, "for", rows.length, "notification(s)");
  } catch (e) {
    console.error("[push] run failed", e);
  } finally {
    pushBusy = false;
  }
}
if (!global.__fleetopsxPushTimer) {
  global.__fleetopsxPushTimer = setInterval(() => {
    void pushNewNotifications();
  }, 1e4);
}
app.get("/api/notifications", authenticate, async (req, res) => {
  const notifModule = String(req.query?.module || "").trim();
  const notifAction = String(req.query?.action || "") === "1";
  const notifUnread = String(req.query?.unread || "") === "1";
  const where = { AND: [await notificationScope(req), notDismissed(req)] };
  if (notifModule) where.AND.push({ module: notifModule });
  if (notifAction) {
    const askedRoles = [req.user?.role, ...Array.isArray(req.user?.roles) ? req.user.roles : []].filter(Boolean);
    where.AND.push({ actionRoles: { hasSome: askedRoles } });
  }
  if (notifUnread) where.AND.push(unreadForUser(req));
  const notifRows = await prisma.notification.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: req.query?.limit ? Math.min(Number(req.query.limit) || 50, 500) : void 0
  });
  const me = String(req.user?.id || "");
  const myRoles = [req.user?.role, ...Array.isArray(req.user?.roles) ? req.user.roles : []].filter(
    Boolean
  );
  const readIds = new Set(
    notifRows.filter((row) => row.read || (row.readBy || []).includes(me)).map((row) => row.id)
  );
  const mineToAct = (row) => (row.actionRoles || []).some((role) => myRoles.includes(role));
  res.json(
    notifRows.map((row) => ({
      ...row,
      read: readIds.has(row.id),
      actionRequired: mineToAct(row),
      actionRoles: row.actionRoles || [],
      readBy: void 0
    }))
  );
});
app.post("/api/notifications", authenticate, async (req, res) => {
  const filed = classifyNotification(req.body || {});
  res.json(
    await prisma.notification.create({
      data: {
        ...req.body,
        module: req.body?.module || filed.module,
        actionRequired: req.body?.actionRequired ?? filed.actionRequired,
        actionRoles: Array.isArray(req.body?.actionRoles) ? req.body.actionRoles : [],
        eventKey: req.body?.eventKey ?? null,
        refId: req.body?.refId ?? null,
        refLabel: req.body?.refLabel ?? null
      }
    })
  );
});
app.patch("/api/notifications/:id", authenticate, async (req, res) => {
  const wantsRead = req.body?.read !== false;
  const row = await prisma.notification.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ error: "Notification not found" });
  const me = String(req.user?.id || "");
  const readBy = Array.from(/* @__PURE__ */ new Set([...row.readBy || [], ...wantsRead ? [me] : []]));
  const next = wantsRead ? readBy : readBy.filter((id) => id !== me);
  res.json(await prisma.notification.update({ where: { id: row.id }, data: { readBy: next } }));
});
function notDismissed(req) {
  return { NOT: { dismissedBy: { has: String(req.user?.id || "") } } };
}
async function dismissForUser(req, where) {
  const rows = await prisma.notification.findMany({
    where: { AND: [where, await notificationScope(req), notDismissed(req)] },
    select: { id: true, dismissedBy: true }
  });
  const me = String(req.user?.id || "");
  for (const row of rows) {
    await prisma.notification.update({
      where: { id: row.id },
      data: { dismissedBy: [...row.dismissedBy || [], me] }
    });
  }
  return rows.length;
}
app.delete("/api/notifications/:id", authenticate, async (req, res) => {
  const removed = await dismissForUser(req, { id: req.params.id });
  if (removed === 0) return res.status(404).json({ error: "Notification not found" });
  res.json({ ok: true, removed });
});
app.post("/api/notifications/clear", authenticate, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : null;
  const where = ids ? { id: { in: ids } } : req.body?.read === true ? { read: true } : {};
  const removed = await dismissForUser(req, where);
  res.json({ ok: true, removed });
});
app.post("/api/notifications/mark-all-read", authenticate, async (req, res) => {
  const markModule = String(req.body?.module || "").trim();
  const where = { AND: [await notificationScope(req), notDismissed(req)] };
  if (markModule) where.AND.push({ module: markModule });
  const rows = await prisma.notification.findMany({ where, select: { id: true, readBy: true } });
  const me = String(req.user?.id || "");
  const pending = rows.filter((row) => !(row.readBy || []).includes(me));
  for (const row of pending) {
    await prisma.notification.update({
      where: { id: row.id },
      data: { readBy: [...row.readBy || [], me] }
    });
  }
  res.json({ ok: true, marked: pending.length });
});
const CHAT_THREAD_STATUSES = [
  "Scheduled",
  "Loaded",
  "En Route",
  "Offloading",
  "Returning",
  "Delayed",
  "Completed"
];
async function partnerCompanyOf(req) {
  try {
    const u = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { partnerCompanyName: true, email: true, role: true }
    });
    return (u?.partnerCompanyName?.trim() || partnerCompanyFromEmailFallback(u?.email || "", u?.role || "") || "").trim();
  } catch {
    return "";
  }
}
function isPartnerRequest(req) {
  return req.user?.role === "Customer Portals (External)";
}
const BANNED_LANGUAGE = /\b(fuck|fucking|motherfuck|shit|bitch|bastard|asshole|arsehole|dickhead|cunt|nigga|nigger|retard|go\s*to\s*hell|hell\s+bro|fuck\s+you)\b/i;
function messageRejectedByPolicy(body) {
  return BANNED_LANGUAGE.test(body) ? "Blocked by the language policy \u2014 this thread is on the record. Keep it professional." : null;
}
function firstName(name) {
  const n = String(name || "").trim();
  if (!n) return "A colleague";
  if (n.includes("@")) return n.split("@")[0] || "A colleague";
  return n.split(/\s+/)[0] || n;
}
function isEmptyThread(c) {
  const raw = Array.isArray(c?.messages) ? c.messages : [];
  return raw.length === 0;
}
async function ensureDispatchThreads() {
  const trips = await prisma.trip.findMany({
    where: { status: { in: CHAT_THREAD_STATUSES } },
    select: {
      id: true,
      customer: true,
      truckReg: true,
      driverName: true,
      dropoff: true
    }
  });
  if (!trips.length) return;
  const existing = await prisma.conversation.findMany({
    where: { tripId: { in: trips.map((t) => t.id) } },
    select: { tripId: true }
  });
  const have = new Set(existing.map((e) => e.tripId));
  for (const t of trips) {
    if (have.has(t.id)) continue;
    await prisma.conversation.create({
      data: {
        kind: "trip",
        name: (t.customer || "Petroline") + " \xB7 " + t.dropoff,
        subtitle: [t.truckReg, t.driverName].filter((v) => v && String(v).trim() && v !== "Unassigned").join(" \xB7 "),
        tripId: t.id,
        participants: ["Transport Manager", "Fleet Operations", "Tracking", "Security", "Partner"],
        memberIds: [],
        messages: [],
        unread: 0,
        lastAt: ""
      }
    });
  }
}
async function readMapFor(userId, conversationIds) {
  const map = /* @__PURE__ */ new Map();
  if (!conversationIds.length) return map;
  const rows = await prisma.conversationRead.findMany({
    where: { userId, conversationId: { in: conversationIds } }
  });
  for (const r of rows) map.set(r.conversationId, new Date(r.lastReadAt).getTime());
  return map;
}
function messageTime(m) {
  const raw = m?.at || m?.time;
  const t = raw ? new Date(raw).getTime() : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
}
async function canAccessConversation(req, convo) {
  if (!isPartnerRequest(req)) {
    return true;
  }
  if (!convo?.tripId) return false;
  const trip = await prisma.trip.findUnique({
    where: { id: convo.tripId },
    select: { customer: true }
  });
  if (!trip) return false;
  return samePartnerCompany(trip.customer, await partnerCompanyOf(req));
}
async function chatDirectory() {
  const rows = await prisma.user.findMany({
    where: { status: "Active", role: { not: "Customer Portals (External)" } },
    select: { id: true, name: true, email: true, role: true, roles: true, phone: true },
    orderBy: { name: "asc" }
  });
  return rows.map((u) => {
    const extra = String(u.roles || "").split(",").map((r) => r.trim()).filter(Boolean);
    const roles = Array.from(/* @__PURE__ */ new Set([u.role, ...extra])).filter(Boolean);
    const initials = String(u.name || "?").split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase();
    return { id: u.id, name: u.name, email: u.email, role: u.role, roles, phone: u.phone || "", initials };
  });
}
async function chatMemberIds(memberIds) {
  const wanted = (Array.isArray(memberIds) ? memberIds : []).map((v) => String(v)).filter(Boolean);
  if (!wanted.length) return [];
  const rows = await prisma.user.findMany({
    where: { id: { in: wanted }, role: { not: "Customer Portals (External)" } },
    select: { id: true }
  });
  return rows.map((r) => r.id);
}
function serializeConversation(c, viewerId, readAt) {
  const raw = Array.isArray(c.messages) ? c.messages : [];
  let unread = 0;
  const messages = raw.map((m) => {
    const at = m.at || m.time || "";
    const mine = Boolean(m.authorId) && m.authorId === viewerId;
    if (!mine && messageTime(m) > readAt) unread += 1;
    return {
      id: m.id,
      author: m.author || "Unknown",
      authorId: m.authorId || null,
      role: m.role || "Ops",
      // Live policy sweep: anything abusive that predates the filter is
      // silenced here too — the record keeps its shape, the words are gone.
      body: m.recalled ? "" : messageRejectedByPolicy(String(m.body || "")) ? "" : String(m.body || ""),
      at,
      time: at,
      self: mine,
      reactions: Array.isArray(m.reactions) ? m.reactions : [],
      editedAt: m.editedAt || null,
      recalled: Boolean(m.recalled)
    };
  });
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    subtitle: c.subtitle,
    tripId: c.tripId || null,
    participants: Array.isArray(c.participants) ? c.participants : [],
    memberIds: Array.isArray(c.memberIds) ? c.memberIds : [],
    lastAt: c.lastAt || (messages.length ? messages[messages.length - 1].at : ""),
    unread,
    messages
  };
}
async function markSelfRead(userId, conversationId, at) {
  await prisma.conversationRead.upsert({
    where: { userId_conversationId: { userId, conversationId } },
    update: { lastReadAt: at },
    create: { userId, conversationId, lastReadAt: at }
  });
}
app.get("/api/conversations", authenticate, async (req, res) => {
  try {
    await ensureDispatchThreads();
    const all = await prisma.conversation.findMany({ orderBy: { updatedAt: "desc" } });
    const audible = all.filter((c) => !isEmptyThread(c));
    let visible = audible;
    if (isPartnerRequest(req)) {
      const company = await partnerCompanyOf(req);
      const companyKey = company.toLowerCase();
      const uid = String(req.user.id);
      const tripIds = audible.filter((c) => c.tripId).map((c) => c.tripId);
      const trips = tripIds.length ? await prisma.trip.findMany({
        where: { id: { in: tripIds } },
        select: { id: true, customer: true }
      }) : [];
      const mine = new Set(
        trips.filter((t) => samePartnerCompany(t.customer, company)).map((t) => t.id)
      );
      visible = audible.filter(
        (c) => c.tripId && mine.has(c.tripId) || c.kind === "partner" && Array.isArray(c.memberIds) && c.memberIds.map(String).includes(uid)
      );
      void companyKey;
    } else {
      const uid = String(req.user.id);
      visible = audible.filter(
        (c) => c.tripId || Array.isArray(c.memberIds) && c.memberIds.map(String).includes(uid)
      );
    }
    const read = await readMapFor(req.user.id, visible.map((c) => c.id));
    res.json(visible.map((c) => serializeConversation(c, req.user.id, read.get(c.id) || 0)));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/conversations/unread", authenticate, async (req, res) => {
  try {
    await ensureDispatchThreads();
    const all = await prisma.conversation.findMany();
    const audible = all.filter((c) => !isEmptyThread(c));
    let visible = audible;
    if (isPartnerRequest(req)) {
      const company = await partnerCompanyOf(req);
      const uid = String(req.user.id);
      const tripIds = audible.filter((c) => c.tripId).map((c) => c.tripId);
      const trips = tripIds.length ? await prisma.trip.findMany({
        where: { id: { in: tripIds } },
        select: { id: true, customer: true }
      }) : [];
      const mine = new Set(
        trips.filter((t) => samePartnerCompany(t.customer, company)).map((t) => t.id)
      );
      visible = audible.filter(
        (c) => c.tripId && mine.has(c.tripId) || c.kind === "partner" && Array.isArray(c.memberIds) && c.memberIds.map(String).includes(uid)
      );
    } else {
      const uid = String(req.user.id);
      visible = audible.filter(
        (c) => c.tripId || Array.isArray(c.memberIds) && c.memberIds.map(String).includes(uid)
      );
    }
    const read = await readMapFor(req.user.id, visible.map((c) => c.id));
    let count = 0;
    for (const c of visible) {
      const raw = Array.isArray(c.messages) ? c.messages : [];
      const readAt = read.get(c.id) || 0;
      for (const m of raw) {
        if (m.authorId === req.user.id) continue;
        if (m.recalled) continue;
        if (messageTime(m) > readAt) count += 1;
      }
    }
    res.json({ count });
  } catch {
    res.json({ count: 0 });
  }
});
app.post("/api/conversations", authenticate, async (req, res) => {
  try {
    if (isPartnerRequest(req)) {
      return res.status(403).json({ error: "Partners chat on their dispatch threads only" });
    }
    const kind = ["direct", "group", "partner"].includes(String(req.body?.kind)) ? String(req.body.kind) : "direct";
    if (kind === "partner") {
      const companyKey = String(req.body?.partnerName || req.body?.partnerId || "").trim().toLowerCase();
      if (!companyKey) return res.status(400).json({ error: "Name the partner company" });
      const partnerUsers = await prisma.user.findMany({
        where: { status: "Active", role: "Customer Portals (External)" },
        select: { id: true, partnerCompanyName: true, email: true, role: true }
      });
      const memberIds = partnerUsers.filter((u) => {
        const company = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, u.role) || "").trim().toLowerCase();
        return company === companyKey;
      }).map((u) => u.id);
      if (!memberIds.length) {
        return res.status(400).json({ error: "That partner has no active portal account to chat with yet" });
      }
      const allPartnerThreads = await prisma.conversation.findMany({ where: { kind: "partner", tripId: null } });
      for (const c of allPartnerThreads) {
        const ids = Array.isArray(c.memberIds) ? c.memberIds.map(String) : [];
        if (memberIds.every((m) => ids.includes(m))) {
          const read = await readMapFor(req.user.id, [c.id]);
          return res.json(serializeConversation(c, req.user.id, read.get(c.id) || 0));
        }
      }
      const companyDisplay = String(req.body?.partnerName || req.body?.partnerId || "").trim();
      const created = await prisma.conversation.create({
        data: {
          kind: "partner",
          name: companyDisplay,
          subtitle: "Partner chat",
          tripId: null,
          participants: ["Partner", req.user?.role || "Ops"],
          memberIds: Array.from(/* @__PURE__ */ new Set([String(req.user.id), ...memberIds])),
          messages: [],
          unread: 0,
          lastAt: ""
        }
      });
      return res.json(serializeConversation(created, req.user.id, 0));
    }
    if (String(req.body?.tripId || "").trim()) {
      const tripId = String(req.body.tripId).trim();
      const existingConvo = await prisma.conversation.findFirst({ where: { tripId } });
      if (existingConvo) {
        const read = await readMapFor(req.user.id, [existingConvo.id]);
        return res.json(serializeConversation(existingConvo, req.user.id, read.get(existingConvo.id) || 0));
      }
      return res.status(404).json({ error: "That dispatch has no chat thread yet" });
    }
    const members = await chatMemberIds(req.body?.memberIds);
    const me = String(req.user.id);
    const allMembers = Array.from(/* @__PURE__ */ new Set([me, ...members]));
    if (kind === "direct") {
      const other = allMembers.filter((id) => id !== me);
      if (other.length !== 1) {
        return res.status(400).json({ error: "A direct message needs exactly one colleague" });
      }
      const existing = await prisma.conversation.findFirst({
        where: { kind: "direct", tripId: null }
      });
      for (const c of await prisma.conversation.findMany({ where: { kind: "direct", tripId: null } })) {
        const ids = Array.isArray(c.memberIds) ? c.memberIds.map(String) : [];
        if (ids.length === 2 && ids.includes(me) && ids.includes(other[0])) {
          const read = await readMapFor(me, [c.id]);
          return res.json(serializeConversation(c, me, read.get(c.id) || 0));
        }
      }
    }
    const name = String(req.body?.name || "").trim();
    if (kind === "group" && !name) {
      return res.status(400).json({ error: "A group needs a name" });
    }
    const convo = await prisma.conversation.create({
      data: {
        kind,
        name: name || "Direct message",
        subtitle: kind === "group" ? `${allMembers.length} members` : "",
        tripId: null,
        participants: [req.user?.role || "Ops"],
        memberIds: allMembers,
        messages: [],
        unread: 0,
        lastAt: ""
      }
    });
    res.json(serializeConversation(convo, me, 0));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/conversations/:id/messages", authenticate, async (req, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (!await canAccessConversation(req, convo)) {
      return res.status(403).json({ error: "This conversation belongs to another company" });
    }
    const isStaff = !isPartnerRequest(req);
    if (isStaff && !convo.tripId) {
      const uid = String(req.user.id);
      const memberIds = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
      if (!memberIds.includes(uid)) {
        return res.status(403).json({ error: "You are not part of this conversation" });
      }
    }
    const body = String(req.body?.body || "").trim();
    if (!body) return res.status(400).json({ error: "Message body is required" });
    const rejected = messageRejectedByPolicy(body);
    if (rejected) return res.status(400).json({ error: rejected });
    const messages = Array.isArray(convo.messages) ? [...convo.messages] : [];
    const at = (/* @__PURE__ */ new Date()).toISOString();
    messages.push({
      id: "m" + (messages.length + 1) + "-" + Date.now().toString(36),
      author: req.user?.name || req.user?.email || "Unknown",
      authorId: req.user?.id || null,
      role: isPartnerRequest(req) ? "Partner" : req.user?.role || "Ops",
      body,
      at,
      reactions: []
    });
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { messages, lastAt: at }
    });
    await markSelfRead(req.user.id, convo.id, new Date(at));
    void (async () => {
      try {
        if (convo.tripId) {
          await notify(
            "Messages",
            "New Message in Dispatch Thread",
            `${req.user?.name || "A colleague"} wrote in ${convo.name || "the dispatch thread"}: "${body.slice(0, 90)}"`,
            "info",
            "Transport Manager,Fleet Operations,Tracking,Security,Lubricant,Engineering,Parts & Store,Accounts,HR,Driver,Fleet Field Ops,Head of Engineering",
            { module: "Fleet Operations", eventKey: `chat.msg.${convo.id}`, refId: convo.tripId, refLabel: convo.name }
          );
        } else {
          const memberIds = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
          const others = memberIds.filter((id) => id !== String(req.user.id));
          if (!others.length) return;
          const sender = firstName(String(req.user?.name || req.user?.email || "A colleague"));
          await notify(
            "Messages",
            convo.kind === "group" ? `${sender} in ${convo.name}` : `New message from ${sender}`,
            body.slice(0, 90),
            "info",
            others.join(","),
            { module: "Fleet Operations", eventKey: `chat.msg.${convo.id}`, refId: convo.id, refLabel: convo.name }
          );
        }
      } catch {
      }
    })();
    res.json(serializeConversation(updated, req.user.id, new Date(at).getTime()));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.patch("/api/conversations/:id/messages/:messageId", authenticate, async (req, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (!await canAccessConversation(req, convo)) {
      return res.status(403).json({ error: "This conversation belongs to another company" });
    }
    const messages = Array.isArray(convo.messages) ? [...convo.messages] : [];
    const idx = messages.findIndex((m2) => m2.id === req.params.messageId);
    if (idx === -1) return res.status(404).json({ error: "Message not found" });
    const m = messages[idx];
    if (String(m.authorId || "") !== String(req.user.id)) {
      return res.status(403).json({ error: "You can only change your own messages" });
    }
    if (req.body?.recall) {
      m.recalled = true;
      m.body = "";
      delete m.editedAt;
    } else {
      const next = String(req.body?.body || "").trim();
      if (!next) return res.status(400).json({ error: "Message body is required" });
      m.body = next;
      m.editedAt = (/* @__PURE__ */ new Date()).toISOString();
    }
    messages[idx] = m;
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { messages }
    });
    res.json(serializeConversation(updated, req.user.id, Date.now()));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/conversations/:id/messages/:messageId/reactions", authenticate, async (req, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (!await canAccessConversation(req, convo)) {
      return res.status(403).json({ error: "This conversation belongs to another company" });
    }
    const emoji = String(req.body?.emoji || "").trim();
    if (!emoji) return res.status(400).json({ error: "Emoji is required" });
    const messages = Array.isArray(convo.messages) ? [...convo.messages] : [];
    const idx = messages.findIndex((m2) => m2.id === req.params.messageId);
    if (idx === -1) return res.status(404).json({ error: "Message not found" });
    if (messages[idx].recalled) return res.status(400).json({ error: "Message was recalled" });
    const m = messages[idx];
    const reactions = Array.isArray(m.reactions) ? [...m.reactions] : [];
    const me = String(req.user.id);
    const existingIdx = reactions.findIndex(
      (r) => String(r.userId) === me && r.emoji === emoji
    );
    if (existingIdx !== -1) {
      reactions.splice(existingIdx, 1);
    } else {
      const mineIdx = reactions.findIndex((r) => String(r.userId) === me);
      if (mineIdx !== -1) reactions.splice(mineIdx, 1);
      reactions.push({ emoji, userId: me, name: req.user?.name || "Unknown" });
    }
    m.reactions = reactions;
    messages[idx] = m;
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { messages }
    });
    res.json(serializeConversation(updated, req.user.id, Date.now()));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.patch("/api/conversations/:id", authenticate, async (req, res) => {
  const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
  if (!convo) return res.status(404).json({ error: "Not found" });
  if (!await canAccessConversation(req, convo)) {
    return res.status(403).json({ error: "This conversation belongs to another company" });
  }
  const raw = Array.isArray(convo.messages) ? convo.messages : [];
  const latest = raw.reduce((max, m) => Math.max(max, messageTime(m)), 0);
  const readAt = latest ? new Date(latest) : /* @__PURE__ */ new Date();
  await prisma.conversationRead.upsert({
    where: { userId_conversationId: { userId: req.user.id, conversationId: convo.id } },
    update: { lastReadAt: readAt },
    create: { userId: req.user.id, conversationId: convo.id, lastReadAt: readAt }
  });
  res.json({ ok: true });
});
app.get("/api/conversations/:id/members", authenticate, async (req, res) => {
  const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
  if (!convo) return res.status(404).json({ error: "Not found" });
  if (!await canAccessConversation(req, convo)) {
    return res.status(403).json({ error: "This conversation belongs to another company" });
  }
  const ids = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
  const rows = ids.length ? await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, email: true, role: true, roles: true, lastSeen: true }
  }) : [];
  res.json(rows.map((u) => {
    const extra = String(u.roles || "").split(",").map((r) => r.trim()).filter(Boolean);
    return {
      id: u.id,
      name: u.name,
      role: u.role,
      initials: String(u.name || "?").split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase(),
      online: u.lastSeen ? Date.now() - new Date(u.lastSeen).getTime() < 9e4 : false
    };
  }));
});
app.post("/api/conversations/:id/members", authenticate, async (req, res) => {
  try {
    if (isPartnerRequest(req)) return res.status(403).json({ error: "Partners do not manage group rosters" });
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (convo.tripId) return res.status(400).json({ error: "A dispatch thread carries its own participants" });
    const ids = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    if (!ids.includes(String(req.user.id))) {
      return res.status(403).json({ error: "Only members of this conversation can add people" });
    }
    const additions = await chatMemberIds(Array.isArray(req.body?.memberIds) ? req.body.memberIds : [req.body?.memberId].filter(Boolean));
    if (!additions.length) return res.status(400).json({ error: "Name the colleagues to add" });
    const next = Array.from(/* @__PURE__ */ new Set([...ids, ...additions]));
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { memberIds: next, subtitle: `${next.length} members` }
    });
    const read = await readMapFor(req.user.id, [convo.id]);
    res.json(serializeConversation(updated, req.user.id, read.get(convo.id) || 0));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.delete("/api/conversations/:id/members/:memberId", authenticate, async (req, res) => {
  try {
    if (isPartnerRequest(req)) return res.status(403).json({ error: "Partners do not manage group rosters" });
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (convo.tripId) return res.status(400).json({ error: "A dispatch thread carries its own participants" });
    const ids = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    if (!ids.includes(String(req.user.id))) {
      return res.status(403).json({ error: "Only members of this conversation can remove people" });
    }
    if (req.params.memberId === String(req.user.id)) {
      return res.status(400).json({ error: "Leaving a group is not available yet \u2014 ask another member to remove you" });
    }
    const next = ids.filter((id) => id !== req.params.memberId);
    if (next.length === ids.length) return res.status(404).json({ error: "That person is not in this group" });
    if (convo.kind === "direct" && next.length < 2) {
      return res.status(400).json({ error: "A direct message keeps its two people" });
    }
    const updated = await prisma.conversation.update({
      where: { id: convo.id },
      data: { memberIds: next, subtitle: convo.kind === "group" ? `${next.length} members` : convo.subtitle }
    });
    const read = await readMapFor(req.user.id, [convo.id]);
    res.json(serializeConversation(updated, req.user.id, read.get(convo.id) || 0));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/conversations/:id/receipts", authenticate, async (req, res) => {
  try {
    const convo = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!convo) return res.status(404).json({ error: "Not found" });
    if (!await canAccessConversation(req, convo)) {
      return res.status(403).json({ error: "This conversation belongs to another company" });
    }
    const ids = Array.isArray(convo.memberIds) ? convo.memberIds.map(String) : [];
    const participants = convo.tripId || !ids.length ? [] : ids;
    if (!participants.length) return res.json([]);
    const rows = await prisma.conversationRead.findMany({
      where: { conversationId: convo.id, userId: { in: participants } }
    });
    const users = await prisma.user.findMany({
      where: { id: { in: participants } },
      select: { id: true, name: true }
    });
    const names = new Map(users.map((u) => [u.id, u.name]));
    const seen = new Map(rows.map((r) => [r.userId, new Date(r.lastReadAt).toISOString()]));
    res.json(participants.filter((id) => id !== String(req.user.id)).map((id) => ({
      userId: id,
      name: names.get(id) || "Member",
      lastReadAt: seen.get(id) || null
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/chat/presence", authenticate, async (req, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastSeen: /* @__PURE__ */ new Date() }
    });
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});
app.get("/api/chat/targets", authenticate, async (req, res) => {
  try {
    const [everyone, companies, trips] = await Promise.all([
      chatDirectory(),
      partnerCompanies(),
      prisma.trip.findMany({
        where: { status: { notIn: ["Completed", "Stopped", "Requested", "Draft", "Approved", "Awaiting Approval"] } },
        select: { id: true, customer: true, dropoff: true, truckReg: true, driverName: true },
        orderBy: { updatedAt: "desc" },
        take: 40
      })
    ]);
    const now = Date.now();
    const seen = await prisma.user.findMany({
      where: { id: { in: everyone.map((u) => u.id) } },
      select: { id: true, lastSeen: true, typingIn: true, typingAt: true, partnerCompanyName: true }
    });
    const meta = new Map(seen.map((s) => [s.id, s]));
    const ONLINE_MS = 9e4;
    const live = everyone.map((u) => {
      const m = meta.get(u.id);
      const last = m?.lastSeen ? new Date(m.lastSeen).getTime() : 0;
      const typingAt = m?.typingAt ? new Date(m.typingAt).getTime() : 0;
      return {
        ...u,
        online: now - last < ONLINE_MS,
        lastSeenAt: m?.lastSeen ? new Date(m.lastSeen).toISOString() : null,
        typingIn: now - typingAt < 8e3 ? String(m?.typingIn || "") : "",
        partnerCompanyName: m?.partnerCompanyName || null
      };
    });
    const partnerUsers = live.filter((u) => u.roles.includes("Customer Portals (External)"));
    void partnerUsers;
    const byCompany = /* @__PURE__ */ new Map();
    const partnerUserRows = await prisma.user.findMany({
      where: { status: "Active", role: "Customer Portals (External)" },
      select: { id: true, name: true, partnerCompanyName: true, email: true, role: true }
    });
    for (const u of partnerUserRows) {
      const company = String(u.partnerCompanyName || partnerCompanyFromEmailFallback(u.email, u.role) || "").trim();
      if (!company) continue;
      const key = company.toLowerCase();
      const row = byCompany.get(key) || { id: key, name: company, memberIds: [] };
      row.memberIds.push(u.id);
      byCompany.set(key, row);
    }
    for (const c of companies) {
      const key = c.company.toLowerCase();
      if (!byCompany.has(key)) byCompany.set(key, { id: key, name: c.company, memberIds: [] });
    }
    res.json({
      colleagues: live.filter((u) => !u.roles.includes("Customer Portals (External)")),
      partners: Array.from(byCompany.values()).sort((a, b) => a.name.localeCompare(b.name)),
      dispatches: trips.map((t) => ({
        id: t.id,
        tripId: t.id,
        label: `${t.customer || "Petroline"} \xB7 ${t.dropoff || ""}`.trim(),
        truck: t.truckReg || "",
        driver: t.driverName || ""
      }))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/chat/typing", authenticate, async (req, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: {
        lastSeen: /* @__PURE__ */ new Date(),
        typingIn: String(req.body?.conversationId || ""),
        typingAt: /* @__PURE__ */ new Date()
      }
    });
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});
app.get("/api/chat/directory", authenticate, async (req, res) => {
  try {
    const everyone = await chatDirectory();
    const now = Date.now();
    const seen = await prisma.user.findMany({
      where: { id: { in: everyone.map((u) => u.id) } },
      select: { id: true, lastSeen: true, typingIn: true, typingAt: true }
    });
    const meta = new Map(seen.map((s) => [s.id, s]));
    res.json(
      everyone.map((u) => {
        const m = meta.get(u.id);
        const last = m?.lastSeen ? new Date(m.lastSeen).getTime() : 0;
        const typingAt = m?.typingAt ? new Date(m.typingAt).getTime() : 0;
        const ONLINE_MS = 9e4;
        return {
          ...u,
          online: now - last < ONLINE_MS,
          lastSeenAt: m?.lastSeen ? new Date(m.lastSeen).toISOString() : null,
          typingIn: now - typingAt < 8e3 ? String(m?.typingIn || "") : ""
        };
      })
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/audit", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (req, res) => {
  try {
    const q = String(req.query?.q || "").trim();
    const module = String(req.query?.module || "").trim();
    const user = String(req.query?.user || "").trim();
    const kind = String(req.query?.kind || "").trim();
    const from = String(req.query?.from || "").trim();
    const to = String(req.query?.to || "").trim();
    const limit = Math.min(Math.max(parseInt(String(req.query?.limit || "300"), 10) || 300, 1), 1e3);
    const offset = Math.max(parseInt(String(req.query?.offset || "0"), 10) || 0, 0);
    const PLUMBING_MODULES = ["push-tokens", "api", "health"];
    const where = {};
    if (module) where.module = module;
    else where.module = { notIn: PLUMBING_MODULES };
    if (user) where.user = user;
    if (kind === "System") where.user = "System";
    else if (kind) where.action = { startsWith: kind, mode: "insensitive" };
    if (q) {
      where.OR = [
        { action: { contains: q, mode: "insensitive" } },
        { record: { contains: q, mode: "insensitive" } },
        { module: { contains: q, mode: "insensitive" } },
        { user: { contains: q, mode: "insensitive" } }
      ];
    }
    const range = {};
    if (from) {
      const d = /* @__PURE__ */ new Date(from + "T00:00:00.000Z");
      if (!isNaN(d.getTime())) range.gte = d;
    }
    if (to) {
      const d = /* @__PURE__ */ new Date(to + "T23:59:59.999Z");
      if (!isNaN(d.getTime())) range.lte = d;
    }
    if (range.gte || range.lte) where.timestamp = range;
    const [rows, total, byModule, byUser] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { timestamp: "desc" }, take: limit, skip: offset }),
      prisma.auditLog.count({ where }),
      // Facets read the WHOLE trail (not the current filter) — the chips must
      // keep their counts even while one module is selected. The plumbing
      // modules stay off the chip rail for the same reason they stay off the
      // board: they are the machine's work, not the business's.
      prisma.auditLog.groupBy({ by: ["module"], _count: { _all: true }, where: { module: { notIn: PLUMBING_MODULES } } }),
      prisma.auditLog.groupBy({ by: ["user"], _count: { _all: true } })
    ]);
    const modules = byModule.map((m) => ({ name: m.module, count: m._count._all })).sort((a, b) => b.count - a.count);
    const users = byUser.map((u) => ({ name: u.user, count: u._count._all })).sort((a, b) => b.count - a.count);
    res.json({ rows, total, modules, users, limit, offset });
  } catch (e) {
    res.status(500).json({ error: e?.message || "Server error" });
  }
});
app.get("/api/login-reports", authenticate, authorize("Transport Manager", "Platform Admin", "HR"), async (req, res) => {
  try {
    const where = {};
    const status = String(req.query?.status || "").trim();
    if (status) where.status = status;
    res.json(await prisma.loginReport.findMany({ where, orderBy: { timestamp: "desc" }, take: 5e3 }));
  } catch (e) {
    res.status(500).json({ error: e?.message || "Server error" });
  }
});
app.get("/api/dashboard/overview", authenticate, async (_req, res) => {
  const [trips, trucks, drivers, expensesAgg, gateEntries, workOrders, inventory, procurement, alerts] = await Promise.all([
    prisma.trip.findMany(),
    prisma.truck.findMany(),
    prisma.driver.findMany(),
    prisma.expense.findMany(),
    prisma.gateEntry.findMany(),
    prisma.workOrder.findMany(),
    prisma.inventoryItem.findMany(),
    prisma.procurementRequest.findMany(),
    prisma.notification.findMany({ where: { read: false }, orderBy: { createdAt: "desc" }, take: 5 })
  ]);
  res.json({
    trips,
    trucks,
    drivers,
    expenses: expensesAgg,
    gateEntries,
    workOrders,
    inventory,
    procurement,
    alerts
  });
});
app.get("/health", (_req, res) => res.json({ status: "ok", time: /* @__PURE__ */ new Date() }));
app.get("/api/health", (_req, res) => res.json({ status: "ok", time: /* @__PURE__ */ new Date() }));
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
