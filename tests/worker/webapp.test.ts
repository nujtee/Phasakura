import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { BrandingDto } from "../../src/shared/settings-types.ts";
import { Harness } from "../helpers/harness.ts";
import { pngBytes } from "../helpers/images.ts";

const SHELL = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const ORIGIN = "https://phasakura.test";

function harness() {
  const h = new Harness({ seed: true });
  h.env.ASSETS = { fetch: async () => new Response(SHELL, { headers: { "Content-Type": "text/html" } }) };
  return h;
}
const get = (h: Harness, path: string) => h.app.fetch(new Request(`${ORIGIN}${path}`), h.env);

describe("install as an app (web app manifest, service worker, home screen tags)", () => {
  it("serves one manifest for the booking site and one for the admin, in the asked language", async () => {
    const h = harness();
    const site = await get(h, "/manifest.webmanifest?app=site&lang=en");
    assert.equal(site.status, 200);
    assert.match(site.headers.get("Content-Type") ?? "", /application\/manifest\+json/);
    const m = (await site.json()) as Record<string, unknown>;
    assert.equal(m.id, "/");
    assert.equal(m.start_url, "/en/");
    assert.equal(m.display, "standalone");
    assert.match(String(m.theme_color), /^#[0-9a-f]{6}$/i);

    const admin = (await (await get(h, "/manifest.webmanifest?app=admin&lang=th")).json()) as Record<string, unknown>;
    assert.equal(admin.id, "/admin", "a separate app from the booking site");
    assert.equal(admin.start_url, "/th/admin");
    assert.equal(admin.scope, "/th/admin");
    assert.match(String(admin.short_name), /หลังบ้าน/);

    const unknown = (await (await get(h, "/manifest.webmanifest?app=x&lang=xx")).json()) as Record<string, unknown>;
    assert.equal(unknown.start_url, "/th/", "anything else: the booking site in the default language");
  });

  it("pages link their manifest and the home screen tags; the service worker is served", async () => {
    const h = harness();
    const home = await (await get(h, "/th/")).text();
    assert.match(home, /<link rel="manifest" href="\/manifest\.webmanifest\?app=site&amp;lang=th" \/>/);
    assert.match(home, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
    const admin = await (await get(h, "/en/admin")).text();
    assert.match(admin, /app=admin&amp;lang=en/);
    assert.match(admin, /noindex/);
    const sw = await get(h, "/sw.js");
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get("Content-Type") ?? "", /javascript/);
    assert.match(await sw.text(), /addEventListener\("fetch"/);
  });

  it("the app icon: a square PNG LOGO image of at least 192 px, then used by the manifest and apple-touch-icon", async () => {
    const h = harness();
    const id = "icon_staff";
    const email = await h.user({ id });
    h.grant(id, "settings.branding");
    const token = await h.login(email);
    const up = async (w: number, hgt: number, purpose = "LOGO") => {
      const res = await h.upload<{ id: string; url: string }>(token, { bytes: pngBytes(w, hgt), name: "i.png", type: "image/png" }, purpose);
      assert.equal(res.status, 201, JSON.stringify(res));
      return res.data;
    };
    const put = (assetId: string | null) => h.api<BrandingDto>("PUT", "/api/admin/settings/app-icon", { token, body: { assetId } });

    assert.equal((await put((await up(512, 256)).id)).error?.details?.assetId, "INVALID_VALUE", "not square");
    assert.equal((await put((await up(128, 128)).id)).error?.details?.assetId, "INVALID_VALUE", "too small");
    assert.equal((await put((await up(512, 512, "FAVICON")).id)).error?.details?.assetId, "WRONG_MEDIA_PURPOSE");
    const icon = await up(512, 512);
    const ok = await put(icon.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.data.appIcon?.url, icon.url);
    assert.equal(h.audits("UPDATE_BRANDING").length, 1);

    const m = (await (await get(h, "/manifest.webmanifest?app=site&lang=th")).json()) as { icons: { src: string; sizes: string }[] };
    assert.deepEqual(m.icons.map((i) => [i.src, i.sizes]), [[icon.url, "512x512"]]);
    assert.ok((await (await get(h, "/th/")).text()).includes(`<link rel="apple-touch-icon" href="${icon.url}" />`));
    assert.equal((await put(null)).data.appIcon?.assetId, null, "removed: back to the favicon");

    const other = await h.login(await h.user({ id: "no_perm" }));
    assert.equal((await h.api("PUT", "/api/admin/settings/app-icon", { token: other, body: { assetId: null } })).status, 403);
  });
});
