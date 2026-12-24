import type { PublicSiteDto } from "../../shared/api-types.ts";
import type { Locale } from "../../shared/i18n/locales.ts";
import { adminPath, pagePath } from "../../shared/routes.ts";
import { escapeHtml } from "./html.ts";

/**
 * "Install as an app" (Android / iOS home screen): a web app manifest per part of the site — the public
 * booking site and the admin are two separate apps — plus the head tags iOS reads, and a small service
 * worker (network first; a plain "you are offline" page when there is no connection, nothing is cached).
 */
export type WebApp = "site" | "admin";

const ADMIN_NAME: Record<string, string> = { th: "หลังบ้าน", en: "Admin", "zh-CN": "管理后台" };
const HEX = /^#[0-9a-fA-F]{6}$/;

function colors(site: PublicSiteDto) {
  const theme = site.theme ?? {};
  const pick = (v: string | undefined, fallback: string) => (v && HEX.test(v) ? v : fallback);
  return { theme: pick(theme["--color-primary"], "#2f5d50"), background: pick(theme["--color-background"], "#ffffff") };
}

/** The icon the app shows: the square app icon made from the logo, else the favicon. */
export function appIconUrl(site: PublicSiteDto): string | null {
  return site.appIcon ?? site.favicon ?? null;
}

function names(site: PublicSiteDto, app: WebApp, locale: Locale) {
  const base = (site.siteName ?? "").trim() || "Booking";
  if (app === "site") return { name: base, short: base.length > 14 ? base.slice(0, 14).trim() : base };
  const admin = ADMIN_NAME[locale.code] ?? "Admin";
  return { name: `${admin} · ${base}`, short: admin };
}

export function webAppManifest(site: PublicSiteDto, app: WebApp, locale: Locale) {
  const { name, short } = names(site, app, locale);
  const c = colors(site);
  const icon = site.appIcon
    ? [{ src: site.appIcon, sizes: "512x512", type: "image/png", purpose: "any" }]
    : site.favicon ? [{ src: site.favicon, sizes: "any", type: "image/png", purpose: "any" }] : [];
  const start = app === "admin" ? adminPath(locale) : pagePath(locale, "home");
  return {
    // Two apps on one domain: different ids, so the booking site and the admin install side by side.
    id: app === "admin" ? "/admin" : "/",
    name,
    short_name: short,
    lang: locale.code,
    start_url: start,
    scope: app === "admin" ? `${adminPath(locale)}` : "/",
    display: "standalone",
    orientation: "any",
    theme_color: c.theme,
    background_color: c.background,
    icons: icon,
  };
}

export function manifestHref(app: WebApp, locale: Locale): string {
  return `/manifest.webmanifest?app=${app}&lang=${encodeURIComponent(locale.path)}`;
}

/** Head tags: the manifest (Android, iOS 16.4+) and Apple's own home screen tags. */
export function appHeadTags(site: PublicSiteDto, app: WebApp, locale: Locale): string {
  const { short } = names(site, app, locale);
  const icon = appIconUrl(site);
  return [
    `<link rel="manifest" href="${escapeHtml(manifestHref(app, locale))}" />`,
    `<meta name="theme-color" content="${escapeHtml(colors(site).theme)}" />`,
    icon ? `<link rel="apple-touch-icon" href="${escapeHtml(icon)}" />` : "",
    `<meta name="mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="default" />`,
    `<meta name="apple-mobile-web-app-title" content="${escapeHtml(short)}" />`,
  ].filter(Boolean).join("\n    ");
}

/** Navigations go to the network; with no connection a small offline page is shown. Nothing is cached. */
export const SERVICE_WORKER_JS = `"use strict";
const OFFLINE = '<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Offline</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center;color:#333}' +
  'button{margin-top:16px;padding:10px 20px;border-radius:999px;border:1px solid #ccc;background:#fff;font:inherit}</style></head><body><div>' +
  '<p style="font-size:2.5rem;margin:0">📶</p><h1 style="font-size:1.25rem">ไม่มีการเชื่อมต่ออินเทอร์เน็ต</h1><p>No internet connection</p>' +
  '<button onclick="location.reload()">ลองอีกครั้ง / Retry</button></div></body></html>';
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});
`;
