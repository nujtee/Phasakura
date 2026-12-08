import { stepAt, totpCode } from "../../src/center/totp.ts";
import { IP_MAX_FAILURES, IP_WINDOW_MS } from "../../src/center/app.ts";
import { backupState } from "../../src/center/monitor.ts";
import { retryCredit } from "../../src/center/credits.ts";
import { announceTopups } from "../../src/center/topups.ts";
import { daysLeft, domainReminders, parseBootstrap, parseRdap, refreshDomains, stageOf } from "../../src/center/domains.ts";
import { pngBytes } from "../helpers/images.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createCenterApp, LOCK_MS, MAX_FAILED_LOGINS } from "../../src/center/app.ts";
import { runChecks, alertText } from "../../src/center/monitor.ts";
import { signLineBody } from "../../src/worker/line/line-api.ts";
import type { CenterEnv } from "../../src/center/env.ts";
import { generateKeys, firstOwnerSql } from "../../scripts/center-setup.ts";
import { Harness, ORIGIN } from "../helpers/harness.ts";
import { SqliteD1 } from "../helpers/sqlite-d1.ts";

/** Center Management phase C4: the Center console, end to end against a real site app (service binding). */

const CENTER = "https://center.test";
const PASSWORD = "a long and unusual passphrase 42";
const CENTER_MIGRATIONS = join(import.meta.dirname, "..", "..", "center", "migrations");

function centerDb(): SqliteD1 {
  const db = new SqliteD1();
  for (const f of readdirSync(CENTER_MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(CENTER_MIGRATIONS, f), "utf8"));
  return db;
}

async function sha256(text: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function setup(options: { siteKeys?: boolean; signingKey?: boolean; siteOwner?: boolean } = {}) {
  const site = new Harness();
  if (options.siteOwner !== false) await site.user({ id: "site-owner", email: "owner@site.test", roles: ["SUPER_ADMIN"] });
  const keys = await generateKeys(new Date("2026-10-17T00:00:00Z"));
  if (options.siteKeys !== false) site.env.CENTER_PUBLIC_KEYS = JSON.stringify(keys.publicKeys);
  const db = centerDb();
  let now = new Date(site.now);
  /** Fake LINE Messaging API: every push is recorded. */
  const pushes: { to: string; text: string }[] = [];
  let lineStatus = 200;
  const lineFetch = async (input: string, init?: RequestInit) => {
    if (input.endsWith("/v2/bot/message/push")) {
      const body = JSON.parse(String(init?.body)) as { to: string; messages: { text: string }[] };
      if (lineStatus === 200) pushes.push({ to: body.to, text: body.messages.map((m) => m.text).join("\n") });
      return new Response(lineStatus === 200 ? "{}" : JSON.stringify({ message: "boom" }), { status: lineStatus });
    }
    if (input.endsWith("/v2/bot/info")) return new Response(JSON.stringify({ basicId: "@center", displayName: "Center Bot" }));
    if (/\/v2\/bot\/group\/C[0-9a-f]+\/summary$/.test(input)) return new Response(JSON.stringify({ groupName: "ทีมดูแลระบบ" }));
    return new Response("{}", { status: 404 });
  };
  let siteDown = false;
  /** Fake GitHub API: dispatches are recorded; runs are listed. */
  const dispatches: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const merges: { url: string; sha: string; merge_method: string; commit_message: string }[] = [];
  let githubStatus = 204;
  const githubFetch = async (input: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("Authorization");
    const SHA_OK = "a".repeat(40), SHA_RED = "b".repeat(40), SHA_DRAFT = "c".repeat(40);
    if (input.includes("/pulls?state=open")) {
      return new Response(JSON.stringify([
        { number: 20, title: "Fix <b>layout</b>", user: { login: "nujtee" }, html_url: "https://github.com/nujtee/Phasakura/pull/20", head: { sha: SHA_OK }, draft: false, created_at: "2026-10-19T12:00:00Z" },
        { number: 21, title: "Risky", user: { login: "nujtee" }, html_url: "https://github.com/nujtee/Phasakura/pull/21", head: { sha: SHA_RED }, draft: false, created_at: "2026-10-19T12:00:00Z" },
        { number: 22, title: "WIP", user: { login: "nujtee" }, html_url: "https://github.com/nujtee/Phasakura/pull/22", head: { sha: SHA_DRAFT }, draft: true, created_at: "2026-10-19T12:00:00Z" },
      ]), { status: githubStatus === 204 ? 200 : githubStatus });
    }
    if (input.includes("/actions/runs?head_sha=")) {
      const sha = input.match(/head_sha=([0-9a-f]{40})/)![1];
      const runs = sha === SHA_OK ? [{ status: "completed", conclusion: "success", html_url: "https://github.com/x/1" }, { status: "completed", conclusion: "skipped" }]
        : sha === SHA_RED ? [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure", html_url: "https://github.com/x/2" }] : [];
      return new Response(JSON.stringify({ workflow_runs: runs }));
    }
    if (/\/pulls\/\d+\/merge$/.test(input)) {
      const body = JSON.parse(String(init?.body)) as { sha: string; merge_method: string; commit_message: string };
      merges.push({ url: input, ...body });
      return body.sha === SHA_OK || body.sha === SHA_RED
        ? new Response(JSON.stringify({ merged: true, sha: "d".repeat(40) }), { status: 200 })
        : new Response(JSON.stringify({ message: "Head branch was modified" }), { status: 409 });
    }
    if (input.endsWith("/dispatches")) {
      dispatches.push({ url: input, body: JSON.parse(String(init?.body)) as Record<string, unknown>, auth });
      return new Response(null, { status: githubStatus });
    }
    if (input.includes("/actions/workflows/release.yml/runs")) {
      return new Response(JSON.stringify({ workflow_runs: [
        { run_number: 16, display_title: "Release all — owner@phasakura.com: <b>ทดสอบ</b>", status: "in_progress", conclusion: null, created_at: "2026-10-19T11:00:00Z", html_url: "https://github.com/nujtee/Phasakura/actions/runs/1", head_sha: "abcdef1234", triggering_actor: { login: "nujtee" } },
        { run_number: 15, display_title: "Release suanpho center", status: "completed", conclusion: "success", created_at: "2026-10-19T10:16:00Z", html_url: "javascript:alert(1)", head_sha: "dea7725aa", triggering_actor: { login: "nujtee" } },
      ] }), { status: githubStatus === 204 ? 200 : githubStatus });
    }
    return new Response("{}", { status: 404 });
  };
  /** Fake Cloudflare API: zones of the platform's account and their DNS records. */
  const cfZones = new Map<string, { id: string; name: string; status: string; name_servers: string[]; account: { id: string }; records: { id: string; type: string; name: string; content: string }[] }>();
  const siteHost = new URL(ORIGIN).host;
  cfZones.set(siteHost, { id: "1".repeat(32), name: siteHost, status: "active", name_servers: ["a.ns.cloudflare.com"], account: { id: "acc_platform" }, records: [] });
  const cfCalls: string[] = [];
  const cloudflareFetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    cfCalls.push(`${method} ${input.replace("https://api.cloudflare.com/client/v4", "")}`);
    if (new Headers(init?.headers).get("Authorization") !== "Bearer cf-token") return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    const byId = (id: string) => [...cfZones.values()].find((z) => z.id === id);
    let m = /\/zones\?name=([^&]+)/.exec(input);
    if (m && method === "GET") { const z = cfZones.get(decodeURIComponent(m[1]!)); return ok(z ? [z] : []); }
    if (input.endsWith("/zones") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { name: string; account: { id: string }; jump_start: boolean };
      if (body.name === "taken-elsewhere.com") return new Response(JSON.stringify({ success: false, errors: [{ code: 1061, message: "taken-elsewhere.com already exists" }] }), { status: 400 });
      const z = { id: crypto.randomUUID().replace(/-/g, ""), name: body.name, status: "pending", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], account: body.account,
        records: body.jump_start ? [
          { id: "r1", type: "A", name: body.name, content: "192.0.2.10" }, { id: "r2", type: "CNAME", name: `www.${body.name}`, content: "parking.example" },
          { id: "r3", type: "MX", name: body.name, content: "mx.zoho.com" }, { id: "r4", type: "A", name: `mail.${body.name}`, content: "192.0.2.20" },
        ] : [] };
      cfZones.set(body.name, z);
      return ok(z);
    }
    m = /\/zones\/([0-9a-f]{32})\/dns_records\/([^/?]+)$/.exec(input);
    if (m && method === "DELETE") { const z = byId(m[1]!)!; z.records = z.records.filter((r) => r.id !== m![2]); return ok({ id: m[2] }); }
    m = /\/zones\/([0-9a-f]{32})\/dns_records/.exec(input);
    if (m) return ok(byId(m[1]!)!.records);
    m = /\/zones\/([0-9a-f]{32})\/activation_check$/.exec(input);
    if (m) return ok({ id: m[1] });
    m = /\/zones\/([0-9a-f]{32})$/.exec(input);
    if (m) return ok(byId(m[1]!));
    return new Response("{}", { status: 404 });
  };
  const app = createCenterApp({ clock: () => new Date(now), hashIterations: 1000, lineFetch, githubFetch, cloudflareFetch });
  const env: CenterEnv = {
    DB: db,
    APP_BASE_URL: CENTER,
    CENTER_SITES: JSON.stringify([{ slug: "phasakura", name: "Phasakura", domain: new URL(ORIGIN).host, binding: "SITE_PHASAKURA" }]),
    CENTER_SIGNING_KEY: options.signingKey === false ? undefined : keys.secret,
    // The site's Worker behind its service binding; the site's clock follows Center's.
    SITE_PHASAKURA: { fetch: (req: Request) => { if (siteDown) throw new Error("connection refused"); site.now = new Date(now); return site.app.fetch(req, site.env); } },
    CENTER_LINE_TOKEN: "line-token",
    CENTER_LINE_SECRET: "line-secret",
    CENTER_GITHUB_REPO: "nujtee/Phasakura",
    CENTER_GITHUB_TOKEN: "github-token",
    CENTER_CF_TOKEN: "cf-token",
  };
  const req = async (method: string, path: string, opts: { form?: Record<string, string>; raw?: string; multipart?: FormData; cookie?: string | null; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "CF-Connecting-IP": "203.0.113.5", "User-Agent": "test" };
    if (method === "POST") Object.assign(headers, { Origin: CENTER, "Sec-Fetch-Site": "same-origin" });
    if (opts.form) headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (opts.cookie) headers.Cookie = `__Host-csid=${opts.cookie}`;
    Object.assign(headers, opts.headers);
    for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
    const res = await app.fetch(new Request(`${CENTER}${path}`, { method, headers, body: opts.multipart ?? opts.raw ?? (opts.form ? new URLSearchParams(opts.form).toString() : undefined) }), env);
    const text = await res.text();
    const cookie = res.headers.get("Set-Cookie")?.match(/__Host-csid=([A-Za-z0-9_-]*)/)?.[1] ?? null;
    return { status: res.status, text, headers: res.headers, cookie, location: res.headers.get("Location") };
  };
  /** First owner exactly as the Center setup workflow creates it; returns the one-time link token. */
  const firstOwner = async (email = "owner@phasakura.com", name = "Owner") => {
    const token = `tok${"x".repeat(40)}`;
    db.exec(firstOwnerSql({ id: "u_00000000000000aa", email, name, tokenHash: await sha256(token), now, ttlMs: 48 * 3_600_000 }));
    return token;
  };
  /** Two-step set-up as a person does it (phase C9): read the key under the QR, type the app's code. */
  const enroll = async (cookie: string) => {
    const pageRes = await req("GET", "/mfa", { cookie });
    const secret = pageRes.text.match(/<p class="mono">([A-Z2-7 ]{32,})<\/p>/)?.[1]?.replace(/ /g, "");
    assert.ok(secret, `set-up page shows the key: ${pageRes.text.slice(0, 200)}`);
    const code = await totpCode(secret, stepAt(new Date(now)));
    const done = await req("POST", "/mfa/setup", { cookie, form: { code } });
    assert.equal(done.status, 200, done.text.slice(0, 300));
    const block = done.text.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? "";
    const codes = block.split("\n").map((c) => c.trim()).filter(Boolean);
    secrets.set(cookie, { secret, codes });
    return cookie;
  };
  const secrets = new Map<string, { secret: string; codes: string[] }>();
  /** The next valid code for that session's person (a step is accepted once, so move the clock on). */
  const codeFor = async (cookie: string) => {
    now = new Date(now.getTime() + 30_000);
    return totpCode(secrets.get(cookie)!.secret, stepAt(new Date(now)));
  };
  const ownerSession = async () => {
    const token = await firstOwner();
    const res = await req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    assert.equal(res.status, 303, res.text.slice(0, 300));
    return enroll(res.cookie!);
  };
  const audits = (action: string) => db.all<{ user_id: string; site: string | null; reason: string | null; detail_json: string | null }>("SELECT user_id, site, reason, detail_json FROM center_audit WHERE action = ? ORDER BY created_at, rowid", action);
  const check = () => runChecks(env, { clock: () => new Date(now), lineFetch });
  return {
    site, db, env, req, firstOwner, ownerSession, audits, enroll, secrets, codeFor, advance: (ms: number) => { now = new Date(now.getTime() + ms); }, keys, pushes, check, lineFetch,
    setSiteDown: (v: boolean) => { siteDown = v; }, setLineStatus: (v: number) => { lineStatus = v; },
    dispatches, merges, cfZones, cfCalls, setGithubStatus: (v: number) => { githubStatus = v; },
  };
}

describe("Center: health and sign-in", () => {
  it("/healthz reports the database and whether the signing key is set (no secrets)", async () => {
    const { req } = await setup();
    const res = await req("GET", "/healthz");
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), { status: "ok", database: "ok", signingKey: true, sites: 1 });
    const none = await (await setup({ signingKey: false })).req("GET", "/healthz");
    assert.equal(JSON.parse(none.text).signingKey, false);
  });

  it("every page needs a session; security headers on every response", async () => {
    const { req } = await setup();
    const res = await req("GET", "/");
    assert.equal(res.status, 303);
    assert.equal(res.location, "/login");
    const login = await req("GET", "/login");
    const csp = login.headers.get("Content-Security-Policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(login.headers.get("Cache-Control"), "no-store");
    assert.equal(login.headers.get("X-Robots-Tag"), "noindex, nofollow");
  });

  it("first owner: one-time setup link → password policy → signed in; the link cannot be used again", async () => {
    const { req, firstOwner, audits, enroll } = await setup();
    const token = await firstOwner();
    assert.equal((await req("GET", `/setup?token=${token}`)).status, 200);
    const weak = await req("POST", `/setup?token=${token}`, { form: { password: "short", confirm: "short" } });
    assert.equal(weak.status, 422);
    const mismatch = await req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: `${PASSWORD}!` } });
    assert.equal(mismatch.status, 422);
    const ok = await req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    assert.equal(ok.status, 303);
    assert.ok(ok.cookie);
    assert.match(ok.headers.get("Set-Cookie") ?? "", /HttpOnly; Secure; SameSite=Strict/);
    assert.equal(ok.location, "/mfa", "two-step set-up comes next");
    assert.equal((await req("GET", "/", { cookie: ok.cookie })).status, 303, "not before the two-step set-up");
    await enroll(ok.cookie!);
    assert.equal((await req("GET", "/", { cookie: ok.cookie })).status, 200);
    assert.equal((await req("GET", `/setup?token=${token}`)).status, 400, "used");
    assert.equal(audits("PASSWORD_SET").length, 1);
  });

  it("the first-owner SQL does nothing once Center has users", async () => {
    const { db, firstOwner } = await setup();
    await firstOwner();
    db.exec(firstOwnerSql({ id: "u_00000000000000bb", email: "intruder@x.com", name: "X", tokenHash: "f".repeat(64), now: new Date(), ttlMs: 1000 }));
    assert.equal(db.all("SELECT id FROM center_users").length, 1);
    assert.equal(db.all("SELECT token_hash FROM center_setup_tokens").length, 1);
    assert.throws(() => firstOwnerSql({ id: "u_00000000000000cc", email: "a'b@x.com", name: "Y", tokenHash: "f".repeat(64), now: new Date(), ttlMs: 1 }));
  });

  it("login: 5 wrong passwords lock the account for 15 minutes; same message either way", async () => {
    const { req, ownerSession, advance, audits } = await setup();
    await ownerSession();
    const login = (password: string) => req("POST", "/login", { form: { email: "owner@phasakura.com", password } });
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) assert.equal((await login("wrong password!!")).status, 401);
    const locked = await login(PASSWORD);
    assert.equal(locked.status, 401, "locked even with the right password");
    assert.equal(locked.cookie, null);
    const unknown = await req("POST", "/login", { form: { email: "nobody@phasakura.com", password: PASSWORD } });
    assert.ok(unknown.text.includes("อีเมลหรือรหัสผ่านไม่ถูกต้อง") && locked.text.includes("อีเมลหรือรหัสผ่านไม่ถูกต้อง"));
    advance(LOCK_MS + 1000);
    const ok = await login(PASSWORD);
    assert.equal(ok.status, 303);
    assert.equal(audits("LOGIN_LOCKED").length, 1);
    assert.equal(audits("LOGIN").length, 1);
  });

  it("sessions end after 1 hour idle; logout ends the session", async () => {
    const { req, ownerSession, advance } = await setup();
    const cookie = await ownerSession();
    advance(61 * 60_000);
    assert.equal((await req("GET", "/", { cookie })).status, 303);
    const { req: req2, ownerSession: os2 } = await setup();
    const c2 = await os2();
    assert.equal((await req2("POST", "/logout", { cookie: c2, form: {} })).status, 303);
    assert.equal((await req2("GET", "/", { cookie: c2 })).status, 303);
  });

  it("a browser that withholds the origin (Origin: null) but says same-origin may post — Center's own forms", async () => {
    const { req, firstOwner } = await setup();
    const token = await firstOwner();
    const res = await req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD }, headers: { Origin: "null", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(res.status, 303, res.text.slice(0, 200));
    const login = await req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD }, headers: { Origin: "", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get("Referrer-Policy"), "same-origin");
  });

  it("a POST from anywhere but Center is refused (CSRF)", async () => {
    const { req, ownerSession } = await setup();
    const cookie = await ownerSession();
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "https://evil.example" } })).status, 403);
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "", "Sec-Fetch-Site": "" } })).status, 403, "no Origin, no fetch metadata");
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "", "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "null", "Sec-Fetch-Site": "" } })).status, 403, "no proof of same origin");
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "https://phasakura.com", "Sec-Fetch-Site": "same-site" } })).status, 403, "a sibling site");
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin", Referer: `${CENTER}/` } })).status, 403, "a foreign Origin wins over a Referer");
    assert.equal((await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "", "Sec-Fetch-Site": "", Referer: "https://evil.example/x" } })).status, 403);
  });

  it("a POST the person re-sends themselves (reload, restored tab — Safari on iPad) or from an older browser with a Center referer is accepted", async () => {
    const { req, ownerSession } = await setup();
    const login = await req("POST", "/login", { form: { email: "owner@phasakura.com", password: "x" }, headers: { Origin: "null", "Sec-Fetch-Site": "none" } });
    assert.notEqual(login.status, 403, "Sec-Fetch-Site: none = the person's own action");
    // Safari: the login page was opened from LINE / another site, so its own form is labelled cross-site.
    const safari = await req("POST", "/login", { form: { email: "owner@phasakura.com", password: "x" }, headers: { Origin: CENTER, "Sec-Fetch-Site": "cross-site" } });
    assert.notEqual(safari.status, 403, "Origin = Center wins over Sec-Fetch-Site");
    const viaReferer = await req("POST", "/login", { form: { email: "owner@phasakura.com", password: "x" }, headers: { Origin: "null", "Sec-Fetch-Site": "cross-site", Referer: `${CENTER}/login` } });
    assert.notEqual(viaReferer.status, 403, "a Center Referer is proof too");
    const cookie = await ownerSession();
    const res = await req("POST", "/logout", { cookie, form: {}, headers: { Origin: "", "Sec-Fetch-Site": "", Referer: `${CENTER}/` } });
    assert.notEqual(res.status, 403, "no fetch metadata, but a Center referer");
  });
});

describe("Center: sites and SSO", () => {
  it("the dashboard shows each site's last check (read through its binding); “ตรวจตอนนี้” runs one", async () => {
    const { req, ownerSession } = await setup();
    const cookie = await ownerSession();
    assert.match((await req("GET", "/", { cookie })).text, /ยังไม่เคยตรวจ/);
    const run = await req("POST", "/checks/run", { cookie, form: {} });
    assert.equal(run.status, 200);
    assert.match(run.text, /ตรวจ 1 เว็บแล้ว/);
    const res = await req("GET", "/", { cookie });
    assert.match(res.text, /Phasakura/);
    assert.match(res.text, /ออนไลน์/);
    assert.match(res.text, /cron/);
  });

  it("a site without Center's public key shows as unreachable (HTTP 404); no key in Center says so", async () => {
    const off = await setup({ siteKeys: false });
    const cookie = await off.ownerSession();
    await off.check();
    const res = await off.req("GET", "/", { cookie });
    assert.match(res.text, /ติดต่อไม่ได้/);
    assert.match(res.text, /HTTP 404/);
    const nokey = await setup({ signingKey: false });
    const res2 = await nokey.req("GET", "/", { cookie: await nokey.ownerSession() });
    assert.match(res2.text, /ยังไม่มี key/);
  });

  it("SSO: reason → hand-off page that posts the ticket to the site → back office as “Center · email”; audited on both sides", async () => {
    const { req, ownerSession, site, audits } = await setup();
    const cookie = await ownerSession();
    assert.equal((await req("POST", "/sites/phasakura/sso", { cookie, form: { reason: "" } })).status, 422);
    const res = await req("POST", "/sites/phasakura/sso", { cookie, form: { reason: "ช่วยตั้งค่าห้องพัก" } });
    assert.equal(res.status, 200, res.text.slice(0, 300));
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.ok(csp.includes(`form-action 'self' ${ORIGIN}`));
    const action = res.text.match(/action="([^"]+)"/)?.[1];
    const ticket = res.text.match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.equal(action, `${ORIGIN}/api/center/sso/consume`);
    assert.ok(ticket);
    const consumed = await site.app.fetch(new Request(action!, {
      method: "POST", body: `ticket=${ticket}`, headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: CENTER, "Sec-Fetch-Site": "cross-site" },
    }), site.env);
    assert.equal(consumed.status, 303);
    const token = consumed.headers.get("Set-Cookie")?.match(/__Host-sid=([A-Za-z0-9_-]+)/)?.[1];
    const me = await site.api<{ displayName: string; roles: string[] }>("GET", "/api/auth/me", { token });
    assert.equal(me.data.displayName, "Center · owner@phasakura.com");
    assert.deepEqual(me.data.roles, ["SUPER_ADMIN"]);
    assert.deepEqual(audits("SSO").map((a) => [a.site, a.reason, JSON.parse(a.detail_json!).ok]), [["phasakura", "ช่วยตั้งค่าห้องพัก", true]]);
    assert.equal(JSON.parse(site.audits("CENTER_SSO")[0]!.new_value!).center.reason, "ช่วยตั้งค่าห้องพัก");
  });

  it("SSO to a site that refuses (no key on the site) is an error page and a failed audit row", async () => {
    const { req, ownerSession, audits } = await setup({ siteKeys: false });
    const res = await req("POST", "/sites/phasakura/sso", { cookie: await ownerSession(), form: { reason: "ตรวจสอบ" } });
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(audits("SSO")[0]!.detail_json!).ok, false);
    assert.equal((await req("POST", "/sites/nosuchsite/sso", { cookie: await (async () => "x")(), form: { reason: "abc" } })).status, 401);
  });
});

describe("Center: people", () => {
  async function addOperator(ctx: Awaited<ReturnType<typeof setup>>, ownerCookie: string, name = "Ops") {
    const res = await ctx.req("POST", "/users", { cookie: ownerCookie, form: { name, email: "ops@phasakura.com", role: "OPERATOR" } });
    assert.equal(res.status, 200, res.text.slice(0, 300));
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)?.[1];
    assert.ok(token, "the setup link is shown once");
    const set = await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    assert.equal(set.status, 303);
    return { cookie: await ctx.enroll(set.cookie!), page: res.text };
  }

  it("the owner adds an OPERATOR with a one-time link; an OPERATOR cannot manage people", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addOperator(ctx, owner);
    assert.equal((await ctx.req("GET", "/users", { cookie: ops.cookie })).status, 403);
    assert.equal((await ctx.req("POST", "/users", { cookie: ops.cookie, form: { name: "X", email: "x@x.com", role: "PLATFORM_OWNER" } })).status, 403);
    assert.equal((await ctx.req("GET", "/", { cookie: ops.cookie })).status, 200);
    assert.equal(ctx.audits("USER_CREATED").length, 1);
  });

  it("names are escaped everywhere", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const { page } = await addOperator(ctx, owner, "<script>alert(1)</script>");
    assert.ok(!page.includes("<script>alert(1)</script>"));
    assert.ok(page.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  });

  it("disabling someone ends their Center session and signs them out of every site's back office", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addOperator(ctx, owner);
    const sso = await ctx.req("POST", "/sites/phasakura/sso", { cookie: ops.cookie, form: { reason: "ตรวจการจอง" } });
    const ticket = sso.text.match(/name="ticket" value="([^"]+)"/)![1]!;
    const consumed = await ctx.site.app.fetch(new Request(`${ORIGIN}/api/center/sso/consume`, {
      method: "POST", body: `ticket=${ticket}`, headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }), ctx.site.env);
    const siteToken = consumed.headers.get("Set-Cookie")!.match(/__Host-sid=([A-Za-z0-9_-]+)/)![1]!;
    assert.equal((await ctx.site.api("GET", "/api/auth/me", { token: siteToken })).status, 200);
    const opsId = ctx.db.all<{ id: string }>("SELECT id FROM center_users WHERE email = 'ops@phasakura.com'")[0]!.id;
    const res = await ctx.req("POST", `/users/${opsId}/disable`, { cookie: owner, form: { reason: "ลาออก" } });
    assert.equal(res.status, 200);
    assert.match(res.text, /ออกจากหลังบ้านทุกเว็บแล้ว/);
    assert.equal((await ctx.req("GET", "/", { cookie: ops.cookie })).status, 303, "Center session gone");
    assert.equal((await ctx.site.api("GET", "/api/auth/me", { token: siteToken })).status, 401, "site session gone");
    assert.equal(ctx.site.audits("CENTER_REVOKE_SESSIONS").length, 1);
  });

  it("the last PLATFORM_OWNER cannot be demoted; people are never deleted; the audit log is append-only", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const res = await ctx.req("POST", "/users/u_00000000000000aa/role", { cookie: owner, form: { role: "OPERATOR", reason: "ทดสอบ" } });
    assert.equal(res.status, 422);
    assert.match(res.text, /อย่างน้อย 1 คน/);
    assert.throws(() => ctx.db.exec("DELETE FROM center_users"), /NEVER_DELETED/);
    assert.throws(() => ctx.db.exec("DELETE FROM center_audit"), /APPEND_ONLY/);
    assert.throws(() => ctx.db.exec("UPDATE center_audit SET reason = 'x'"), /APPEND_ONLY/);
  });

  it("a second PLATFORM_OWNER can be added, after which the first may step down", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Owner 2", email: "owner2@phasakura.com", role: "PLATFORM_OWNER" } });
    assert.equal(res.status, 200);
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    const demote = await ctx.req("POST", "/users/u_00000000000000aa/role", { cookie: owner, form: { role: "OPERATOR", reason: "ส่งต่องาน" } });
    assert.equal(demote.status, 200);
    assert.equal((await ctx.req("GET", "/users", { cookie: owner })).status, 403, "now an OPERATOR");
  });
});

describe("Center: health checks and LINE alerts (phase C5)", () => {
  const GROUP = `C${"a".repeat(32)}`;
  it("the LINE webhook needs LINE's signature; a join records the group with its name", async () => {
    const ctx = await setup();
    const body = JSON.stringify({ events: [{ type: "join", source: { type: "group", groupId: GROUP } }] });
    const post = (signature: string | null) => fetchWebhook(ctx, body, signature);
    assert.equal((await post(null)).status, 401);
    assert.equal((await post("AAAA")).status, 401);
    const ok = await post(await signLineBody("line-secret", body));
    assert.equal(ok.status, 200);
    assert.deepEqual(ctx.db.all("SELECT group_id, name FROM center_line_groups").map((r) => ({ ...r })), [{ group_id: GROUP, name: "ทีมดูแลระบบ" }]);
    const leave = JSON.stringify({ events: [{ type: "leave", source: { type: "group", groupId: GROUP } }] });
    await fetchWebhook(ctx, leave, await signLineBody("line-secret", leave));
    assert.equal(ctx.db.all<{ left_at: string | null }>("SELECT left_at FROM center_line_groups")[0]!.left_at !== null, true);
  });

  it("settings: owner picks the group and alert types; test message goes to that group; others cannot open settings", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const body = JSON.stringify({ events: [{ type: "join", source: { type: "group", groupId: GROUP } }] });
    await fetchWebhook(ctx, body, await signLineBody("line-secret", body));
    const page = await ctx.req("GET", "/settings", { cookie: owner });
    assert.match(page.text, /Center Bot/);
    assert.match(page.text, /ทีมดูแลระบบ/);
    assert.match(page.text, /\/line\/webhook/);
    const save = await ctx.req("POST", "/settings", { cookie: owner, form: { line_group_id: GROUP, type: "site_down" } });
    assert.equal(save.status, 200);
    assert.equal(ctx.db.all<{ line_group_id: string; alert_types: string }>("SELECT line_group_id, alert_types FROM center_settings")[0]!.alert_types, '["site_down"]');
    const bad = await ctx.req("POST", "/settings", { cookie: owner, form: { line_group_id: `C${"b".repeat(32)}` } });
    assert.equal(bad.status, 422, "the bot is not in that group");
    const test = await ctx.req("POST", "/settings/test", { cookie: owner, form: {} });
    assert.match(test.text, /ข้อความทดสอบ: ส่งแล้ว/);
    assert.equal(ctx.pushes.length, 1);
    assert.equal(ctx.pushes[0]!.to, GROUP);
    assert.equal(ctx.audits("SETTINGS_CHANGED").length, 1);
  });

  it("a site that stops answering: nothing after 1 check, ONE alert after 2, silence while it stays down, ONE all-clear when back", async () => {
    const ctx = await setup();
    await ctx.ownerSession();
    ctx.db.exec(`INSERT INTO center_line_groups (group_id, joined_at) VALUES ('${GROUP}', 'x'); UPDATE center_settings SET line_group_id = '${GROUP}'`);
    assert.deepEqual((await ctx.check()).events, [], "healthy");
    ctx.setSiteDown(true);
    ctx.advance(5 * 60_000);
    assert.equal((await ctx.check()).events.length, 0, "1 bad check: not yet");
    ctx.advance(5 * 60_000);
    const opened = await ctx.check();
    assert.deepEqual(opened.events.map((e) => [e.type, e.event]), [["site_down", "OPENED"]]);
    assert.equal(opened.delivery, "SENT");
    assert.match(ctx.pushes[0]!.text, /🔴 Phasakura — เว็บล่ม/);
    ctx.advance(5 * 60_000);
    assert.equal((await ctx.check()).events.length, 0, "still down: no repeat");
    ctx.setSiteDown(false);
    ctx.advance(5 * 60_000);
    const resolved = await ctx.check();
    // (The bare test site also has a real config error — the "no primary account" check — which may open now; this test is about site_down.)
    assert.deepEqual(resolved.events.filter((e) => e.type === "site_down").map((e) => [e.type, e.event]), [["site_down", "RESOLVED"]]);
    assert.match(ctx.pushes[1]!.text, /✅ Phasakura — กลับมาปกติ: เว็บล่ม .*\(นาน 10 นาที\)/);
    assert.equal(ctx.pushes.length, 2, "one message per round");
    assert.equal(ctx.db.all("SELECT id FROM center_alert_log WHERE type = 'site_down'").length, 2);
  });

  it("switched-off types and the all-clear are logged but not sent; no group / no token says so", async () => {
    const ctx = await setup();
    await ctx.ownerSession();
    ctx.db.exec(`INSERT INTO center_line_groups (group_id, joined_at) VALUES ('${GROUP}', 'x'); UPDATE center_settings SET line_group_id = '${GROUP}', alert_types = '["cron_stale"]'`);
    ctx.setSiteDown(true);
    await ctx.check();
    ctx.advance(300_000);
    assert.equal((await ctx.check()).delivery, "OFF");
    assert.equal(ctx.pushes.length, 0);
    ctx.db.exec(`UPDATE center_settings SET alert_types = '["site_down"]', line_group_id = NULL`);
    ctx.setSiteDown(false);
    ctx.advance(300_000);
    assert.equal((await ctx.check()).delivery, "OFF", "all-clear switched off");
    ctx.setSiteDown(true);
    await ctx.check();
    ctx.advance(300_000);
    assert.equal((await ctx.check()).delivery, "NO_GROUP");
  });

  it("schema / cron / config problems come from the site's own status; history page shows checks and alerts", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.site.db.exec("DROP TABLE IF EXISTS d1_migrations; CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT); INSERT INTO d1_migrations (name) VALUES ('0019_privacy_marketing.sql')");
    await ctx.check();
    ctx.advance(300_000);
    const r = await ctx.check();
    assert.ok(r.events.some((e) => e.type === "schema_outdated" && e.event === "OPENED"));
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.equal(page.status, 200);
    assert.match(page.text, /ฐานข้อมูลไม่ตรงกับโค้ด/);
    assert.match(page.text, /outdated/);
    assert.equal((await ctx.req("GET", "/sites/nosuch", { cookie: owner })).status, 404);
  });

  it("one unreachable check does not “resolve” other open problems (no all-clear + re-alert flapping)", async () => {
    const ctx = await setup();
    await ctx.ownerSession();
    ctx.site.db.exec("DROP TABLE IF EXISTS d1_migrations; CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT); INSERT INTO d1_migrations (name) VALUES ('0019_privacy_marketing.sql')");
    await ctx.check();
    ctx.advance(300_000);
    assert.ok((await ctx.check()).events.some((e) => e.type === "schema_outdated" && e.event === "OPENED"));
    ctx.setSiteDown(true);
    ctx.advance(300_000);
    assert.deepEqual((await ctx.check()).events, [], "blind round: nothing resolved, site_down not yet open");
    ctx.setSiteDown(false);
    ctx.advance(300_000);
    assert.deepEqual((await ctx.check()).events, [], "still outdated: no re-alert");
    assert.equal(ctx.db.all<{ open_since: string | null }>("SELECT open_since FROM center_alert_states WHERE type = 'schema_outdated'")[0]!.open_since !== null, true);
  });

  it("the alert text is one message per round, in Bangkok time, with the console host", () => {
    const site = { slug: "a", name: "Alpha", domain: "a.com", binding: "SITE_A" };
    const text = alertText([
      { site, type: "site_down", event: "OPENED", detail: "ติดต่อไม่ได้" },
      { site, type: "cron_stale", event: "RESOLVED", detail: "", openSince: "2027-01-10T02:00:00Z" },
    ], new Date("2027-01-10T03:30:00Z"), "center.phasakura.com");
    assert.match(text, /^Center แจ้งเตือน · /);
    assert.match(text, /10:30/);
    assert.match(text, /🔴 Alpha — เว็บล่ม \/ ติดต่อไม่ได้: ติดต่อไม่ได้/);
    assert.match(text, /✅ Alpha — กลับมาปกติ: งานเบื้องหลัง \(cron\) หยุด \(นาน 1.5 ชม.\)/);
    assert.match(text, /center\.phasakura\.com$/);
  });

  it("checks older than 14 days are removed", async () => {
    const ctx = await setup();
    ctx.db.exec("INSERT INTO center_site_checks (site, checked_at, http_status) VALUES ('phasakura', '2000-01-01T00:00:00Z', 200)");
    await ctx.check();
    assert.equal(ctx.db.all("SELECT id FROM center_site_checks WHERE checked_at < '2001-01-01'").length, 0);
  });
});

/** LINE → Center webhook (server to server: no Origin, no cookies). */
describe("Center: site page (phase C6)", () => {
  async function addPerson(ctx: Awaited<ReturnType<typeof setup>>, ownerCookie: string, role: string, email: string) {
    const res = await ctx.req("POST", "/users", { cookie: ownerCookie, form: { name: role, email, role } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    return ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
  }
  const quote = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.site.api("POST", "/api/public/bookings/quote", { body: {} });

  it("shows the site's own admins (never Center accounts), read live; names escaped", async () => {
    const ctx = await setup();
    await ctx.site.user({ id: "site-mgr", email: "mgr@site.test", roles: ["SUPER_ADMIN"] });
    ctx.site.db.exec("UPDATE users SET display_name = '<b>Mgr</b>' WHERE id = 'site-mgr'");
    const owner = await ctx.ownerSession();
    await ctx.req("POST", "/sites/phasakura/sso", { cookie: owner, form: { reason: "ดูระบบ" } }); // creates the site's center_ user
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.equal(page.status, 200);
    assert.match(page.text, /owner@site\.test/);
    assert.match(page.text, /&lt;b&gt;Mgr&lt;\/b&gt;/);
    assert.ok(!page.text.includes("@center.invalid"), "Center accounts are hidden");
    assert.match(page.text, /เปิดรับจองตามปกติ/);
    assert.equal((await ctx.req("GET", "/sites/nosuch", { cookie: owner })).status, 404);
  });

  it("suspend: owner only, needs a reason and the unpaid-fees confirmation; bookings stop; resume reopens; audited on both sides", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addPerson(ctx, owner, "OPERATOR", "ops@phasakura.com");
    const opsPage = await ctx.req("GET", "/sites/phasakura", { cookie: ops });
    assert.ok(!opsPage.text.includes('value="suspend"'), "no suspend form for an OPERATOR");
    assert.equal((await ctx.req("POST", "/sites/phasakura/suspension", { cookie: ops, form: { op: "suspend", reason: "ค้างจ่าย", confirm: "UNPAID_FEES" } })).status, 403);

    const ownerPage = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.match(ownerPage.text, /value="suspend"/);
    assert.equal((await ctx.req("POST", "/sites/phasakura/suspension", { cookie: owner, form: { op: "suspend", reason: "ค้างจ่าย" } })).status, 422, "confirmation required");
    assert.equal((await ctx.req("POST", "/sites/phasakura/suspension", { cookie: owner, form: { op: "suspend", reason: "", confirm: "UNPAID_FEES" } })).status, 422, "reason required");
    assert.notEqual((await quote(ctx)).status, 423);

    const on = await ctx.req("POST", "/sites/phasakura/suspension", { cookie: owner, form: { op: "suspend", note: "ค้าง ต.ค.", reason: "ค้างค่าบริการ 2 เดือน", confirm: "UNPAID_FEES" } });
    assert.equal(on.status, 200, on.text.slice(0, 400));
    assert.match(on.text, /พักการรับจองของ Phasakura แล้ว/);
    assert.match(on.text, /พักการรับจองออนไลน์อยู่/);
    assert.match(on.text, /ค้าง ต\.ค\./);
    assert.equal((await quote(ctx)).status, 423);
    assert.equal(ctx.site.audits("CENTER_SUSPEND").length, 1);
    const a = ctx.audits("SITE_SUSPENDED");
    assert.equal(a.length, 1);
    assert.deepEqual([a[0]!.site, a[0]!.reason], ["phasakura", "ค้างค่าบริการ 2 เดือน"]);

    const off = await ctx.req("POST", "/sites/phasakura/suspension", { cookie: owner, form: { op: "resume", reason: "ชำระแล้ว" } });
    assert.equal(off.status, 200);
    assert.match(off.text, /เปิดรับจองตามปกติ/);
    assert.notEqual((await quote(ctx)).status, 423);
    assert.equal(ctx.audits("SITE_RESUMED").length, 1);
    assert.equal(ctx.site.audits("CENTER_RESUME").length, 1);
  });

  it("revoke: signs every Center user out of that site's back office; readonly cannot; the site's own admins stay signed in", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const support = await addPerson(ctx, owner, "SUPPORT_READONLY", "sup@phasakura.com");
    const sso = await ctx.req("POST", "/sites/phasakura/sso", { cookie: owner, form: { reason: "ตรวจการจอง" } });
    const ticket = sso.text.match(/name="ticket" value="([^"]+)"/)![1]!;
    const consumed = await ctx.site.app.fetch(new Request(`${ORIGIN}/api/center/sso/consume`, {
      method: "POST", body: `ticket=${ticket}`, headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }), ctx.site.env);
    const centerToken = consumed.headers.get("Set-Cookie")!.match(/__Host-sid=([A-Za-z0-9_-]+)/)![1]!;
    const siteOwnerToken = await ctx.site.login("owner@site.test");
    assert.equal((await ctx.site.api("GET", "/api/auth/me", { token: centerToken })).status, 200);

    const supPage = await ctx.req("GET", "/sites/phasakura", { cookie: support });
    assert.ok(!supPage.text.includes("/sites/phasakura/revoke"));
    assert.ok(!supPage.text.includes('value="suspend"'));
    assert.equal((await ctx.req("POST", "/sites/phasakura/revoke", { cookie: support, form: { reason: "abc" } })).status, 403);
    assert.equal((await ctx.req("POST", "/sites/phasakura/revoke", { cookie: owner, form: { reason: "" } })).status, 422);

    const res = await ctx.req("POST", "/sites/phasakura/revoke", { cookie: owner, form: { reason: "สงสัยว่ามีคนเข้าผิดปกติ" } });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    assert.match(res.text, /ตัด session ของ Center ใน Phasakura แล้ว \(1 session\)/);
    assert.equal((await ctx.site.api("GET", "/api/auth/me", { token: centerToken })).status, 401);
    assert.equal((await ctx.site.api("GET", "/api/auth/me", { token: siteOwnerToken })).status, 200);
    assert.equal(ctx.audits("SITE_SESSIONS_REVOKED").length, 1);
    assert.equal(ctx.site.audits("CENTER_REVOKE_SESSIONS").length, 1);
  });

  it("a site that cannot be reached: the page still opens and says so; actions are refused with the reason, audited as failed", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.setSiteDown(true);
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.equal(page.status, 200);
    assert.match(page.text, /อ่านสถานะไม่ได้/);
    assert.match(page.text, /อ่านรายชื่อไม่ได้/);
    const res = await ctx.req("POST", "/sites/phasakura/suspension", { cookie: owner, form: { op: "suspend", reason: "ค้างจ่าย", confirm: "UNPAID_FEES" } });
    assert.equal(res.status, 422);
    assert.match(res.text, /Phasakura ไม่รับคำสั่ง/);
    assert.equal(JSON.parse(ctx.audits("SITE_SUSPENDED")[0]!.detail_json!).ok, false);
  });
});

describe("Center: a new site's first owner (phase C7)", () => {
  it("a site without accounts: the owner creates its SUPER_ADMIN; the link is shown once and never stored", async () => {
    const ctx = await setup({ siteOwner: false });
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.match(page.text, /เว็บนี้ยังไม่มีผู้ดูแล/);
    assert.equal((await ctx.req("POST", "/sites/phasakura/owner", { cookie: owner, form: { email: "bad", name: "X", reason: "เปิดเว็บใหม่" } })).status, 422);
    const res = await ctx.req("POST", "/sites/phasakura/owner", { cookie: owner, form: { email: "Boss@NewSite.test", name: "Boss", reason: "เปิดเว็บใหม่" } });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    const url = res.text.match(/https:\/\/[^\s<"]+\/admin\/reset-password#token=[A-Za-z0-9_-]{43}&amp;invite=1/)?.[0];
    assert.ok(url, "the invite link is shown");
    const token = url.match(/token=([A-Za-z0-9_-]{43})/)![1]!;
    assert.match(res.text, /boss@newsite\.test/);
    const a = ctx.audits("OWNER_INVITED");
    assert.equal(a.length, 1);
    assert.ok(!JSON.stringify(ctx.db.all("SELECT * FROM center_audit")).includes(token), "Center never stores the link");
    // The owner sets a password and signs in to the site.
    const pw = "quiet mountain river lantern 2026";
    assert.equal((await ctx.site.api("POST", "/api/auth/reset-password", { body: { token, newPassword: pw } })).status, 200);
    await ctx.site.login("boss@newsite.test", pw);
    const after = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.ok(!after.text.includes("/sites/phasakura/owner"), "no owner form once the owner has signed in");
    const again = await ctx.req("POST", "/sites/phasakura/owner", { cookie: owner, form: { email: "x@y.test", name: "X", reason: "ลองอีกครั้ง" } });
    assert.equal(again.status, 422);
    assert.match(again.text, /มีผู้ดูแลของตัวเองแล้ว/);
  });

  it("an owner who has not signed in yet gets a new link; only PLATFORM_OWNER can do it", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.match(page.text, /owner@site\.test ยังไม่ได้เข้าใช้/);
    const res = await ctx.req("POST", "/sites/phasakura/owner", { cookie: owner, form: { email: "owner@site.test", name: "Owner", reason: "ลิงก์หมดอายุ" } });
    assert.equal(res.status, 200, res.text.slice(0, 300));
    assert.match(res.text, /สร้างลิงก์ใหม่แล้ว/);
    const added = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Ops", email: "ops@phasakura.com", role: "OPERATOR" } });
    const token = added.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    const ops = await ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
    assert.ok(!(await ctx.req("GET", "/sites/phasakura", { cookie: ops })).text.includes("/sites/phasakura/owner"));
    assert.equal((await ctx.req("POST", "/sites/phasakura/owner", { cookie: ops, form: { email: "owner@site.test", name: "Owner", reason: "abc" } })).status, 403);
  });
});

describe("Center: backups and Release (phase C8)", () => {
  async function person(ctx: Awaited<ReturnType<typeof setup>>, owner: string, role: string, email: string) {
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: role, email, role } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    return ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
  }

  it("site page: backup now (owner / operator, reason); the list; the file downloads for the owner only; audited both sides", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await person(ctx, owner, "OPERATOR", "ops@phasakura.com");
    const support = await person(ctx, owner, "SUPPORT_READONLY", "sup@phasakura.com");
    const empty = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.match(empty.text, /ยังไม่มีไฟล์สำรอง/);
    assert.match(empty.text, /ไม่มีไฟล์สำรองในช่วง 48 ชั่วโมง/);
    assert.ok(!(await ctx.req("GET", "/sites/phasakura", { cookie: support })).text.includes("/sites/phasakura/backup\""));
    assert.equal((await ctx.req("POST", "/sites/phasakura/backup", { cookie: support, form: { reason: "abc" } })).status, 403);
    assert.equal((await ctx.req("POST", "/sites/phasakura/backup", { cookie: ops, form: { reason: "" } })).status, 422);
    const made = await ctx.req("POST", "/sites/phasakura/backup", { cookie: ops, form: { reason: "ก่อนนำเข้าข้อมูล" } });
    assert.equal(made.status, 200, made.text.slice(0, 300));
    assert.match(made.text, /สำรองข้อมูล Phasakura แล้ว/);
    const name = made.text.match(/name="name" value="([^"]+\.sql\.gz)"/)?.[1];
    assert.equal(name, undefined, "an OPERATOR sees no download form");
    const ownerPage = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    const file = ownerPage.text.match(/name="name" value="([^"]+\.sql\.gz)"/)![1]!;
    assert.match(ownerPage.text, /จาก Center/);
    assert.equal((await ctx.req("POST", "/sites/phasakura/backup-download", { cookie: ops, form: { name: file, reason: "ขอข้อมูล" } })).status, 403);
    assert.equal((await ctx.req("POST", "/sites/phasakura/backup-download", { cookie: owner, form: { name: "../x", reason: "ขอข้อมูล" } })).status, 422);
    assert.equal((await ctx.req("POST", "/sites/phasakura/backup-download", { cookie: owner, form: { name: file, reason: "" } })).status, 422);
    const app = createCenterApp({ clock: () => new Date(ctx.site.now), hashIterations: 1000 });
    const raw = await app.fetch(new Request(`${CENTER}/sites/phasakura/backup-download`, {
      method: "POST", body: new URLSearchParams({ name: file, reason: "เจ้าของเว็บขอข้อมูลตอนเลิกใช้บริการ" }).toString(),
      headers: { Origin: CENTER, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded", Cookie: `__Host-csid=${owner}` },
    }), ctx.env);
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("Content-Type"), "application/gzip");
    assert.equal(raw.headers.get("Content-Disposition"), `attachment; filename="phasakura-${file}"`);
    const sql = await new Response(raw.body!.pipeThrough(new DecompressionStream("gzip"))).text();
    assert.match(sql, /CREATE TABLE users/);
    assert.equal(ctx.audits("SITE_BACKUP").length, 1);
    assert.equal(ctx.audits("BACKUP_DOWNLOAD").filter((a) => JSON.parse(a.detail_json!).ok).length, 1);
    assert.equal(ctx.site.audits("CENTER_BACKUP").length, 1);
    assert.equal(ctx.site.audits("CENTER_BACKUP_DOWNLOAD").length, 1);
  });

  it("Release: the owner picks sites and a reason → GitHub runs Actions → Release; everyone sees the runs; escaped", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await person(ctx, owner, "OPERATOR", "ops@phasakura.com");
    const page = await ctx.req("GET", "/releases", { cookie: owner });
    assert.equal(page.status, 200);
    assert.match(page.text, /#16/);
    assert.match(page.text, /กำลังทำ/);
    assert.match(page.text, /&lt;b&gt;ทดสอบ&lt;\/b&gt;/);
    assert.ok(!page.text.includes("javascript:alert"), "only github.com links");
    const opsPage = await ctx.req("GET", "/releases", { cookie: ops });
    assert.match(opsPage.text, /สั่ง Release ได้เฉพาะเจ้าของแพลตฟอร์ม/);
    assert.equal((await ctx.req("POST", "/releases", { cookie: ops, form: { site: "all", reason: "ปล่อย" } })).status, 403);
    assert.equal((await ctx.req("POST", "/releases", { cookie: owner, form: { reason: "ปล่อยของใหม่" } })).status, 422, "no site chosen");
    assert.equal((await ctx.req("POST", "/releases", { cookie: owner, form: { site: "nosuch", reason: "ปล่อยของใหม่" } })).status, 422);
    const body = new URLSearchParams([["site", "center"], ["site", "phasakura"], ["reason", "แก้หน้าเว็บ"]]).toString();
    const res = await ctx.req("POST", "/releases", { cookie: owner, raw: body, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    assert.equal(res.status, 200, res.text.slice(0, 300));
    assert.match(res.text, /ส่งคำสั่ง Release &quot;phasakura center&quot;/);
    assert.equal(ctx.dispatches.length, 1);
    assert.match(ctx.dispatches[0]!.url, /\/repos\/nujtee\/Phasakura\/actions\/workflows\/release\.yml\/dispatches$/);
    assert.deepEqual(ctx.dispatches[0]!.body, { ref: "main", inputs: { ref: "main", sites: "phasakura center", note: "owner@phasakura.com: แก้หน้าเว็บ" } });
    assert.equal(ctx.dispatches[0]!.auth, "Bearer github-token");
    await ctx.req("POST", "/releases", { cookie: owner, form: { site: "all", reason: "ทุกเว็บ" } });
    assert.equal((ctx.dispatches[1]!.body.inputs as { sites: string }).sites, "all");
    assert.equal(ctx.audits("RELEASE_STARTED").length, 2);
    ctx.setGithubStatus(401);
    const refused = await ctx.req("POST", "/releases", { cookie: owner, form: { site: "all", reason: "ทุกเว็บ" } });
    assert.equal(refused.status, 422);
    assert.match(refused.text, /GitHub ไม่รับ token/);
  });

  it("Release without a GitHub token says what to set up", async () => {
    const ctx = await setup();
    delete ctx.env.CENTER_GITHUB_TOKEN;
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/releases", { cookie: owner });
    assert.match(page.text, /ยังไม่ได้ตั้ง secret CENTER_GITHUB_TOKEN/);
    const res = await ctx.req("POST", "/releases", { cookie: owner, form: { site: "all", reason: "ทุกเว็บ" } });
    assert.equal(res.status, 422);
    assert.equal(ctx.dispatches.length, 0);
  });
});

describe("Center: merge pull requests from the Release page", () => {
  it("lists open PRs with CI; the owner merges the exact commit shown, with a reason; a red CI needs an extra tick; audited", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/releases", { cookie: owner });
    assert.match(page.text, /Pull requests รอ merge/);
    assert.match(page.text, /Fix &lt;b&gt;layout&lt;\/b&gt;/);
    assert.match(page.text, />ผ่าน</);
    assert.match(page.text, />ไม่ผ่าน</);
    assert.ok(page.text.includes("Merge #20") && page.text.includes("Merge #21") && !page.text.includes("Merge #22"), "no merge for a draft");
    const SHA_OK = "a".repeat(40), SHA_RED = "b".repeat(40);
    assert.equal((await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "20", sha: SHA_OK, reason: "" } })).status, 422);
    const red = await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "21", sha: SHA_RED, reason: "ด่วน" } });
    assert.equal(red.status, 422);
    assert.match(red.text, /CI ของ #21 ยังไม่ผ่าน/);
    assert.equal(ctx.merges.length, 0);
    const ok = await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "20", sha: SHA_OK, reason: "แก้หน้าเว็บ" } });
    assert.equal(ok.status, 200, ok.text.slice(0, 300));
    assert.match(ok.text, /Merge #20 แล้ว/);
    assert.deepEqual(ctx.merges[0], { url: "https://api.github.com/repos/nujtee/Phasakura/pulls/20/merge", merge_method: "merge", sha: SHA_OK, commit_message: "Merged from Center by owner@phasakura.com: แก้หน้าเว็บ" });
    assert.equal((await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "21", sha: SHA_RED, reason: "รู้ความเสี่ยง", force: "1" } })).status, 200);
    const moved = await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "20", sha: "e".repeat(40), reason: "อีกครั้ง" } });
    assert.match(moved.text, /มีการเปลี่ยนแปลงหลังจากที่เปิดหน้านี้/);
    assert.equal((await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "22", sha: "c".repeat(40), reason: "ร่าง", force: "1" } })).status, 422, "never a draft");
    assert.equal(ctx.audits("PR_MERGED").length, 3);
  });

  it("only the owner merges; it is a sensitive action (step-up)", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Ops", email: "ops@phasakura.com", role: "OPERATOR" } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    const ops = await ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
    assert.ok(!(await ctx.req("GET", "/releases", { cookie: ops })).text.includes("Merge #20"));
    assert.equal((await ctx.req("POST", "/releases/merge", { cookie: ops, form: { number: "20", sha: "a".repeat(40), reason: "ปล่อย" } })).status, 403);
    ctx.advance(16 * 60_000);
    const asked = await ctx.req("POST", "/releases/merge", { cookie: owner, form: { number: "20", sha: "a".repeat(40), reason: "ปล่อย" } });
    assert.equal(asked.status, 403);
    assert.match(asked.text, /next=%2Freleases/);
    assert.equal(ctx.merges.length, 0);
  });
});

describe("Center: เพิ่มเว็บใหม่ — domain to Create site", () => {
  it("adds the domain to the platform's account, clears the old apex / www records (keeps e-mail), shows the nameservers; then Create site once Active", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    assert.match((await ctx.req("GET", "/", { cookie: owner })).text, /href="\/sites\/new"/);
    const form = { domain: "https://www.BaanRim.com/", name: "Baan Rim", slug: "baanrim", reason: "เปิดเว็บใหม่" };
    assert.equal((await ctx.req("POST", "/sites/new", { cookie: owner, form: { ...form, slug: "new" } })).status, 422);
    assert.equal((await ctx.req("POST", "/sites/new", { cookie: owner, form: { ...form, slug: "phasakura" } })).status, 422);
    assert.equal((await ctx.req("POST", "/sites/new", { cookie: owner, form: { ...form, domain: "not a domain" } })).status, 422);
    const added = await ctx.req("POST", "/sites/new", { cookie: owner, form });
    assert.equal(added.status, 200, added.text.slice(0, 400));
    assert.match(added.text, /เพิ่ม baanrim\.com เข้า Cloudflare แล้ว/);
    assert.match(added.text, /ada\.ns\.cloudflare\.com<br>bob\.ns\.cloudflare\.com/);
    assert.match(added.text, /รอเปลี่ยน nameserver/);
    const zone = ctx.cfZones.get("baanrim.com")!;
    assert.equal(zone.account.id, "acc_platform", "the account of the existing sites");
    assert.deepEqual(zone.records.map((r) => `${r.type} ${r.name}`), ["MX baanrim.com", "A mail.baanrim.com"], "e-mail and other names stay");
    assert.match(added.text, /ลบ record เดิม.*A baanrim\.com → 192\.0\.2\.10/);
    assert.equal((await ctx.req("POST", "/sites/new", { cookie: owner, form })).status, 422, "already in the list");
    // Not Active yet: no Create site.
    const early = await ctx.req("POST", "/sites/new/baanrim/create", { cookie: owner, form: { reason: "สร้าง" } });
    assert.match(early.text, /ยังไม่ Active/);
    assert.equal(ctx.dispatches.length, 0);
    // The owner switches nameservers → Active.
    zone.status = "active";
    const checked = await ctx.req("POST", "/sites/new/baanrim/check", { cookie: owner, form: {} });
    assert.match(checked.text, /พร้อมแล้ว \(Active\)/);
    assert.ok(ctx.cfCalls.some((c) => c.endsWith("/activation_check")));
    const create = await ctx.req("POST", "/sites/new/baanrim/create", { cookie: owner, form: { reason: "สร้างเว็บ" } });
    assert.equal(create.status, 200, create.text.slice(0, 300));
    assert.match(create.text, /สั่งสร้าง Baan Rim แล้ว/);
    assert.match(ctx.dispatches[0]!.url, /\/actions\/workflows\/site-create\.yml\/dispatches$/);
    assert.deepEqual(ctx.dispatches[0]!.body, { ref: "main", inputs: { slug: "baanrim", name: "Baan Rim", domain: "baanrim.com" } });
    assert.match((await ctx.req("GET", "/sites/new", { cookie: owner })).text, /กำลังสร้าง/);
    assert.deepEqual(["NEW_SITE_ZONE", "NEW_SITE_CREATE"].map((a) => ctx.audits(a).length), [1, 1]);
  });

  it("a domain already in the account is reused; a domain Cloudflare refuses says why; no token says what to set; owner only", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.cfZones.set("ready.com", { id: "2".repeat(32), name: "ready.com", status: "active", name_servers: ["x.ns.cloudflare.com"], account: { id: "acc_platform" }, records: [{ id: "q", type: "CNAME", name: "www.ready.com", content: "old.host" }] });
    const reused = await ctx.req("POST", "/sites/new", { cookie: owner, form: { domain: "ready.com", name: "Ready", slug: "ready", reason: "เปิดเว็บใหม่" } });
    assert.match(reused.text, /ready\.com อยู่ในบัญชีอยู่แล้ว/);
    assert.match(reused.text, /โดเมนพร้อมแล้ว \(Active\)/);
    assert.equal(ctx.cfZones.get("ready.com")!.records.length, 0);
    const refused = await ctx.req("POST", "/sites/new", { cookie: owner, form: { domain: "taken-elsewhere.com", name: "X", slug: "taken", reason: "เปิดเว็บใหม่" } });
    assert.equal(refused.status, 422);
    assert.match(refused.text, /already exists \(1061\)/);
    const removed = await ctx.req("POST", "/sites/new/ready/remove", { cookie: owner, form: { reason: "ยกเลิก" } });
    assert.match(removed.text, /เอา Ready ออกจากรายการแล้ว/);
    assert.ok(ctx.cfZones.has("ready.com"), "the zone is never deleted");
    ctx.env.CENTER_CF_TOKEN = "wrong";
    assert.match((await ctx.req("POST", "/sites/new", { cookie: owner, form: { domain: "b.com", name: "B", slug: "bb", reason: "เปิดเว็บใหม่" } })).text, /ไม่รับ token/);
    delete ctx.env.CENTER_CF_TOKEN;
    assert.match((await ctx.req("GET", "/sites/new", { cookie: owner })).text, /ยังไม่ได้ตั้ง Cloudflare token/);
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Ops", email: "ops@phasakura.com", role: "OPERATOR" } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    const ops = await ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
    assert.equal((await ctx.req("GET", "/sites/new", { cookie: ops })).status, 403);
    assert.ok(!(await ctx.req("GET", "/", { cookie: ops })).text.includes('href="/sites/new"'));
  });

  it("once the site is in the registry the entry is done and leaves the list", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.db.exec(`INSERT INTO center_new_sites (slug, name, domain, zone_id, status, created_at, updated_at) VALUES ('phasakura', 'Phasakura', 'p.example', NULL, 'CREATING', '2026-01-01', '2026-01-01')`);
    const page = await ctx.req("GET", "/sites/new", { cookie: owner });
    assert.match(page.text, /Phasakura อยู่ในระบบแล้ว/);
    assert.equal(ctx.db.all("SELECT 1 FROM center_new_sites").length, 0);
  });
});

describe("Center: two-step sign-in and hardening (phase C9)", () => {
  const GROUP = `C${"a".repeat(32)}`;
  const withGroup = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.db.exec(`UPDATE center_settings SET line_group_id = '${GROUP}' WHERE id = 1`);

  it("a password alone opens nothing: the code is needed; a code works once; 5 wrong codes lock the account and end the session", async () => {
    const ctx = await setup();
    withGroup(ctx);
    await ctx.ownerSession();
    const enrolled = [...ctx.secrets.values()][0]!;
    const login = await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } });
    assert.equal(login.location, "/mfa");
    const cookie = login.cookie!;
    assert.equal((await ctx.req("GET", "/", { cookie })).location, "/mfa");
    assert.equal((await ctx.req("POST", "/sites/phasakura/sso", { cookie, form: { reason: "ดูระบบ" } })).status, 401);
    const mfa = await ctx.req("GET", "/mfa", { cookie });
    assert.match(mfa.text, /รหัส 6 หลักจากแอปยืนยันตัวตน/);
    assert.ok(!mfa.text.includes(enrolled.secret), "the key is never shown again");
    ctx.secrets.set(cookie, enrolled);
    const good = await ctx.codeFor(cookie);
    const ok = await ctx.req("POST", "/mfa", { cookie, form: { code: good } });
    assert.equal(ok.location, "/");
    assert.equal((await ctx.req("GET", "/", { cookie })).status, 200);
    // The same code again (another session) is refused: no replay.
    const second = (await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } })).cookie!;
    assert.equal((await ctx.req("POST", "/mfa", { cookie: second, form: { code: good } })).status, 422);
    for (let i = 0; i < 3; i++) assert.equal((await ctx.req("POST", "/mfa", { cookie: second, form: { code: "000000" } })).status, 422);
    const locked = await ctx.req("POST", "/mfa", { cookie: second, form: { code: "111111" } });
    assert.equal(locked.location, "/login", "fifth wrong code: locked and signed out");
    assert.equal((await ctx.req("GET", "/", { cookie })).status, 303, "every session of that person ended");
    assert.equal(ctx.audits("LOGIN_LOCKED").length, 1);
    assert.ok(ctx.pushes.some((p) => p.to === GROUP && /ถูกล็อก 15 นาที — ใส่รหัส 2 ขั้นผิด/.test(p.text)), "security alert in LINE");
  });

  it("recovery codes: each works once; using one is announced; running low sends you to your account page", async () => {
    const ctx = await setup();
    await ctx.ownerSession();
    const { codes } = [...ctx.secrets.values()][0]!;
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    const signIn = async () => (await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } })).cookie!;
    const c1 = await signIn();
    const used = await ctx.req("POST", "/mfa", { cookie: c1, form: { code: codes[0]!.toUpperCase().replace("-", " ") } });
    assert.equal(used.location, "/");
    const c2 = await signIn();
    assert.equal((await ctx.req("POST", "/mfa", { cookie: c2, form: { code: codes[0]! } })).status, 422, "used once only");
    for (let i = 1; i <= 6; i++) {
      const c = await signIn();
      const r = await ctx.req("POST", "/mfa", { cookie: c, form: { code: codes[i]! } });
      assert.equal(r.location, i >= 6 ? "/account" : "/", `code ${i}`);
    }
    const account = await ctx.req("GET", "/account", { cookie: c1 });
    assert.match(account.text, /ยังไม่ได้ใช้: 3 รหัส — ควรสร้างชุดใหม่/);
    assert.equal(ctx.audits("MFA_RECOVERY_USED").length, 7);
    const renewed = await ctx.req("POST", "/account/recovery-codes", { cookie: c1, form: {} });
    assert.equal(renewed.status, 200);
    assert.equal((renewed.text.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!.trim().split("\n")).length, 10);
    const c3 = await signIn();
    assert.equal((await ctx.req("POST", "/mfa", { cookie: c3, form: { code: codes[8]! } })).status, 422, "the old set is gone");
  });

  it("step-up: sensitive actions want the code from the last 15 minutes, then the page to retry", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.advance(10 * 60_000);
    await ctx.req("GET", "/", { cookie: owner }); // keeps the session alive (idle limit is 1 hour)
    ctx.advance(6 * 60_000);
    const asked = await ctx.req("POST", "/releases", { cookie: owner, form: { site: "all", reason: "ปล่อยของใหม่" } });
    assert.equal(asked.status, 403);
    assert.match(asked.text, /ยืนยันรหัส 2 ขั้นอีกครั้ง/);
    assert.match(asked.text, /action="\/mfa\?next=%2Freleases"/);
    assert.equal(ctx.dispatches.length, 0, "nothing was done");
    assert.equal((await ctx.req("GET", "/sites/phasakura", { cookie: owner })).status, 200, "reading needs no step-up");
    const back = await ctx.req("POST", "/mfa?next=%2Freleases", { cookie: owner, form: { code: await ctx.codeFor(owner) } });
    assert.equal(back.location, "/releases");
    assert.equal((await ctx.req("POST", "/releases", { cookie: owner, form: { site: "all", reason: "ปล่อยของใหม่" } })).status, 200);
    assert.equal(ctx.dispatches.length, 1);
    assert.equal((await ctx.req("POST", "/mfa?next=https%3A%2F%2Fevil.example", { cookie: owner, form: { code: await ctx.codeFor(owner) } })).location, "/", "never to another origin");
  });

  it("the owner resets someone's two-step (phone lost): their sessions end, they set it up again; announced; not for yourself", async () => {
    const ctx = await setup();
    withGroup(ctx);
    const owner = await ctx.ownerSession();
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Ops", email: "ops@phasakura.com", role: "OPERATOR" } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1]!;
    const ops = await ctx.enroll((await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } })).cookie!);
    const opsId = ctx.db.all<{ id: string }>("SELECT id FROM center_users WHERE email = 'ops@phasakura.com'")[0]!.id;
    const users = await ctx.req("GET", "/users", { cookie: owner });
    assert.match(users.text, /2 ขั้น: เปิดแล้ว/);
    assert.equal((await ctx.req("POST", "/users/u_00000000000000aa/mfa-reset", { cookie: owner, form: { reason: "ทดสอบ" } })).status, 422);
    assert.equal((await ctx.req("POST", `/users/${opsId}/mfa-reset`, { cookie: ops, form: { reason: "ทดสอบ" } })).status, 403);
    const reset = await ctx.req("POST", `/users/${opsId}/mfa-reset`, { cookie: owner, form: { reason: "มือถือหาย" } });
    assert.equal(reset.status, 200);
    assert.equal((await ctx.req("GET", "/", { cookie: ops })).status, 303, "signed out");
    const again = (await ctx.req("POST", "/login", { form: { email: "ops@phasakura.com", password: PASSWORD } })).cookie!;
    assert.match((await ctx.req("GET", "/mfa", { cookie: again })).text, /ตั้งค่ายืนยันตัวตน 2 ขั้น/);
    assert.ok(ctx.pushes.some((p) => /รีเซ็ตยืนยันตัวตน 2 ขั้นของ ops@phasakura\.com — เหตุผล: มือถือหาย/.test(p.text)));
    // A new platform owner is announced too.
    await ctx.req("POST", "/users", { cookie: owner, form: { name: "Owner 2", email: "owner2@phasakura.com", role: "PLATFORM_OWNER" } });
    assert.ok(ctx.pushes.some((p) => /เพิ่มเจ้าของแพลตฟอร์มคนใหม่: owner2@phasakura\.com/.test(p.text)));
  });

  it("one IP guessing across accounts is turned away after 20 failures in 15 minutes (announced once); others are not", async () => {
    const ctx = await setup();
    withGroup(ctx);
    await ctx.ownerSession();
    for (let i = 0; i < IP_MAX_FAILURES; i++) {
      await ctx.req("POST", "/login", { form: { email: `guess${i}@phasakura.com`, password: "wrong password!!" } });
    }
    const blocked = await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } });
    assert.equal(blocked.cookie, null);
    assert.match(blocked.text, /หลายครั้งเกินไป/);
    const elsewhere = await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD }, headers: { "CF-Connecting-IP": "198.51.100.99" } });
    assert.equal(elsewhere.location, "/mfa");
    assert.equal(ctx.audits("LOGIN_THROTTLED").length, 1);
    assert.equal(ctx.pushes.filter((p) => /หยุดรับจาก IP นี้ชั่วคราว/.test(p.text)).length, 1);
    ctx.advance(IP_WINDOW_MS + 1000);
    assert.equal((await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } })).location, "/mfa");
  });

  it("backup_stale: a site with no fresh backup is announced (after 36 h of watching); a backup clears it", async () => {
    const ctx = await setup();
    withGroup(ctx);
    const settings = ctx.db.all<{ alert_types: string }>("SELECT alert_types FROM center_settings")[0]!;
    assert.deepEqual(JSON.parse(settings.alert_types).slice(-4), ["backup_stale", "security", "topups", "domains"], "new types start switched on");
    await ctx.check();
    await ctx.check();
    assert.ok(!ctx.pushes.some((p) => /สำรองข้อมูล/.test(p.text)), "a newly watched site with no backup yet is fine");
    ctx.advance(37 * 3_600_000);
    await ctx.check();
    const r = await ctx.check();
    assert.deepEqual(r.events.filter((e) => e.type === "backup_stale").map((e) => e.event), ["OPENED"]);
    assert.match(ctx.pushes.at(-1)!.text, /Phasakura — ไม่มีไฟล์สำรองข้อมูลใหม่: ยังไม่มีไฟล์สำรองเลย/);
    await ctx.site.app.scheduled(ctx.site.env, Date.parse("2026-01-01T20:17:00Z")); // any day at 20:17 UTC: the daily backup
    const cleared = await ctx.check();
    assert.deepEqual(cleared.events.filter((e) => e.type === "backup_stale").map((e) => e.event), ["RESOLVED"]);
  });

  it("a site watched for days before backups existed is not flagged at once: the 36 h count from the first readable list", async () => {
    const ctx = await setup();
    // Days of health checks from before the backup code (no backup_state recorded).
    ctx.db.exec(`INSERT INTO center_site_checks (site, checked_at, http_status, problems) VALUES ('phasakura', '2026-01-01T00:00:00Z', 200, '[]')`);
    await ctx.check();
    const r = await ctx.check();
    assert.ok(!r.events.some((e) => e.type === "backup_stale"));
    assert.deepEqual(ctx.db.all<{ backup_state: string | null }>("SELECT backup_state FROM center_site_checks ORDER BY checked_at DESC LIMIT 1").map((x) => x.backup_state), ["empty"]);
  });

  it("backupState: unknown when the list cannot be read; stale after 36 h", () => {
    const now = new Date("2026-10-20T12:00:00Z");
    assert.deepEqual(backupState({ status: 0 }, now, null), { known: false });
    assert.deepEqual(backupState({ status: 404 }, now, "2026-01-01T00:00:00Z"), { known: false });
    assert.deepEqual(backupState({ status: 200, data: { items: [{ createdAt: "2026-10-19T20:17:00Z" }] } }, now, null), { known: true, state: "ok" });
    assert.deepEqual(backupState({ status: 200, data: { items: [] } }, now, "2026-10-19T12:00:00Z"), { known: true, state: "empty" }, "readable for 24 h only");
    assert.equal(backupState({ status: 200, data: { items: [] } }, now, "2026-10-18T12:00:00Z").state, "stale");
    assert.match(backupState({ status: 200, data: { items: [{ createdAt: "2026-10-18T20:17:00Z" }] } }, now, null).detail!, /40 ชม\./);
  });
});

async function fetchWebhook(ctx: Awaited<ReturnType<typeof setup>>, body: string, signature: string | null) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signature !== null) headers["x-line-signature"] = signature;
  return ctx.req("POST", "/line/webhook", { headers: { ...headers, Origin: "", "Sec-Fetch-Site": "" }, raw: body });
}

describe("Center setup: break-glass two-step reset (phase C9)", () => {
  it("clears only a PLATFORM_OWNER's two-step, ends their sessions, writes the audit row", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const { mfaResetSql } = await import("../../scripts/center-setup.ts");
    assert.throws(() => mfaResetSql("not an email", new Date()));
    ctx.db.exec(mfaResetSql("Owner@Phasakura.com", new Date()));
    assert.equal((await ctx.req("GET", "/", { cookie: owner })).status, 303);
    const row = ctx.db.all<{ totp_secret: string | null }>("SELECT totp_secret FROM center_users")[0]!;
    assert.equal(row.totp_secret, null);
    assert.equal(ctx.db.all("SELECT 1 FROM center_recovery_codes").length, 0);
    assert.equal(ctx.audits("MFA_RESET").length, 1);
    const c = (await ctx.req("POST", "/login", { form: { email: "owner@phasakura.com", password: PASSWORD } })).cookie!;
    assert.match((await ctx.req("GET", "/mfa", { cookie: c })).text, /ตั้งค่ายืนยันตัวตน 2 ขั้น/);
    ctx.db.exec(mfaResetSql("nobody@phasakura.com", new Date()));
    assert.equal(ctx.audits("MFA_RESET").length, 1, "an unknown e-mail changes nothing");
  });
});

describe("Center: features only a SUPER_ADMIN switches (site plan, credits)", () => {
  it("the site page shows them; owner / operator switch them with a reason; refusals are explained; audited on both sides", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/sites/phasakura", { cookie: owner });
    assert.equal(page.status, 200);
    assert.match(page.text, /ฟังก์ชันที่ Super Admin เปิด \/ ปิด/);
    assert.match(page.text, /แผนผังที่พัก<\/strong> — <span class="muted">ปิดอยู่/);
    // The switches moved to Credits → "ฟีเจอร์": the site page shows the state and links there.
    assert.ok(!page.text.includes('name="landscape" value="on"'));
    assert.ok(!page.text.includes('action="/sites/phasakura/channels"'));
    assert.match(page.text, /href="\/settings\/features">เปิด \/ ปิดที่ ตั้งค่า → ฟีเจอร์/);
    assert.match(page.text, /ยังไม่มีบัญชีรับเงินเติมเครดิต — ตั้งค่ากลางในเมนู &quot;เครดิต&quot; ก่อน/);

    assert.equal((await ctx.req("POST", "/sites/phasakura/features", { cookie: owner, form: { landscape: "on", reason: "" } })).text.includes("กรุณาระบุเหตุผล"), true);
    const on = await ctx.req("POST", "/sites/phasakura/features", { cookie: owner, form: { landscape: "on", reason: "เจ้าของเว็บขอใช้แผนผัง" } });
    assert.equal(on.status, 200, on.text.slice(0, 300));
    assert.match(on.text, /เปิดแผนผังที่พักของ Phasakura/);
    assert.match(on.text, /แผนผังที่พัก<\/strong> — <span class="ok">เปิดอยู่/);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT enabled AS e FROM landscape_settings")!.e, 1);
    assert.equal(ctx.site.audits("LANDSCAPE_ON").length, 1);
    assert.deepEqual([ctx.audits("FEATURE_LANDSCAPE_ON")[0]!.site, ctx.audits("FEATURE_LANDSCAPE_ON")[0]!.reason], ["phasakura", "เจ้าของเว็บขอใช้แผนผัง"]);

    const credits = await ctx.req("POST", "/sites/phasakura/features", { cookie: owner, form: { credits: "on", reason: "เริ่มเก็บค่าธรรมเนียม" } });
    assert.match(credits.text, /ยังไม่มีบัญชีรับเงินเติมเครดิต/);
    ctx.site.db.run("UPDATE credit_settings SET account_number = '111-2-33333-4', bank_name = 'Kasikorn' WHERE id = 1");
    const ok = await ctx.req("POST", "/sites/phasakura/features", { cookie: owner, form: { credits: "on", reason: "เริ่มเก็บค่าธรรมเนียม" } });
    assert.match(ok.text, /เปิดระบบเครดิตของ Phasakura/);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT enabled AS e FROM credit_settings")!.e, 1);
    assert.equal((await ctx.req("POST", "/sites/phasakura/features", { cookie: owner, form: { spaceship: "on", reason: "xxx" } })).status, 422);
  });
});

describe("Center: the runtime's fetch is never called as a method", () => {
  it("CloudflareZones and the GitHub calls work with the global fetch (Workers: Illegal invocation)", async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    // Like Workers: the global fetch throws when `this` is some other object.
    globalThis.fetch = function (this: unknown, input: RequestInfo | URL) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference");
      calls.push(String(input));
      return Promise.resolve(Response.json({ success: true, result: [], workflow_runs: [] }));
    } as typeof fetch;
    try {
      const { CloudflareZones } = await import("../../src/center/cloudflare.ts");
      const { listReleaseRuns } = await import("../../src/center/releases.ts");
      const env = { CENTER_CF_TOKEN: "t", GITHUB_TOKEN: "g", GITHUB_REPO: "o/r" } as unknown as CenterEnv;
      const found = await new CloudflareZones(env).findZone("example.com");
      assert.deepEqual(found, { ok: true, value: null });
      await listReleaseRuns(env);
      assert.ok(calls.some((u) => u.startsWith("https://api.cloudflare.com/")), calls.join());
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("Center: credit settings for every site (Center migration 0006 / site 0060)", () => {
  const FORM = {
    fee_per_unit: "25", low_threshold: "400", approval_mode: "MANUAL", standard_min: "300", premium_min: "1000",
    bank_name: "Kasikorn", account_name: "Platform Owner", account_number: "111-2-33333-4", promptpay_number: "", qr_receiver: "",
    notify_email: "owner@platform.test", alert_time_1: "09:00", alert_time_2: "17:00", reason: "ตั้งค่ากลางครั้งแรก",
  };
  const multipart = (fields: Record<string, string>, qr?: Uint8Array<ArrayBuffer>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    if (qr) f.set("qr", new Blob([qr], { type: "image/png" }), "qr.png");
    return f;
  };

  it("the owner saves once and every site gets it (QR included); the site's page is read-only; everyone else only reads", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const first = await ctx.req("GET", "/credits?tab=shared", { cookie: owner });
    assert.equal(first.status, 200, first.text.slice(0, 300));
    assert.match(first.text, /ยังไม่มีค่ากลาง/);
    assert.match((await ctx.req("GET", "/credits", { cookie: owner })).text, /Phasakura/);

    const bad = await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart({ ...FORM, reason: "" }) });
    assert.equal(bad.status, 422);
    assert.match(bad.text, /กรุณาระบุเหตุผล/);
    const notImage = await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart(FORM, new TextEncoder().encode("not a picture")) });
    assert.match(notImage.text, /รูป QR ต้องเป็น PNG/);
    assert.equal(ctx.site.db.get<{ m: number }>("SELECT center_managed AS m FROM credit_settings")!.m, 0, "nothing sent on an error");

    const saved = await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart(FORM, pngBytes(64, 64)) });
    assert.equal(saved.status, 200, saved.text.slice(0, 500));
    assert.match(saved.text, /บันทึกและส่งให้ 1 เว็บแล้ว/);
    assert.match(saved.text, /ตรงกับค่ากลาง/);
    const site = ctx.site.db.get<{ m: number; fee: number; qr: string | null }>("SELECT center_managed AS m, fee_per_unit AS fee, qr_asset_id AS qr FROM credit_settings")!;
    assert.deepEqual([site.m, site.fee, site.qr !== null], [1, 25, true]);
    assert.equal(ctx.site.audits("CENTER_CREDIT_SETTINGS").length, 1);
    assert.equal(ctx.audits("CREDIT_SETTINGS_SAVED")[0]!.reason, "ตั้งค่ากลางครั้งแรก");
    assert.equal(ctx.audits("CREDIT_SYNC").length, 1);
    const qr = await ctx.req("GET", "/credits/qr", { cookie: owner });
    assert.equal(qr.headers.get("Content-Type"), "image/png");

    // Saving again without a new file keeps the QR; the site does not store it twice.
    await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart({ ...FORM, fee_per_unit: "30", reason: "ปรับค่าธรรมเนียม" }) });
    assert.equal(ctx.site.db.get<{ fee: number }>("SELECT fee_per_unit AS fee FROM credit_settings")!.fee, 30);
    assert.equal(ctx.site.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM media_assets WHERE purpose = 'PAYMENT_QR'")!.n, 1);

    // An OPERATOR reads the page but cannot change or send.
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Ops", email: "ops@phasakura.com", role: "OPERATOR" } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1];
    const set = await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    const ops = await ctx.enroll(set.cookie!);
    for (const tab of ["balance", "shared"]) {
      const read = await ctx.req("GET", `/credits?tab=${tab}`, { cookie: ops });
      assert.equal(read.status, 200);
      assert.ok(!read.text.includes('action="/credits/sync"'), "no send button");
    }
    assert.equal((await ctx.req("POST", "/credits", { cookie: ops, multipart: multipart(FORM) })).status, 403);
    assert.equal((await ctx.req("POST", "/credits/sync", { cookie: ops, form: { site: "all" } })).status, 403);
  });

  it("a site that cannot be reached is marked FAILED and sent again by the 5-minute check", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.setSiteDown(true);
    const saved = await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart(FORM) });
    assert.equal(saved.status, 422);
    assert.match(saved.text, /ไม่สำเร็จ: Phasakura/);
    assert.equal(ctx.db.get<{ s: string }>("SELECT status AS s FROM center_credit_sync WHERE site = 'phasakura'")!.s, "FAILED");
    assert.equal(await retryCredit(ctx.env, () => new Date(ctx.site.now)), 0, "still down");
    assert.equal(ctx.db.get<{ a: number }>("SELECT attempts AS a FROM center_credit_sync")!.a, 2);
    ctx.setSiteDown(false);
    assert.equal(await retryCredit(ctx.env, () => new Date(ctx.site.now)), 1);
    assert.equal(ctx.db.get<{ s: string }>("SELECT status AS s FROM center_credit_sync")!.s, "OK");
    assert.equal(ctx.site.db.get<{ m: number }>("SELECT center_managed AS m FROM credit_settings")!.m, 1);
    assert.equal(await retryCredit(ctx.env, () => new Date(ctx.site.now)), 0, "nothing left to send");
  });

  it("import: a site's own settings become Center's set (saved, not sent)", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    ctx.site.db.run("UPDATE credit_settings SET fee_per_unit = 35, account_number = '222-3-44444-5', bank_name = 'SCB' WHERE id = 1");
    const res = await ctx.req("POST", "/credits/import", { cookie: owner, form: { site: "phasakura" } });
    assert.equal(res.status, 200, res.text.slice(0, 400));
    assert.match(res.text, /นำค่าจาก Phasakura มาเป็นค่ากลางแล้ว/);
    assert.match(res.text, /value="35"/);
    assert.match(res.text, /ยังไม่ได้รับค่าล่าสุด/);
    assert.equal(ctx.site.db.get<{ m: number }>("SELECT center_managed AS m FROM credit_settings")!.m, 0, "not sent yet");
    const sent = await ctx.req("POST", "/credits/sync", { cookie: owner, form: { site: "all" } });
    assert.match(sent.text, /ตรงกับค่ากลาง/);
    assert.equal((await ctx.req("POST", "/credits/import", { cookie: owner, form: { site: "nope" } })).status, 404);
  });
});

describe("Center: top-up requests of every site (central credits, stage 3)", () => {
  const GROUP = `C${"b".repeat(32)}`;
  async function withRequests() {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const token = await ctx.site.login("owner@site.test");
    const s = await ctx.site.api("PUT", "/api/admin/credit-admin/settings", { token, body: {
      enabled: true, feePerUnit: 20, lowThreshold: 500, approvalMode: "MANUAL", standardMin: 300, premiumMin: 1000, bankName: "Kasikorn",
      accountName: "Platform Owner", accountNumber: "111-2-33333-4", promptpayNumber: null, qrAssetId: null, notifyEmail: null, alertTime1: "09:00", alertTime2: "17:00",
    } });
    assert.equal(s.status, 200, JSON.stringify(s.error));
    const send = async (n: number, amount: number) => {
      const r = await ctx.site.multipart<{ topup: { id: string } }>(token, "/api/admin/credits/topups",
        [["plan", "STANDARD"], ["amount", String(amount)], ["file", { bytes: pngBytes(600 + n, 800 + n), name: `t${n}.png`, type: "image/png" }]]);
      assert.equal(r.status, 201, JSON.stringify(r.error));
      return ctx.site.db.get<{ id: string }>("SELECT id FROM credit_topups ORDER BY created_at DESC, rowid DESC LIMIT 1")!.id;
    };
    return { ctx, owner, send };
  }

  it("new requests are announced once in the LINE group; the page lists them; owner approves / rejects with a reason", async () => {
    const { ctx, owner, send } = await withRequests();
    ctx.db.exec(`UPDATE center_settings SET line_group_id = '${GROUP}' WHERE id = 1`);
    const a = await send(1, 500);
    const clock = () => new Date(ctx.site.now);
    assert.equal(await announceTopups(ctx.env, { clock, lineFetch: ctx.lineFetch }), 1);
    assert.equal(await announceTopups(ctx.env, { clock, lineFetch: ctx.lineFetch }), 0, "each request once");
    assert.equal(ctx.pushes.length, 1);
    const b = await send(2, 700);

    const page = await ctx.req("GET", "/topups", { cookie: owner });
    assert.equal(page.status, 200, page.text.slice(0, 300));
    assert.match(page.text, /รอตรวจ \(2\)/);
    assert.match(page.text, new RegExp(`/topups/phasakura/${a}/slip`));
    assert.match(page.text, /คำขอเติมเครดิต/);

    const slip = await ctx.req("GET", `/topups/phasakura/${a}/slip`, { cookie: owner });
    assert.equal(slip.status, 200);
    assert.equal(slip.headers.get("Content-Type"), "image/png");
    assert.equal(ctx.audits("TOPUP_SLIP_VIEWED").length, 1);
    assert.equal(ctx.site.audits("VIEW_TOPUP_SLIP")[0]!.user_id, "center_u_00000000000000aa");

    const noReason = await ctx.req("POST", `/topups/phasakura/${a}/approve`, { cookie: owner, form: { amount: "500", plan: "STANDARD", reason: "" } });
    assert.match(noReason.text, /กรุณาระบุเหตุผล/);
    const badAmount = await ctx.req("POST", `/topups/phasakura/${a}/approve`, { cookie: owner, form: { amount: "0", plan: "STANDARD", reason: "ตรวจแล้ว" } });
    assert.match(badAmount.text, /จำนวนเครดิต/);
    const ok = await ctx.req("POST", `/topups/phasakura/${a}/approve`, { cookie: owner, form: { amount: "500", plan: "STANDARD", reason: "ตรวจยอดเข้าบัญชีแล้ว" } });
    assert.equal(ok.status, 200, ok.text.slice(0, 300));
    assert.match(ok.text, /อนุมัติแล้ว — Phasakura ได้ 500 เครดิต/);
    assert.equal(ctx.site.db.get<{ b: number }>("SELECT balance AS b FROM credit_account WHERE id = 1")!.b, 500);
    assert.equal(ctx.audits("TOPUP_APPROVED")[0]!.reason, "ตรวจยอดเข้าบัญชีแล้ว");
    const again = await ctx.req("POST", `/topups/phasakura/${a}/approve`, { cookie: owner, form: { amount: "500", plan: "STANDARD", reason: "ซ้ำ" } });
    assert.match(again.text, /ถูกตัดสินไปแล้ว/);

    const no = await ctx.req("POST", `/topups/phasakura/${b}/reject`, { cookie: owner, form: { reason: "ไม่พบยอดเข้าบัญชี" } });
    assert.match(no.text, /ไม่อนุมัติคำขอของ Phasakura แล้ว/);
    assert.match(no.text, /ไม่มีคำขอที่รอตรวจ/);
    assert.match(no.text, /ไม่พบยอดเข้าบัญชี/);
    assert.equal(ctx.site.db.get<{ r: string }>("SELECT reject_reason AS r FROM credit_topups WHERE id = ?", b)!.r, "ไม่พบยอดเข้าบัญชี");
  });

  it("LINE: one message for the round's new requests, when the notice is on", async () => {
    const { ctx, send } = await withRequests();
    ctx.db.exec(`UPDATE center_settings SET line_group_id = '${GROUP}' WHERE id = 1`);
    await send(1, 500);
    await send(2, 900);
    const clock = () => new Date(ctx.site.now);
    assert.equal(await announceTopups(ctx.env, { clock, lineFetch: ctx.lineFetch }), 2);
    assert.equal(ctx.pushes.length, 1);
    assert.equal(ctx.pushes[0]!.to, GROUP);
    assert.match(ctx.pushes[0]!.text, /คำขอเติมเครดิตใหม่/);
    assert.match(ctx.pushes[0]!.text, /Phasakura — 500 บาท \(Standard\)/);
    assert.match(ctx.pushes[0]!.text, /900 บาท/);
    assert.match(ctx.pushes[0]!.text, /center\.test\/topups/);
    ctx.db.exec(`UPDATE center_settings SET alert_types = '["site_down"]' WHERE id = 1`);
    await send(3, 400);
    assert.equal(await announceTopups(ctx.env, { clock, lineFetch: ctx.lineFetch }), 1);
    assert.equal(ctx.pushes.length, 1, "switched off: remembered, not sent");
    assert.equal(ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM center_topup_seen WHERE delivery = 'OFF'")!.n, 1);
  });

  it("SUPPORT_READONLY reads the list but cannot see slips or decide", async () => {
    const { ctx, owner, send } = await withRequests();
    const a = await send(1, 500);
    const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: "Help", email: "help@phasakura.com", role: "SUPPORT_READONLY" } });
    const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1];
    const set = await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
    const help = await ctx.enroll(set.cookie!);
    const page = await ctx.req("GET", "/topups", { cookie: help });
    assert.equal(page.status, 200);
    assert.match(page.text, /ดูได้อย่างเดียว/);
    assert.ok(!page.text.includes(`/topups/phasakura/${a}/slip`));
    assert.equal((await ctx.req("GET", `/topups/phasakura/${a}/slip`, { cookie: help })).status, 403);
    assert.equal((await ctx.req("POST", `/topups/phasakura/${a}/approve`, { cookie: help, form: { amount: "1", plan: "STANDARD", reason: "xxx" } })).status, 403);
  });
});

type CenterTest = Awaited<ReturnType<typeof setup>>;
type Sw = Partial<Record<"c" | "t" | "m" | "l" | "i" | "x", 0 | 1>>;
/** The "ฟีเจอร์" form of the one test site: what each switch was (`was`, default off) and what is ticked now. */
function fields(now: Sw, was: Sw = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ["c", "t", "m", "l", "i", "x"] as const) {
    const w = was[f] ?? 0;
    out[`${f}.phasakura.was`] = String(w);
    if ((now[f] ?? w) === 1) out[`${f}.phasakura`] = "1";
  }
  return out;
}
function features(ctx: CenterTest, cookie: string, now: Sw, reason: string, was: Sw = {}) {
  return ctx.req("POST", "/credits/features", { cookie, form: { ...fields(now, was), reason } });
}
async function addUser(ctx: CenterTest, owner: string, email: string, role: string): Promise<string> {
  const res = await ctx.req("POST", "/users", { cookie: owner, form: { name: role, email, role } });
  const token = res.text.match(/\/setup\?token=([A-Za-z0-9_-]{43})/)![1];
  const set = await ctx.req("POST", `/setup?token=${token}`, { form: { password: PASSWORD, confirm: PASSWORD } });
  return ctx.enroll(set.cookie!);
}

describe("Center: ฟีเจอร์ lives under ตั้งค่า", () => {
  it("every role reaches it from the menu; the LINE tab stays the owner's; old addresses lead there", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addUser(ctx, owner, "ops@phasakura.com", "OPERATOR");
    const help = await addUser(ctx, owner, "help@phasakura.com", "SUPPORT_READONLY");

    const mine = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.equal(mine.status, 200);
    assert.match(mine.text, /<a href="\/settings\/features" aria-current="page">ฟีเจอร์<\/a><a href="\/settings">แจ้งเตือน LINE<\/a>/);
    assert.match(mine.text, /<form method="post" action="\/settings\/features">/);
    assert.match((await ctx.req("GET", "/settings", { cookie: owner })).text, /<a href="\/settings" aria-current="page">แจ้งเตือน LINE/);

    const credits = await ctx.req("GET", "/credits", { cookie: owner });
    assert.ok(!credits.text.includes("?tab=features"), "no ฟีเจอร์ tab on Credits any more");
    assert.match(credits.text, /href="\/settings\/features">ตั้งค่า → ฟีเจอร์/);
    const old = await ctx.req("GET", "/credits?tab=features", { cookie: owner });
    assert.equal(old.status, 303);
    assert.equal(old.headers.get("location"), "/settings/features");

    for (const cookie of [ops, help]) {
      const p = await ctx.req("GET", "/settings/features", { cookie });
      assert.equal(p.status, 200);
      assert.match(p.text, /<a href="\/settings" aria-current="page">ตั้งค่า<\/a>/, "ตั้งค่า in everyone's menu");
      assert.ok(!p.text.includes("แจ้งเตือน LINE"), "the LINE tab is the owner's");
      const line = await ctx.req("GET", "/settings", { cookie });
      assert.equal(line.status, 303);
      assert.equal(line.headers.get("location"), "/settings/features");
      assert.equal((await ctx.req("POST", "/settings", { cookie, form: { line_group_id: "" } })).status, 403);
    }
    assert.ok(!(await ctx.req("GET", "/settings/features", { cookie: help })).text.includes('action="/settings/features"'), "read-only: no form");
    assert.equal((await ctx.req("POST", "/settings/features", { cookie: help, form: { reason: "xxx" } })).status, 403);
  });
});

describe("Center: site plan, iCal and Channex switched from the ฟีเจอร์ tab", () => {
  it("shows each site's state, switches them with one reason, audits both sides; Channex needs its key", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const tab = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.equal(tab.status, 200);
    assert.match(tab.text, /แผนผังที่พัก<br>/);
    assert.match(tab.text, /name="l\.phasakura" value="1" data-was="0">/);
    assert.match(tab.text, /name="i\.phasakura" value="1" data-was="0">/);
    assert.match(tab.text, /name="x\.phasakura" value="1" data-was="0" disabled/, "no CHANNEX_API_KEY: cannot switch on");
    assert.match(tab.text, /ยังไม่ได้ตั้ง CHANNEX_API_KEY/);
    assert.match(tab.text, /name="bulk" value="l:on"/);

    const on = await features(ctx, owner, { l: 1, i: 1 }, "เจ้าของเว็บขอใช้แผนผังและ iCal");
    assert.equal(on.status, 200, on.text.slice(0, 300));
    assert.match(on.text, /สำเร็จ 2 รายการ/);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT enabled AS e FROM landscape_settings")!.e, 1);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT ical_enabled AS e FROM channel_settings")!.e, 1);
    assert.equal(ctx.audits("FEATURE_LANDSCAPE_ON").at(-1)!.reason, "เจ้าของเว็บขอใช้แผนผังและ iCal");
    assert.equal(ctx.audits("CHANNEL_ICAL_ON").length, 1);
    assert.match(on.text, /name="l\.phasakura" value="1" data-was="1" checked>/);

    // "ปิดทุกเว็บ" for the site plan only.
    const all = await ctx.req("POST", "/credits/features", { cookie: owner, form: { ...fields({}, { l: 1, i: 1 }), bulk: "l:off", reason: "ปิดแผนผังชั่วคราว" } });
    assert.match(all.text, /สำเร็จ 1 รายการ: ปิดแผนผังที่พักของ Phasakura/);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT enabled AS e FROM landscape_settings")!.e, 0);
    assert.equal(ctx.site.db.get<{ e: number }>("SELECT ical_enabled AS e FROM channel_settings")!.e, 1, "iCal untouched");

    // A forged Channex "on" without the key is refused by the site and said so.
    const x = await features(ctx, owner, { x: 1 }, "ลองเปิด Channex", { i: 1 });
    assert.match(x.text, /ไม่สำเร็จ: Phasakura ยังไม่ได้ตั้ง CHANNEX_API_KEY ใน Cloudflare/);
  });
});

describe("Center: credits switched on / off per site from the credits page", () => {
  const FORM = {
    fee_per_unit: "20", low_threshold: "500", approval_mode: "MANUAL", standard_min: "", premium_min: "",
    bank_name: "Kasikorn", account_name: "Platform Owner", account_number: "111-2-33333-4", promptpay_number: "", qr_receiver: "",
    notify_email: "", alert_time_1: "09:00", alert_time_2: "17:00", reason: "ตั้งค่ากลาง",
  };
  const multipart = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const enabled = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.site.db.get<{ e: number }>("SELECT enabled AS e FROM credit_settings")!.e;

  it("the features tab switches credits; a site without a payee gets the shared settings first; off again; reason required", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const before = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.match(before.text, /name="c\.phasakura" value="1" data-was="0" disabled/, "nothing to send yet");
    assert.match(before.text, /ยังไม่มีบัญชีรับเงินเติมเครดิต/);
    assert.match((await features(ctx, owner, { c: 1 }, "เริ่มเก็บค่าธรรมเนียม")).text, /ยังไม่มีบัญชีรับเงินเติมเครดิต/);
    assert.equal(enabled(ctx), 0);

    // Shared settings saved in Center while the site was down: the site has no payee yet.
    ctx.setSiteDown(true);
    await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart(FORM) });
    ctx.setSiteDown(false);
    const page = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.match(page.text, /เปิดแล้วจะส่งค่ากลางให้ก่อน/);
    assert.match(page.text, /name="c\.phasakura" value="1" data-was="0">/);

    assert.match((await features(ctx, owner, { c: 1 }, "")).text, /กรุณาระบุเหตุผล/);
    assert.match((await features(ctx, owner, {}, "ไม่มีอะไร")).text, /ยังไม่ได้เปลี่ยนสวิตช์ใด/);
    const on = await features(ctx, owner, { c: 1 }, "เริ่มเก็บค่าธรรมเนียม");
    assert.equal(on.status, 200, on.text.slice(0, 300));
    assert.match(on.text, /สำเร็จ 1 รายการ: เปิดระบบเครดิตของ Phasakura แล้ว \(ส่งค่ากลางให้ก่อนเปิด\)/);
    assert.match(on.text, /aria-current="page">ฟีเจอร์/);
    assert.equal(enabled(ctx), 1);
    assert.equal(ctx.site.db.get<{ m: number }>("SELECT center_managed AS m FROM credit_settings")!.m, 1);
    assert.equal(ctx.site.audits("CREDITS_ON")[0]!.user_id, "center_u_00000000000000aa");
    assert.deepEqual([ctx.audits("FEATURE_CREDITS_ON").at(-1)!.reason, ctx.audits("FEATURE_CREDITS_ON").at(-1)!.site], ["เริ่มเก็บค่าธรรมเนียม", "phasakura"]);
    assert.match(on.text, /name="c\.phasakura" value="1" data-was="1" checked>/);

    const off = await features(ctx, owner, { c: 0 }, "เจ้าของเว็บขอพัก", { c: 1 });
    assert.match(off.text, /ปิดระบบเครดิตของ Phasakura แล้ว/);
    assert.equal(enabled(ctx), 0);
    // A forged form.
    assert.equal((await ctx.req("POST", "/credits/features", { cookie: owner, form: { "c.phasakura.was": "2", reason: "xxx" } })).status, 422);
    assert.equal((await ctx.req("POST", "/credits/features", { cookie: owner, form: { bulk: "z:on", reason: "xxx" } })).status, 422);
    assert.equal((await ctx.req("POST", "/credits/features", { cookie: owner, form: { resend: "m.nope", reason: "xxx" } })).status, 422);
  });

  it("an OPERATOR switches a site that has a payee, but cannot send the shared settings; SUPPORT cannot switch", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addUser(ctx, owner, "ops@phasakura.com", "OPERATOR");
    const help = await addUser(ctx, owner, "help@phasakura.com", "SUPPORT_READONLY");
    ctx.setSiteDown(true);
    await ctx.req("POST", "/credits", { cookie: owner, multipart: multipart(FORM) });
    ctx.setSiteDown(false);
    const opsPage = await ctx.req("GET", "/settings/features", { cookie: ops });
    assert.match(opsPage.text, /ยังไม่มีบัญชีรับเงินเติมเครดิต/);
    assert.match(opsPage.text, /name="c\.phasakura" value="1" data-was="0" disabled/);
    assert.match((await features(ctx, ops, { c: 1 }, "เปิดให้ลูกค้า")).text, /ให้เจ้าของแพลตฟอร์มส่งค่ากลาง/);
    assert.equal(enabled(ctx), 0);

    await ctx.req("POST", "/credits/sync", { cookie: owner, form: { site: "all" } });
    const on = await features(ctx, ops, { c: 1 }, "เปิดให้ลูกค้า");
    assert.match(on.text, /เปิดระบบเครดิตของ Phasakura แล้ว/);
    assert.equal(enabled(ctx), 1);

    const read = await ctx.req("GET", "/settings/features", { cookie: help });
    assert.ok(!read.text.includes('action="/settings/features"'));
    assert.match(read.text, /ดูได้อย่างเดียว/);
    assert.equal((await features(ctx, help, { c: 0 }, "xxx", { c: 1 })).status, 403);
  });
});

describe("credits: Theme whatever the plan (site migration 0065)", () => {
  const unlocked = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.site.db.get<{ u: number }>("SELECT theme_unlocked AS u FROM credit_settings WHERE id = 1")!.u;

  it("the features tab shows Theme per site and opens / closes it with a reason, with others at once; SUPPORT only reads", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.match(page.text, /Theme<br>/);
    assert.match(page.text, /name="t\.phasakura"/);
    const on = await features(ctx, owner, { t: 1, m: 1 }, "ให้ Manager แก้ธีมได้");
    assert.match(on.text, /สำเร็จ 2 รายการ: เปิด Theme ให้ Phasakura · เลือก Phasakura ในจองหลายที่พัก \(มีผลเมื่อเปิดค่ากลาง\)/);
    assert.equal(unlocked(ctx), 1);
    assert.equal(ctx.site.audits("CENTER_THEME_UNLOCK").length, 1);
    assert.equal(ctx.audits("THEME_UNLOCK_ON").at(-1)!.reason, "ให้ Manager แก้ธีมได้");
    assert.match(on.text, /name="t\.phasakura" value="1" data-was="1" checked>/);
    const off = await features(ctx, owner, { t: 0 }, "กลับไปตามแพ็กเกจ", { t: 1, m: 1 });
    assert.match(off.text, /เลิกเปิด Theme ของ Phasakura/);
    assert.equal(unlocked(ctx), 0);
    // The column buttons: every site at once.
    const all = await ctx.req("POST", "/credits/features", { cookie: owner, form: { ...fields({}, { m: 1 }), bulk: "t:on", reason: "เปิดทุกเว็บ" } });
    assert.match(all.text, /สำเร็จ 1 รายการ: เปิด Theme ให้ Phasakura/);
    assert.equal(unlocked(ctx), 1);

    const help = await addUser(ctx, owner, "help@phasakura.com", "SUPPORT_READONLY");
    assert.ok(!(await ctx.req("GET", "/settings/features", { cookie: help })).text.includes('action="/settings/features"'));
    assert.equal((await features(ctx, help, { t: 0 }, "xxx", { t: 1 })).status, 403);
  });
});

describe("credits: one app fee per booking with several stays (Center migration 0008)", () => {
  const flat = (ctx: Awaited<ReturnType<typeof setup>>) =>
    ({ ...ctx.site.db.get<{ on: number; fee: number }>("SELECT multi_stay_flat AS [on], multi_stay_fee AS fee FROM credit_settings WHERE id = 1")! });

  it("the owner sets the switch and amount; sites are chosen in the table; each site gets both switches combined", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const page = await ctx.req("GET", "/credits?tab=shared", { cookie: owner });
    assert.match(page.text, /จองหลายที่พัก คิดเครดิตครั้งเดียว/);
    assert.match((await ctx.req("GET", "/settings/features", { cookie: owner })).text, /ค่ากลางปิดอยู่ — เปิดที่ เครดิต → ค่ากลาง/);

    // Chosen while the centre-wide switch is off: sent as off.
    const chosen = await features(ctx, owner, { m: 1 }, "ลูกค้าจองหลายหลัง");
    assert.match(chosen.text, /เลือก Phasakura ในจองหลายที่พัก \(มีผลเมื่อเปิดค่ากลาง\)/);
    assert.deepEqual(flat(ctx), { on: 0, fee: 20 });

    assert.match((await ctx.req("POST", "/credits/multi-stay", { cookie: owner, form: { enabled: "1", fee: "0", reason: "เปิดใช้" } })).text, /ต้องเป็นจำนวนเต็ม/);
    assert.match((await ctx.req("POST", "/credits/multi-stay", { cookie: owner, form: { enabled: "1", fee: "20", reason: "" } })).text, /กรุณาระบุเหตุผล/);
    const on = await ctx.req("POST", "/credits/multi-stay", { cookie: owner, form: { enabled: "1", fee: "25", reason: "เปิดใช้ทุกเว็บที่เลือก" } });
    assert.match(on.text, /เปิดการคิดเครดิตครั้งเดียวต่อการจอง \(25 บาท\) · ส่งให้ 1 เว็บแล้ว/);
    assert.deepEqual(flat(ctx), { on: 1, fee: 25 });
    assert.equal(ctx.site.audits("CENTER_CREDIT_MULTI_STAY").length, 2);
    assert.equal(ctx.audits("MULTI_STAY_SETTINGS").at(-1)!.reason, "เปิดใช้ทุกเว็บที่เลือก");

    // The site reports something else (changed meanwhile): the table offers a re-send.
    ctx.site.db.run("UPDATE credit_settings SET multi_stay_flat = 0 WHERE id = 1");
    const differs = await ctx.req("GET", "/settings/features", { cookie: owner });
    assert.match(differs.text, /เว็บรายงาน: ปิด/);
    assert.match(differs.text, /name="resend" value="m\.phasakura"/);
    const again = await ctx.req("POST", "/credits/features", { cookie: owner, form: { ...fields({}, { m: 1 }), resend: "m.phasakura", reason: "ส่งให้ตรงกัน" } });
    assert.match(again.text, /ส่งจองหลายที่พักให้ Phasakura อีกครั้ง/);
    assert.deepEqual(flat(ctx), { on: 1, fee: 25 });

    const off = await features(ctx, owner, { m: 0 }, "เว็บนี้ไม่ใช้", { m: 1 });
    assert.match(off.text, /เลิกเลือก Phasakura/);
    assert.deepEqual(flat(ctx), { on: 0, fee: 25 });
  });

  it("an OPERATOR chooses sites but cannot change the switch or amount; SUPPORT only reads", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const ops = await addUser(ctx, owner, "ops@phasakura.com", "OPERATOR");
    const help = await addUser(ctx, owner, "help@phasakura.com", "SUPPORT_READONLY");
    await ctx.req("POST", "/credits/multi-stay", { cookie: owner, form: { enabled: "1", fee: "20", reason: "เปิดใช้" } });
    const opsPage = await ctx.req("GET", "/credits?tab=shared", { cookie: ops });
    assert.ok(!opsPage.text.includes('action="/credits/multi-stay" '), "no master form for the operator");
    assert.equal((await ctx.req("POST", "/credits/multi-stay", { cookie: ops, form: { enabled: "0", fee: "20", reason: "ปิด" } })).status, 403);
    const on = await features(ctx, ops, { m: 1 }, "ลูกค้าจองหลายหลัง");
    assert.match(on.text, /สำเร็จ 1 รายการ: เลือก Phasakura ในจองหลายที่พัก/);
    assert.deepEqual(flat(ctx), { on: 1, fee: 20 });
    const read = await ctx.req("GET", "/settings/features", { cookie: help });
    assert.ok(!read.text.includes('action="/settings/features"'));
    assert.equal((await features(ctx, help, { m: 0 }, "xxx", { m: 1 })).status, 403);
  });
});

describe("domain expiry (Center migration 0009)", () => {
  it("RDAP answer → expiry date and registrar; days left (Bangkok); stages 15 / 7 / 3", () => {
    const r = parseRdap({
      events: [{ eventAction: "registration", eventDate: "2020-01-02T00:00:00Z" }, { eventAction: "expiration", eventDate: "2027-01-02T04:05:06Z" }],
      entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Cloudflare, Inc."]]] }],
    });
    assert.deepEqual(r, { expiresAt: "2027-01-02", registrar: "Cloudflare, Inc." });
    assert.deepEqual(parseRdap({}), { expiresAt: null, registrar: null });
    const boot = parseBootstrap({ services: [[["th", "co.th"], ["https://rdap.thains.co.th/rdap"]], [["io"], ["http://x/", "https://rdap.io/"]], "junk"] });
    assert.deepEqual([...boot], [["th", "https://rdap.thains.co.th/rdap/"], ["co.th", "https://rdap.thains.co.th/rdap/"], ["io", "https://rdap.io/"]]);
    assert.equal(daysLeft("2027-01-02", new Date("2026-12-31T18:00:00Z")), 1, "01:00 on 1 Jan in Bangkok");
    assert.deepEqual([16, 15, 8, 7, 4, 3, 0, -1].map((d) => stageOf(d)?.stage ?? null), [null, "D15", "D15", "D7", "D7", "D3", "D3", null]);
  });

  it("shown under each site; reminders once per time: Center LINE group + the site's admins and the Center users' e-mail", async () => {
    const ctx = await setup();
    const owner = await ctx.ownerSession();
    const GROUP = `C${"a".repeat(32)}`;
    ctx.db.run("UPDATE center_settings SET line_group_id = ?, alert_types = '[\"domains\"]' WHERE id = 1", GROUP);
    ctx.site.db.run("UPDATE email_settings SET enabled = 1, from_email = 'noreply@site.test' WHERE id = 1");
    let cur = new Date(ctx.site.now);
    const bkkDate = (d: Date) => new Date(d.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    const plus = (days: number) => new Date(Date.parse(`${bkkDate(cur)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const expiry = plus(16);
    const domain = new URL(ORIGIN).host;
    const rdap: string[] = [];
    // ".test" goes through IANA's bootstrap file.
    const boot = (f: (url: string) => Promise<Response>) => async (url: string) => (url === "https://data.iana.org/rdap/dns.json"
      ? new Response(JSON.stringify({ services: [[["test"], ["https://rdap.example/"]]] })) : f(url));
    const fetcher = boot(async (url: string) => {
      rdap.push(url);
      return new Response(JSON.stringify({ events: [{ eventAction: "expiration", eventDate: `${expiry}T10:00:00Z` }] }), { status: 200 });
    });
    assert.equal(await refreshDomains(ctx.env, { clock: () => cur, fetcher }), 1);
    assert.equal(await refreshDomains(ctx.env, { clock: () => cur, fetcher }), 0, "read twice a day, not every 5 minutes");
    // .com / .net straight to Verisign; any other TLD through IANA's bootstrap file.
    assert.equal(rdap[0], `https://rdap.example/domain/${domain}`);
    assert.match((await ctx.req("GET", "/", { cookie: owner })).text, /· อีก 16 วัน/);
    // To 08:00 Bangkok of the next day: 15 days left.
    const target = Date.parse(`${bkkDate(cur)}T01:00:00Z`) + 86_400_000;
    ctx.advance(target - cur.getTime());
    cur = new Date(target);

    const run = () => domainReminders(ctx.env, { clock: () => cur, lineFetch: ctx.lineFetch });
    assert.equal(await run(), 0, "08:00: before the 09:00 reminder");
    ctx.advance(3_600_000 + 60_000); cur = new Date(cur.getTime() + 3_600_000 + 60_000);
    assert.equal(await run(), 1, "09:01: the 15-day reminder");
    assert.equal(await run(), 0, "once");
    assert.match(ctx.pushes.at(-1)!.text, new RegExp(`${domain.replace(/\./g, "\\.")} หมดอายุ .+ \\(อีก 15 วัน\\)`));
    const emails = ctx.site.db.all<{ recipient: string; idempotency_key: string }>("SELECT recipient, idempotency_key FROM email_logs WHERE notification_type = 'DOMAIN_EXPIRY' ORDER BY recipient");
    const centerOwner = ctx.db.all<{ email: string }>("SELECT email FROM center_users")[0]!.email.toLowerCase();
    assert.deepEqual(emails.map((e) => e.recipient), [`center:${centerOwner}`, "user:site-owner"]);
    assert.ok(emails.every((e) => e.idempotency_key.startsWith(`DOMAIN_EXPIRY:${domain}:${expiry}:D15:1:`)));

    // 8 days later = 7 days left: 09:00 and 18:00.
    ctx.advance(8 * 86_400_000); cur = new Date(cur.getTime() + 8 * 86_400_000);
    assert.equal(await run(), 1);
    ctx.advance(9 * 3_600_000); cur = new Date(cur.getTime() + 9 * 3_600_000);
    assert.equal(await run(), 1, "18:01");
    assert.equal(await run(), 0);
    // 4 days later = 3 days left, first read at 20:00: one message for the three times passed, then nothing that day.
    ctx.advance(4 * 86_400_000 + 2 * 3_600_000); cur = new Date(cur.getTime() + 4 * 86_400_000 + 2 * 3_600_000);
    assert.equal(await run(), 1);
    assert.equal(await run(), 0);
    const slots = ctx.db.all<{ slot: string }>("SELECT slot FROM center_domain_notices ORDER BY slot").map((r) => r.slot);
    assert.deepEqual(slots, ["D15:1", "D3:1", "D3:2", "D3:3", "D7:1", "D7:2"]);
    assert.equal(ctx.site.db.all("SELECT 1 FROM email_logs WHERE notification_type = 'DOMAIN_EXPIRY'").length, 8, "4 rounds × (site owner + Center user)");

    // Renewed: a new date, the reminders start over for it (none yet: a year away).
    const renewed = plus(365);
    await refreshDomains(ctx.env, { clock: () => cur, force: true,
      fetcher: boot(async () => new Response(JSON.stringify({ events: [{ eventAction: "expiration", eventDate: `${renewed}T00:00:00Z` }] }))) });
    assert.equal(await run(), 0);
    // A failed read keeps the date known and says why.
    await refreshDomains(ctx.env, { clock: () => cur, force: true, fetcher: boot(async () => new Response("no", { status: 503 })) });
    assert.deepEqual({ ...ctx.db.all<{ expires_at: string; error: string }>("SELECT expires_at, error FROM center_domains")[0]! }, { expires_at: renewed, error: "RDAP 503" });
  });
});
