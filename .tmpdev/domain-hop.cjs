/** Domain hop: move fleetopsx.com + subdomains from the old (blocked) account to the new one. */
const fs = require("fs");
const { old: OLD, new: NEW } = require("./vt.json");
const OLD_TEAM = "team_kHr4DnYsJjIbadfNqkgvlULU";
const NEW_TEAM = "team_ZqZQAQQkBbRiELxelUznCo6Y";
const OLD_PROJECT = "karigo-command-center";
const NEW_PROJECT = "karigo-command-center";
const API = "https://api.vercel.com";

const call = async (method, path, body, token, teamId) => {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${API}${path}${teamId ? `${sep}teamId=${teamId}` : ""}`;
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text: j ? "" : text.slice(0, 160) };
};

(async () => {
  const domains = ["petrolline.fleetopsx.com", "*.fleetopsx.com", "www.fleetopsx.com", "fleetopsx.com"];

  console.log("== 1. detach from OLD project + account ==");
  for (const d of domains) {
    let r = await call("DELETE", `/v9/projects/${OLD_PROJECT}/domains/${encodeURIComponent(d)}`, null, OLD, OLD_TEAM);
    console.log("  project rm", d, "->", r.status, (r.j && (r.j.error || {}).message) || "");
  }
  for (const d of domains) {
    const r = await call("DELETE", `/v9/domains/${encodeURIComponent(d)}`, null, OLD, OLD_TEAM);
    console.log("  account rm", d, "->", r.status, (r.j && (r.j.error || {}).message) || "");
  }

  console.log("== 2. attach to NEW project ==");
  const adds = [
    { name: "www.fleetopsx.com" },
    { name: "petrolline.fleetopsx.com" },
    { name: "*.fleetopsx.com" },
    { name: "fleetopsx.com", redirect: { statusCode: 308, target: "www.fleetopsx.com" } },
  ];
  for (const body of adds) {
    const r = await call("POST", `/v9/projects/${NEW_PROJECT}/domains`, body, NEW, NEW_TEAM);
    console.log("  add", body.name, "->", r.status, (r.j && (r.j.error || {}).message) || (r.j && r.j.verified !== undefined ? "verified:" + r.j.verified : ""));
  }
})().catch((e) => { console.error("FATAL", e.message); process.exit(1); });
