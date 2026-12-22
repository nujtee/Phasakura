// Several stays in one booking (migration 0026): the guest picks two houses, a VIP tent and camping with guests per
// stay; staff cancel one stay from the booking page (new total) and refund what was paid for it.
const { chromium } = await import("playwright");
const BASE = process.env.E2E_BASE ?? "https://localhost:4190";
const SHOTS = process.env.E2E_SHOTS;
const FIXTURES = process.env.E2E_FIXTURES;
const H = { Origin: BASE, "X-Requested-With": "phasakura" };
const results = [];
const consoleErrors = [];
async function check(name, fn) {
  try { await fn(); results.push(["PASS", name]); console.log("PASS", name); }
  catch (e) { results.push(["FAIL", name, String(e).slice(0, 600)]); console.log("FAIL", name, String(e).slice(0, 600)); }
}
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };
const day = (offset) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + offset * 86400000));
const baht = (s) => `฿${(s / 100).toLocaleString("en-US")}`;
function watch(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/status of (401|404|409|422|429)/.test(m.text())) consoleErrors.push(`${page.url()} :: ${m.text()}`); });
  page.on("pageerror", (e) => consoleErrors.push(`${page.url()} :: pageerror ${e.message}`));
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox"] });
const admin = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 900 }, locale: "en-US" });
const pa = await admin.newPage(); watch(pa);
const req = admin.request;

await check("admin login", async () => {
  await pa.goto(`${BASE}/en/admin/login`);
  await pa.locator("input[autocomplete=username]").fill("admin@example.test");
  await pa.locator("input[autocomplete=current-password]").fill("correct horse battery staple");
  await pa.locator("form button[type=submit]").click();
  await pa.waitForURL(`${BASE}/en/admin`);
});

const guest = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, locale: "th-TH", isMobile: true, hasTouch: true });
const pg = await guest.newPage(); watch(pg);
let CODE = "";

await check("guest (mobile, TH) picks two houses, a VIP tent and camping in one booking, with guests per stay", async () => {
  const ci = day(30), co = day(32);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=6&children=1`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const card = (name) => pg.locator(".unit-pick", { has: pg.getByRole("heading", { name }) });
  await card(/House 01/).getByRole("button", { name: "เลือกหลังนี้" }).click();
  const picks = pg.locator("#picks");
  await picks.getByRole("heading", { name: "ที่พักที่เลือก" }).waitFor();
  await card(/House 02/).getByRole("button", { name: "เพิ่มหลังนี้" }).click();
  await card(/VIP-01/).getByRole("button", { name: "เพิ่มหลังนี้" }).click();
  await card(/House 01/).getByRole("button", { name: /เลือกแล้ว/ }).waitFor();
  // The bar follows the guest down the page …
  await card(/VIP-01/).scrollIntoViewIfNeeded();
  await pg.locator(".picks-bar").getByText("3 รายการ").waitFor();
  // … and steps aside while the panel's own total and "next" are on screen.
  await picks.locator(".picks__foot").scrollIntoViewIfNeeded();
  await pg.locator(".picks-bar").waitFor({ state: "detached" });
  // Guests split from the search (6 adults, 1 child): House 01 takes 4, House 02 the other 2 + the child; VIP gets 1.
  const value = (stay, what) => picks.getByRole("group", { name: new RegExp(`${stay}.* · ${what}$`) }).locator("output").textContent();
  assert(await value("House 01", "ผู้ใหญ่") === "4", "House 01: 4 adults");
  assert(await value("House 02", "ผู้ใหญ่") === "2" && await value("House 02", "เด็ก") === "1", "House 02: 2 + 1");
  assert(await value("VIP-01", "ผู้ใหญ่") === "1", "VIP: 1 adult");
  // One fewer in House 01; one more in the VIP tent.
  await picks.getByRole("group", { name: /House 01.* · ผู้ใหญ่$/ }).getByRole("button", { name: /^ลด / }).click();
  await picks.getByRole("group", { name: /VIP-01.* · ผู้ใหญ่$/ }).getByRole("button", { name: /^เพิ่ม / }).click();
  await picks.getByText("รวม 3 รายการ · ผู้ใหญ่ 7 · เด็ก 1").waitFor();

  // Camping joins the same booking: 2 adults, 1 tent.
  const form = pg.getByRole("form", { name: "เลือกวันที่ จำนวนคน และจำนวนเต็นท์" });
  const adults = form.getByRole("group", { name: "ผู้ใหญ่" });
  for (let i = 0; i < 4; i++) await adults.getByRole("button", { name: /^ลด / }).click();
  await form.getByRole("group", { name: "เด็ก" }).getByRole("button", { name: /^ลด / }).click();
  await form.getByRole("button", { name: "เพิ่มลานกางเต็นท์ในการจองนี้" }).click();
  await picks.getByText("รวม 4 รายการ · ผู้ใหญ่ 9 · เด็ก 1").waitFor();
  await picks.getByText("ผู้ใหญ่ 2 · เด็ก 0").waitFor();
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `horizontal scroll ${overflow}px`);
  await picks.screenshot({ path: `${SHOTS}/multistay-picks.png` });
  await pg.screenshot({ path: `${SHOTS}/multistay-bar.png` });

  await picks.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  const stay = pg.locator(".flow-stay");
  for (const name of ["House 01", "House 02", "VIP-01", "1 เต็นท์"]) await stay.getByText(name, { exact: false }).first().waitFor();
  const summary = pg.locator(".summary").first();
  await summary.locator(".summary__line--stay", { hasText: "House 02" }).getByText("ผู้ใหญ่ 2 · เด็ก 1").waitFor();
  await summary.locator(".summary__line--stay", { hasText: "VIP-01" }).getByText("ผู้ใหญ่ 2 · เด็ก 0").waitFor();
  await pg.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.locator("#bk-name").fill("กลุ่ม เพื่อนเที่ยว");
  await pg.locator("#bk-phone").fill("0867777777");
  await pg.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByLabel(/ข้าพเจ้ายอมรับนโยบายความเป็นส่วนตัว/).check();
  await pg.getByRole("button", { name: /ยืนยันการจอง/ }).click();
  await pg.getByRole("heading", { name: "จองเรียบร้อย" }).waitFor();
  CODE = (await pg.locator(".confirmation__value").first().textContent()).trim();
  await pg.screenshot({ path: `${SHOTS}/multistay-confirmation.png`, fullPage: true });

  const b = (await (await req.get(`${BASE}/api/admin/bookings/${CODE}`)).json()).data;
  assert(b.items.length === 4, `stays ${b.items.length}`);
  assert(JSON.stringify(b.items.map((i) => [i.adults, i.children])) === JSON.stringify([[3, 0], [2, 1], [2, 0], [2, 0]]), JSON.stringify(b.items.map((i) => [i.adults, i.children])));
  assert(b.adults === 9 && b.children === 1, `${b.adults}/${b.children}`);
});

await check("admin: staff correct the guest's name, phone, e-mail and LINE ID", async () => {
  await pa.goto(`${BASE}/en/admin/bookings/${CODE}`);
  await pa.getByRole("button", { name: "Edit guest details" }).click();
  const form = pa.getByRole("form", { name: "Edit guest details" });
  await form.getByLabel("Phone").fill("0899999999");
  await form.getByLabel("LINE ID").fill("@guest.new");
  if (SHOTS) await pa.screenshot({ path: `${SHOTS}/edit-customer.png`, fullPage: true });
  await form.getByRole("button", { name: "Save" }).click();
  await pa.getByText("Guest details saved").waitFor();
  await pa.getByText("@guest.new").waitFor();
  const b = (await (await req.get(`${BASE}/api/admin/bookings/${CODE}`)).json()).data;
  assert(b.customerPhone === "0899999999" && b.customerLineId === "@guest.new", JSON.stringify([b.customerPhone, b.customerLineId]));
  // Back to the phone the guest uses below.
  const back = await req.put(`${BASE}/api/admin/bookings/${CODE}/customer`, { headers: H, data: { name: b.customerName, phone: "0867777777", email: b.customerEmail, lineId: b.customerLineId } });
  assert(back.ok(), `restore ${back.status()}`);
});

await check("admin: the booking lists its stays; cancelling the VIP tent alone gives a new total", async () => {
  await pa.goto(`${BASE}/en/admin/bookings`);
  await pa.locator("tr", { hasText: CODE }).getByText(/House 01.*\+.*House 02.*\+.*VIP-01.*\+/).waitFor();
  // Each row says when it was booked (Thai time); on a tablet the rows become cards.
  await pa.locator("tr", { hasText: CODE }).locator(".bkl__booked time").waitFor();
  const size = pa.viewportSize();
  await pa.setViewportSize({ width: 820, height: 1100 });
  await pa.goto(`${BASE}/th/admin/bookings`);
  await pa.locator("tr", { hasText: CODE }).getByText("จองเมื่อ").waitFor();
  await pa.screenshot({ path: `${SHOTS}/multistay-bookings-tablet.png`, fullPage: true });
  if (size) await pa.setViewportSize(size);
  await pa.goto(`${BASE}/en/admin/bookings/${CODE}`);
  await pa.getByRole("heading", { name: "Stays in this booking (4)" }).waitFor();
  const before = (await (await req.get(`${BASE}/api/admin/bookings/${CODE}`)).json()).data;
  const vip = before.items.find((i) => i.unitId === "dev_vip_01");
  const stay = pa.locator(".adm-stay", { has: pa.getByRole("heading", { name: /VIP-01/ }) });
  await stay.getByRole("button", { name: "Cancel this stay" }).click();
  const dialog = pa.locator("dialog[open]");
  await dialog.getByRole("heading", { name: /Cancel VIP-01/ }).waitFor();
  await dialog.getByLabel(/Reason for cancelling/).fill("One tent less");
  await pa.screenshot({ path: `${SHOTS}/multistay-cancel-dialog.png` });
  await dialog.getByRole("button", { name: "Cancel this stay" }).click();
  const total = before.totalSatang - vip.subtotalSatang;
  await pa.getByText(`VIP-01 cancelled — new total ${baht(total)}.`, { exact: false }).waitFor();
  await stay.getByText("Cancelled").waitFor();
  await pa.getByRole("heading", { name: "Stays in this booking (3)" }).waitFor();
  // "Record payment" now asks for the new total, not the old one.
  const amount = await pa.getByLabel(/Amount \(THB\)/).inputValue();
  assert(amount === String(total / 100), `record payment amount ${amount}`);
  await pa.screenshot({ path: `${SHOTS}/multistay-admin.png`, fullPage: true });
  const after = (await (await req.get(`${BASE}/api/admin/bookings/${CODE}`)).json()).data;
  assert(after.totalSatang === total && after.status === "PENDING", `${after.totalSatang} ${after.status}`);
  // The guest page shows the stay as cancelled and asks for the new total.
  await pg.goto(`${BASE}/th/booking/lookup?code=${CODE}`);
  await pg.locator("#lk-phone").fill("0867777777");
  await pg.locator("form button[type=submit]").click();
  await pg.locator(".summary__line--cancelled", { hasText: "VIP-01" }).getByText("ยกเลิกแล้ว").waitFor();
  await pg.locator(".pay__amount").getByText(baht(total)).waitFor();
});

await check("paid booking: cancelling a stay shows the money to refund; staff refund it from the payment", async () => {
  const body = { checkIn: day(40), checkOut: day(41), stays: [
    { kind: "UNIT", unitId: "dev_house_02", adults: 2, children: 0 }, { kind: "UNIT", unitId: "dev_vip_02", adults: 2, children: 0 },
  ], food: [], lang: "en" };
  const q = await (await req.post(`${BASE}/api/public/bookings/quote`, { headers: H, data: body })).json();
  const created = await (await req.post(`${BASE}/api/public/bookings`, { headers: H, data: { ...body, customer: { name: "Paid Group", phone: "0868888888" }, privacyAccepted: true, expectedTotalSatang: q.data.totalSatang, idempotencyKey: `e2e-multi-${Date.now()}` } })).json();
  const P = created.data;
  assert(P, JSON.stringify(created));
  const paid = await req.post(`${BASE}/api/admin/bookings/${P.bookingCode}/payments`, { headers: H, data: { amountSatang: P.totalSatang, method: "BANK_TRANSFER", paidAt: new Date().toISOString() } });
  assert(paid.ok(), await paid.text());
  await pa.goto(`${BASE}/en/admin/bookings/${P.bookingCode}`);
  const vipSub = P.items[1].subtotalSatang;
  const stay = pa.locator(".adm-stay", { has: pa.getByRole("heading", { name: /VIP-02/ }) });
  await stay.getByRole("button", { name: "Cancel this stay" }).click();
  const dialog = pa.locator("dialog[open]");
  await dialog.getByLabel(/Reason for cancelling/).fill("VIP not needed");
  await dialog.getByRole("button", { name: "Cancel this stay" }).click();
  await pa.locator("#payment").getByText(`The guest paid ${baht(vipSub)} more than the total (a stay was cancelled).`, { exact: false }).waitFor();
  await pa.locator("#payment").getByRole("button", { name: "Refund" }).click();
  if ((await pa.getByLabel("Refund amount (THB)").inputValue()) !== String(vipSub / 100)) throw new Error("refund amount not the overpaid money");
  await pa.locator("form.adm-subform").getByLabel("Reason").fill("VIP tent cancelled");
  await pa.locator("form.adm-subform").getByRole("button", { name: "Refund" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Refund" }).click();
  await pa.getByText("Refund recorded", { exact: false }).first().waitFor();
  const b = (await (await req.get(`${BASE}/api/admin/bookings/${P.bookingCode}`)).json()).data;
  assert(b.overpaidSatang === 0 && b.paidSatang === b.totalSatang && b.status === "CONFIRMED", JSON.stringify([b.overpaidSatang, b.paidSatang, b.totalSatang, b.status]));
  await pa.screenshot({ path: `${SHOTS}/multistay-refund.png`, fullPage: true });
});

await check("booking page: a date search shows the time-based price of those nights and the total", async () => {
  const ci = day(60), co = day(62);
  const rule = { targetType: "UNIT_TYPE", unitId: null, unitType: "VIP_TENT", name: "e2e peak", dateFrom: ci, dateTo: ci, daysOfWeek: "0123456", priceSatang: 590000, priority: 9, status: "ACTIVE" };
  const made = await req.post(`${BASE}/api/admin/pricing-rules`, { headers: H, data: rule });
  assert(made.ok(), `rule: ${made.status()} ${await made.text()}`);
  const avail = await (await req.get(`${BASE}/api/public/availability?checkIn=${ci}&checkOut=${co}`, { headers: H })).json();
  const vip = avail.data.units.find((u) => u.unitType === "VIP_TENT");
  assert(vip.nightlyPricesSatang[0] === 590000 && vip.nightlyPricesSatang.length === 2, `nightly ${JSON.stringify(vip.nightlyPricesSatang)}`);
  const base = vip.nightlyPricesSatang[1];
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const card = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /VIP-01/ }) });
  const price = card.locator(".unit-card__price-block");
  await price.getByText(`${baht(Math.min(base, 590000))} – ${baht(Math.max(base, 590000))}`).waitFor();
  await price.getByText(baht(590000 + base)).waitFor();
  assert(/รวม 2 คืน/.test(await price.textContent()), "total for 2 nights");
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/booking-search-prices.png` });

  // Pay-now percentage on the rule (migration 0049): set in admin, shown in the list, asked at booking.
  const ruleId = (await made.json()).data.id;
  await pa.goto(`${BASE}/en/admin/pricing`);
  const row = pa.locator("tr", { hasText: "e2e peak" });
  await row.getByRole("button", { name: "Edit" }).click();
  await pa.getByLabel("Paid at booking").selectOption("30");
  await pa.getByRole("button", { name: "Save" }).click();
  await row.getByText("30%").waitFor();
  const quote = (await (await req.post(`${BASE}/api/public/bookings/quote`, { headers: H, data: {
    checkIn: ci, checkOut: day(61), stays: [{ kind: "UNIT", unitId: vip.unitId, adults: 2, children: 0 }], food: [], lang: "th",
  } })).json()).data;
  assert(quote.items[0].payLaterSatang === 413000, `pay later ${quote.items[0].payLaterSatang}`);
  assert(quote.depositSatang === quote.totalSatang - 413000, `deposit ${quote.depositSatang}`);
  const reset = await req.patch(`${BASE}/api/admin/pricing-rules/${ruleId}`, { headers: H, data: { status: "INACTIVE", payNowPercent: null } });
  assert(reset.ok(), `reset rule ${reset.status()}`);

  // Group rule (migration 0051): several chosen houses in one rule.
  await pa.getByRole("button", { name: "+ Add price rule" }).click();
  await pa.getByLabel("Applies to").selectOption("UNITS");
  const unitsBox = pa.locator(".adm-ruleunits");
  await unitsBox.getByRole("checkbox", { name: /House 01/ }).check();
  await unitsBox.getByRole("checkbox", { name: /House 02/ }).check();
  await pa.getByLabel("Rule name").fill("e2e group");
  await pa.getByLabel("From night").fill(day(90));
  await pa.getByLabel("To night (inclusive)").fill(day(91));
  await pa.getByLabel("Price (THB)").fill("4100");
  await pa.getByRole("button", { name: "Save" }).click();
  const grow = pa.locator("tr", { hasText: "e2e group" });
  await grow.waitFor();
  assert((await pa.locator("tr", { hasText: "e2e group" }).count()) === 1, "one row for the group");
  assert(/House 01.*House 02|House 02.*House 01/.test(await grow.textContent()), `group houses: ${await grow.textContent()}`);
  if (SHOTS) await pa.screenshot({ path: `${SHOTS}/pricing-group.png`, fullPage: true });
  const groups = (await (await req.get(`${BASE}/api/admin/pricing-rules?targetType=UNITS`)).json()).data;
  const g = groups.find((r) => r.name === "e2e group");
  assert(g && g.unitIds.length === 2, `group ${JSON.stringify(g)}`);
  assert((await req.patch(`${BASE}/api/admin/pricing-rules/${g.id}`, { headers: H, data: { status: "INACTIVE" } })).ok(), "group off");
});

console.log("console errors:", consoleErrors.length, consoleErrors.slice(0, 5));
/** Houses page: open the folded "Booking add-ons" bar on the given tab; returns that tab's panel. */
async function extrasTab(tab) {
  const bar = pa.getByRole("button", { name: /Booking add-ons/ });
  await bar.waitFor();
  if ((await bar.getAttribute("aria-expanded")) !== "true") await bar.click();
  await pa.getByRole("tab", { name: tab }).click();
  return pa.getByRole("tabpanel", { name: tab });
}
const extrasSummary = () => pa.locator(".adm-extras__summary");

await check("extra beds: staff switch them on (houses page), the guest adds one on the food step and the price follows", async () => {
  await pa.goto(`${BASE}/en/admin/houses`);
  // Folded by default: one bar with the four add-ons and whether each is on.
  await pa.locator(".adm-extras__chip", { hasText: "Extra beds" }).waitFor();
  assert((await pa.locator(".adm-extras__body").isHidden()), "folded");
  if (SHOTS) await pa.locator(".adm-extras").screenshot({ path: `${SHOTS}/extras-folded.png` });
  const card = await extrasTab("Extra beds");
  await extrasSummary().getByText("Guests cannot add them yet").waitFor();
  await card.getByLabel("Let guests add extra beds when booking").check();
  await card.getByLabel("Price per bed per night (THB)").fill("300");
  await card.getByLabel("Most per unit (beds)").fill("2");
  // Per house (migration 0047): all off, all on, then House 01 off on its own.
  const boxes = card.locator(".adm-extrabeds__unitlist input[type=checkbox]");
  const total = await boxes.count();
  assert(total >= 3, `house switches ${total}`);
  await card.getByRole("button", { name: "All off" }).click();
  assert((await card.locator(".adm-extrabeds__unitlist input:checked").count()) === 0, "all off");
  await card.getByRole("button", { name: "All on" }).click();
  assert((await card.locator(".adm-extrabeds__unitlist input:checked").count()) === total, "all on");
  await card.getByRole("checkbox", { name: /House 01/ }).uncheck();
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText("Extra beds settings saved").waitFor();
  await extrasSummary().getByText(/฿300 per bed per night · up to 2 per unit/).waitFor();
  await extrasSummary().getByText(`on for ${total - 1} of ${total} units`).waitFor();
  await pa.locator(".adm-extras__chip.is-on", { hasText: "Extra beds" }).waitFor();
  if (SHOTS) await pa.locator(".adm-extras").screenshot({ path: `${SHOTS}/extra-beds-admin.png` });

  const ci = day(70), co = day(72);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const unit = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /House 02/ }) });
  await unit.getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  const beds = pg.locator(".extra-beds");
  await beds.getByRole("heading", { name: "ที่นอนเสริม" }).waitFor();
  await beds.getByText(/฿300 ต่อที่นอน ต่อคืน · สูงสุด 2 ที่นอนต่อหลัง/).waitFor();
  const summary = pg.locator(".summary");
  const before = await summary.textContent();
  await beds.getByRole("group", { name: "ที่นอนเสริม" }).getByRole("button", { name: /^เพิ่ม / }).click();
  await summary.getByText("ที่นอนเสริม 1 × 2 คืน").waitFor();
  await beds.getByText("ที่นอนเสริม 1 × 2 คืน = ฿600").waitFor();
  assert(before !== await summary.textContent(), "the summary changed");
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `horizontal scroll ${overflow}px`);
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/extra-beds-guest.png`, fullPage: true });

  // House 02 switched off too: the food step no longer offers beds for it.
  const house2 = (await (await req.get(`${BASE}/api/admin/accommodations?type=HOUSE`)).json()).data.find((u) => Object.values(u.translations ?? {}).some((x) => /House 02/.test(x?.name ?? "")));
  const settingsNow = (await (await req.get(`${BASE}/api/admin/extra-beds`)).json()).data;
  const put = await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: true, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [...settingsNow.offUnitIds, house2.id] } });
  assert(put.ok(), `house 02 off: ${put.status()}`);
  const catalogue = (await (await pg.request.get(`${BASE}/api/public/food-options?checkIn=${ci}&checkOut=${co}&lang=th`)).json()).data;
  assert(catalogue.extraBed.offUnitIds.includes(house2.id), "booking page told which houses are off");

  // Off again for the other suites.
  const r = await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: false, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [] } });
  assert(r.ok(), `switch off: ${r.status()}`);
});

await check("pets: a separate switch next to extra beds; the guest adds a pet, sees the weight limit and the price", async () => {
  await pa.goto(`${BASE}/en/admin/houses`);
  const card = await extrasTab("Pet fee");
  await extrasSummary().getByText("Pets not allowed (guests cannot add them)").waitFor();
  await card.getByLabel("Allow pets (guests add them when booking)").check();
  await card.getByLabel("Price per pet (THB)").fill("200");
  await card.getByLabel("Charged").selectOption("NIGHT");
  await card.getByLabel("Heaviest pet (kg each)").fill("15");
  await card.getByLabel("Most per unit (pets)").fill("2");
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText("Pet settings saved").waitFor();
  await extrasSummary().getByText(/฿200 per pet per night · up to 15 kg · up to 2 per unit/).waitFor();
  // Extra beds keep their own switch (off).
  await extrasTab("Extra beds");
  await extrasSummary().getByText("Guests cannot add them yet").waitFor();
  await extrasTab("Pet fee");
  if (SHOTS) await pa.locator(".adm-extras").screenshot({ path: `${SHOTS}/pets-admin.png` });

  const ci = day(80), co = day(82);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const unit = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /House 02/ }) });
  await unit.getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.getByText("เลือกรายการเพิ่ม").first().waitFor();
  const pets = pg.locator(".pets");
  await pets.getByText(/฿200 ต่อตัว ต่อคืน · น้ำหนักไม่เกิน 15 กก\. ต่อตัว · สูงสุด 2 ตัวต่อหลัง/).waitFor();
  await pets.getByRole("group", { name: "สัตว์เลี้ยง" }).getByRole("button", { name: /^เพิ่ม / }).click();
  const summary = pg.locator(".summary");
  await summary.getByText("สัตว์เลี้ยง 1 × 2 คืน").waitFor();
  await summary.getByText("น้ำหนักไม่เกิน 15 กก. ต่อตัว").waitFor();
  await pets.getByText("สัตว์เลี้ยง 1 × 2 คืน = ฿400").waitFor();
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/pets-guest.png`, fullPage: true });
  const r = await req.put(`${BASE}/api/admin/pets`, { headers: H, data: { enabled: false, priceSatang: 20000, chargePer: "NIGHT", maxWeightKg: 15, maxPerUnit: 2 } });
  assert(r.ok(), `switch off: ${r.status()}`);
});

await check("health massage: off by default; staff switch it on and edit a price; the guest opens the list, picks one, the price follows", async () => {
  await pa.goto(`${BASE}/en/admin/houses`);
  const card = await extrasTab("Health massage");
  await extrasSummary().getByText("Off (guests do not see the massage list)").waitFor();
  await card.getByLabel("Let guests add massage when booking (extras step)").check();
  const first = card.locator(".adm-massage__item").first();
  assert(await first.getByLabel("Treatment name (Thai)").inputValue() === "นวดแผนไทย", "sample menu");
  await first.locator(".adm-massage__option").first().getByLabel("Price (THB)").fill("380");
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText("Massage menu saved").waitFor();
  await extrasSummary().getByText(/Guests can add it when booking · 9 treatments · from ฿350/).waitFor();
  if (SHOTS) await pa.locator(".adm-extras").screenshot({ path: `${SHOTS}/massage-admin.png` });

  const ci = day(84), co = day(85);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const unit = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /House 02/ }) });
  await unit.getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  const box = pg.locator("details.massage");
  await box.getByText("ไม่บังคับ — 9 รายการ แตะเพื่อดูและเลือก").waitFor();
  assert(!(await box.locator(".massage__list").isVisible()), "folded until opened");
  await box.locator("summary").click();
  const thai = box.locator(".massage__item", { hasText: "นวดแผนไทย" }).first();
  await thai.getByText("60 นาที · ฿380").waitFor();
  await thai.getByRole("group", { name: "นวดแผนไทย 60 นาที · ท่าน" }).getByRole("button", { name: /^เพิ่ม / }).click();
  await thai.getByRole("group", { name: "นวดแผนไทย 60 นาที · ท่าน" }).getByRole("button", { name: /^เพิ่ม / }).click();
  const summary = pg.locator(".summary");
  await summary.getByText("นวดแผนไทย 60 นาที × 2").waitFor();
  await box.getByText("เลือกแล้ว 2 ท่าน · ฿760").waitFor();
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `horizontal scroll ${overflow}px`);
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/massage-guest.png`, fullPage: true });
  // Off again for the other suites.
  const now = (await (await req.get(`${BASE}/api/admin/massage`)).json()).data;
  const r = await req.put(`${BASE}/api/admin/massage`, { headers: H, data: { enabled: false, items: now.items } });
  assert(r.ok(), `switch off: ${r.status()}`);
});

await check("guest changes the dates from the booking page: Booking ID + phone, calendar, fee QR, slip; staff verify → moved", async () => {
  // Staff switch it on (houses page card).
  await pa.goto(`${BASE}/en/admin/houses`);
  const card = await extrasTab("Guests change their dates");
  await card.getByLabel("Let guests change their dates from the booking page (Booking ID + phone)").check();
  await card.getByLabel("Date change fee (THB)").fill("300");
  await card.getByLabel("Up to how many days before check-in").fill("3");
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText("Date change settings saved").waitFor();
  if (SHOTS) await pa.locator(".adm-extras").screenshot({ path: `${SHOTS}/move-admin.png` });

  // A paid booking (House 01, in 90 days).
  const ci = day(90), co = day(92);
  const body = { checkIn: ci, checkOut: co, stays: [{ kind: "UNIT", unitId: "dev_house_01", adults: 2, children: 0 }], food: [], lang: "th" };
  const q = await (await req.post(`${BASE}/api/public/bookings/quote`, { headers: H, data: body })).json();
  const made = await (await req.post(`${BASE}/api/public/bookings`, { headers: H, data: { ...body, customer: { name: "Mover", phone: "0867777777" }, privacyAccepted: true, expectedTotalSatang: q.data.totalSatang, idempotencyKey: `e2e-move-${Date.now()}` } })).json();
  const B = made.data;
  const paid = await req.post(`${BASE}/api/admin/bookings/${B.bookingCode}/payments`, { headers: H, data: { amountSatang: B.totalSatang, method: "BANK_TRANSFER", paidAt: new Date().toISOString() } });
  assert(paid.ok(), `paid ${paid.status()}`);

  // Its own page in the main menu, after "ตรวจสอบการจอง"; no longer a box on the booking page.
  await pa.goto(`${BASE}/th/booking`);
  await pa.locator(".stay-search").waitFor();
  assert(await pa.locator(".move-launch").count() === 0, "move box still on the booking page");
  const menu = await pa.locator(".nav--desktop .nav__link").allInnerTexts();
  assert(menu.indexOf("เลื่อนวันเข้าพัก") === menu.indexOf("ตรวจสอบการจอง") + 1, `menu ${menu}`);
  await pa.locator(".nav--desktop").getByRole("link", { name: "เลื่อนวันเข้าพัก" }).click();
  await pa.waitForURL(/\/th\/booking\/move$/);
  await pa.locator(".move-launch").waitFor();
  if (SHOTS) await pa.screenshot({ path: `${SHOTS}/move-desktop-head.png`, clip: { x: 0, y: 0, width: 1366, height: 520 } });
  // The guest (mobile, TH).
  await pg.goto(`${BASE}/th/booking/move`);
  await pg.getByRole("heading", { name: "เลื่อนวันเข้าพัก", level: 1 }).waitFor();
  const launch = pg.getByRole("form", { name: "เลื่อนวันเข้าพัก" });
  await launch.getByLabel("Booking ID").fill(B.bookingCode);
  await launch.getByLabel("เบอร์โทรที่ใช้จอง").fill("0867777777");
  await launch.getByRole("button", { name: "เลื่อนจอง" }).click();
  const panel = pg.locator(".move-panel");
  await panel.getByText(/ค่าเลื่อนวันเข้าพัก ฿300/).waitFor();
  // Next month, first free day after the 10th.
  await panel.getByRole("button", { name: "เดือนถัดไป" }).click();
  await panel.locator(".move-day--ok").first().waitFor();
  const target = panel.locator(".move-day--ok").nth(9);
  await target.click();
  await panel.getByText(/House 01 .* ว่าง/).waitFor();
  await panel.locator(".move-summary").getByText("฿300").first().waitFor();
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `horizontal scroll ${overflow}px`);
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/move-guest-pick.png` });
  await panel.getByRole("button", { name: "ยืนยันเลื่อนจอง" }).click();
  await panel.getByRole("heading", { name: "ชำระค่าเลื่อนวันเข้าพัก" }).waitFor();
  await panel.locator(".pay-qr, .pay__body").first().waitFor();
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/move-guest-pay.png` });
  await panel.locator(".slip input[type=file]").setInputFiles(`${FIXTURES}/g1.png`);
  await panel.locator(".slip").getByRole("button").last().click();
  await panel.getByText("ได้รับสลิปแล้ว กำลังตรวจสอบ").waitFor();

  // Staff verify the slip (it is marked as a date change fee) → the stay moves.
  await pa.goto(`${BASE}/en/admin/slips`);
  const item = pa.locator("article", { hasText: B.bookingCode });
  await item.getByText("Date change fee").waitFor();
  if (SHOTS) await item.screenshot({ path: `${SHOTS}/move-admin-slip.png` });
  const queue = await (await req.get(`${BASE}/api/admin/slips`, { headers: H })).json();
  const pay = queue.data.items.find((x) => x.bookingCode === B.bookingCode);
  const ok = await req.post(`${BASE}/api/admin/payments/${pay.paymentId}/verify`, { headers: H, data: {} });
  assert(ok.ok(), `verify ${ok.status()}`);
  const after = (await (await req.get(`${BASE}/api/admin/bookings/${B.bookingCode}`, { headers: H })).json()).data;
  assert(after.checkIn !== ci, "moved");
  assert(after.totalSatang === B.totalSatang + 30000, `total ${after.totalSatang}`);
  await pa.goto(`${BASE}/en/admin/bookings/${B.bookingCode}`);
  await pa.getByRole("heading", { name: "Date changes asked by the guest" }).waitFor();
  await pa.getByText("Moved").first().waitFor();
  const off = await req.put(`${BASE}/api/admin/move-settings`, { headers: H, data: { enabled: false, feeSatang: 30000, minDaysBefore: 3, maxMoves: 1, payMinutes: 60 } });
  assert(off.ok(), `switch off ${off.status()}`);
});

await check("promotions: staff add a discount, free extra bed and free dinner to a price rule; guests see them on the cards, food step, summary and house page", async () => {
  const ci = day(100), co = day(102);
  await pa.goto(`${BASE}/en/admin/pricing`);
  await pa.getByRole("button", { name: "+ Add price rule" }).click();
  await pa.getByLabel("Applies to").selectOption("UNIT");
  await pa.locator("#pr-unit").selectOption("dev_house_01");
  await pa.getByLabel("Rule name").fill("e2e rainy deal");
  await pa.getByLabel("From night").fill(ci);
  await pa.getByLabel("To night (inclusive)").fill(day(101));
  await pa.getByLabel("Price (THB)").fill("4000");
  await pa.getByLabel("Room discount").selectOption("PERCENT");
  await pa.getByLabel("Percent off (1–90)").fill("20");
  await pa.getByText("Price after discount ฿3,200 / night").waitFor();
  await pa.getByLabel("Free extra bed").check();
  await pa.locator(".adm-promo__foods").getByRole("checkbox", { name: /Dinner A/ }).check();
  // Extra perks (migration 0056): a shared list like the amenities — add one, it is ticked for this rule.
  const perks = pa.locator(".adm-promo__perks");
  await perks.getByRole("button", { name: "+ Add new item" }).click();
  await perks.getByLabel("Name (ไทย) *").fill("น้ำดื่ม 4 ขวด");
  await perks.getByLabel("Name (English)").fill("4 bottles of water");
  await perks.getByRole("button", { name: "Add", exact: true }).click();
  // The admin (English) sees the English name; guests on the Thai site the Thai one.
  await perks.getByRole("checkbox", { name: /4 bottles of water/ }).waitFor();
  assert(await perks.getByRole("checkbox", { name: /4 bottles of water/ }).isChecked(), "new perk ticked");
  await pa.getByLabel("Promotion details (shown to guests)").fill("โปรหน้าฝน ลด 20% ฟรีที่นอนเสริมและอาหารเย็น");
  if (SHOTS) await pa.locator("form.adm-card").screenshot({ path: `${SHOTS}/promo-admin-form.png` });
  await pa.getByRole("button", { name: "Save" }).click();
  const row = pa.locator("tr", { hasText: "e2e rainy deal" });
  await row.getByText(/20% off · Free extra bed · 1 free dishes · 1 extra perks/).waitFor();
  if (SHOTS) await pa.screenshot({ path: `${SHOTS}/promo-admin-list.png`, fullPage: true });

  await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: true, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [] } });
  // A dish with its own serving time and day (migration 0066): breakfast kept in the Dinner category.
  const soupRes = await req.post(`${BASE}/api/admin/cms/foodOption`, { headers: H, data: {
    foodCategoryId: "dev_food_dinner", pricingType: "PER_PERSON", priceSatang: 12000, childPricing: "FULL", minQuantity: 1, status: "ACTIVE",
    serviceTime: "07:30", serviceDayOffset: 1, sortOrder: 9, translations: { th: { name: "ข้าวต้มไก่" } },
  } });
  assert(soupRes.status() === 201, `dish with its own time: ${soupRes.status()} ${await soupRes.text()}`);
  const soupId = (await soupRes.json()).data.id;
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const card = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /House 01/ }) });
  await card.locator(".promo__badge").getByText("โปรโมชั่น").waitFor();
  await card.getByText("โปรหน้าฝน ลด 20% ฟรีที่นอนเสริมและอาหารเย็น").waitFor();
  await card.getByText("฿6,400").waitFor();
  await card.locator(".unit-card__was").getByText("฿8,000").waitFor();
  await card.getByText(/น้ำดื่ม 4 ขวด/).waitFor();
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/promo-card.png` });
  await card.getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  const beds = pg.locator(".extra-beds");
  await beds.getByText("ฟรีที่นอนเสริม").waitFor();
  await beds.getByRole("group", { name: "ที่นอนเสริม" }).getByRole("button", { name: /^เพิ่ม / }).click();
  const summary = pg.locator(".summary");
  await summary.getByText(/ที่นอนเสริม 1 × 2 คืน/).waitFor();
  const dinner = pg.locator(".food-option", { hasText: "อาหารเย็น A" }).first();
  await dinner.locator(".promo__badge").getByText("ฟรี").waitFor();
  await dinner.getByRole("group", { name: /อาหารเย็น A · ผู้ใหญ่/ }).getByRole("button", { name: /^เพิ่ม / }).click();
  await summary.getByText("ฟรี 1").waitFor();
  await summary.getByText("ประหยัดจากโปรโมชั่น").waitFor();
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `horizontal scroll ${overflow}px`);
  // The dish says when it is served (the morning after, 07:30), and so does the summary once chosen.
  const soup = pg.locator(".food-option", { hasText: "ข้าวต้มไก่" }).first();
  await soup.locator(".food-option__served").getByText(/^เสิร์ฟ .+ เวลา 07:30$/).waitFor();
  assert((await dinner.locator(".food-option__served").count()) === 0, "a dish without its own time says nothing extra");
  await soup.getByRole("group", { name: /ข้าวต้มไก่ · ผู้ใหญ่/ }).getByRole("button", { name: /^เพิ่ม / }).click();
  await summary.getByText(/ข้าวต้มไก่ · .+ 07:30 × 1/).waitFor();
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/promo-food-step.png`, fullPage: true });
  if (SHOTS) await soup.screenshot({ path: `${SHOTS}/dish-own-time.png` });
  await req.delete(`${BASE}/api/admin/cms/foodOption/${soupId}`, { headers: H });

  // The house page lists the promotion with its dates.
  // A fresh visit (no dates searched on the booking page in this tab): the house page has its own date check.
  await pg.evaluate(() => sessionStorage.clear());
  await pg.goto(`${BASE}/th/accommodation/house-sakura`);
  const promoOnPage = pg.locator(".detail__aside .promo");
  await promoOnPage.getByText("โปรโมชั่นของที่พักนี้").waitFor();
  await promoOnPage.getByText("โปรหน้าฝน ลด 20% ฟรีที่นอนเสริมและอาหารเย็น").waitFor();
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/promo-house-page.png`, fullPage: true });
  await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: false, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [] } });
});

await check("child age: staff set it in booking rules; the booking page and the house page say it", async () => {
  await pa.goto(`${BASE}/en/admin/settings-website`);
  const age = pa.getByLabel("Child age (children are under …)");
  await age.fill("10");
  await age.locator("xpath=ancestor::form").getByRole("button", { name: "Save" }).click();
  await pa.getByText("Saved").first().waitFor().catch(() => undefined);
  await (async () => {
    for (let i = 0; i < 20; i++) {
      const d = (await (await req.get(`${BASE}/api/admin/booking-settings`)).json()).data;
      if (d.childUnderAge === 10) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("child age not saved");
  })();
  if (SHOTS) await age.locator("xpath=ancestor::form").screenshot({ path: `${SHOTS}/child-age-admin.png` });
  await pg.goto(`${BASE}/th/booking`);
  await pg.getByText("เด็ก (อายุต่ำกว่า 10 ปี)").first().waitFor();
  if (SHOTS) await pg.locator("form.stay-search").screenshot({ path: `${SHOTS}/child-age-booking.png` });
  // The camping section follows the same age.
  await pg.getByText("เด็กอายุต่ำกว่า 10 ปี พักฟรี").waitFor();
  if (SHOTS) await pg.locator(".camping-card").screenshot({ path: `${SHOTS}/child-age-camping.png` });
  // A fresh visit (no dates searched on the booking page in this tab): the house page has its own date check.
  await pg.evaluate(() => sessionStorage.clear());
  await pg.goto(`${BASE}/th/accommodation/house-sakura`);
  await pg.getByText("เด็ก (อายุต่ำกว่า 10 ปี)").first().waitFor();
  const put = await req.put(`${BASE}/api/admin/booking-settings`, { headers: H, data: { ...(await (await req.get(`${BASE}/api/admin/booking-settings`)).json()).data, updatedAt: undefined, childUnderAge: null } });
  assert(put.ok(), `reset ${put.status()} ${await put.text()}`);
});

await check("dashboard: the OTA bookings tile opens and closes its table", async () => {
  await pa.goto(`${BASE}/en/admin`);
  const tile = pa.getByRole("button", { name: /OTA bookings/ });
  await tile.waitFor();
  assert(await tile.getAttribute("aria-expanded") === "false", "starts closed");
  await tile.click();
  const table = pa.getByTestId("ota-stays");
  await table.getByRole("heading", { name: "OTA bookings not checked out yet" }).waitFor();
  assert(await tile.getAttribute("aria-expanded") === "true", "open");
  if (SHOTS) await pa.screenshot({ path: `${SHOTS}/dashboard-ota.png`, fullPage: false });
  await tile.click();
  await table.waitFor({ state: "detached" });
});

await check("booking page search asks dates only; a house picked gets its usual guests, changed in the list", async () => {
  await pg.goto(`${BASE}/th/booking`);
  const search = pg.locator("form.stay-search");
  await search.locator("input[type=date]").first().waitFor();
  assert((await search.locator("input[type=number]").count()) === 0, "no guest fields in the search");
  await search.locator("button[type=submit]").click();
  const card = pg.locator(".unit-pick", { has: pg.getByRole("heading", { name: /House 01/ }) });
  await card.getByRole("button", { name: "เลือกหลังนี้" }).click();
  const picks = pg.locator("#picks");
  const adults = picks.getByRole("group", { name: /House 01.* · ผู้ใหญ่$/ }).locator("output");
  await adults.waitFor();
  assert(await adults.textContent() === "2", `standard guests ${await adults.textContent()}`);
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/booking-search-dates.png` });
});

await check("house page: guests never above what the house takes; more than its usual number adds extra beds on their own", async () => {
  // A fresh visit (no dates searched on the booking page in this tab): the house page has its own date check.
  await pg.evaluate(() => sessionStorage.clear());
  await pg.goto(`${BASE}/th/accommodation/house-sakura`);
  const aside = pg.locator(".detail__aside");
  await aside.getByText("หลังนี้รองรับสูงสุด 4 ท่าน (รวมเด็ก)").waitFor();
  // − / + only (no typing): + stops at what the house takes.
  assert((await aside.locator("input[type=number]").count()) === 0, "no typing of guests");
  const adults = aside.getByRole("group", { name: "ผู้ใหญ่" });
  for (let i = 0; i < 6; i++) {
    const plus = adults.getByRole("button", { name: /^เพิ่ม / });
    if (await plus.isDisabled()) break;
    await plus.click();
  }
  assert(await adults.locator("output").textContent() === "4", `adults capped ${await adults.locator("output").textContent()}`);
  assert(await adults.getByRole("button", { name: /^เพิ่ม / }).isDisabled(), "+ off at the limit");
  const kids = aside.getByRole("group", { name: /^เด็ก/ });
  assert(await kids.getByRole("button", { name: /^เพิ่ม / }).isDisabled(), "no room for a child");
  if (SHOTS) await aside.screenshot({ path: `${SHOTS}/house-search-steppers.png` });

  // Extra beds on: 3 guests in a house for 2 → one extra bed is already in the booking.
  const on = await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: true, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [] } });
  assert(on.ok(), `extra beds on ${on.status()}`);
  const ci = day(120), co = day(121);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=3&children=0&unit=house-sakura`);
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  const beds = pg.locator(".extra-beds").getByRole("group", { name: "ที่นอนเสริม" }).locator("output");
  await beds.waitFor();
  await pg.waitForFunction(() => document.querySelector(".extra-beds .stepper output")?.textContent === "1", null, { timeout: 8000 });
  await pg.locator(".summary").getByText(/ที่นอนเสริม 1 × 1 คืน/).waitFor();
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/auto-extra-bed.png`, fullPage: true });
  // 2 adults + 1 child: the child shares a bed — no extra bed added.
  await pg.goto(`${BASE}/th/booking?checkIn=${day(122)}&checkOut=${day(123)}&adults=2&children=1&unit=house-sakura`);
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.locator(".extra-beds .stepper output").waitFor();
  await pg.waitForTimeout(1500);
  assert(await pg.locator(".extra-beds .stepper output").textContent() === "0", "no extra bed for a child");
  await req.put(`${BASE}/api/admin/extra-beds`, { headers: H, data: { enabled: false, pricePerNightSatang: 30000, maxPerUnit: 2, offUnitIds: [] } });
});

await check("เลือกที่พักเพิ่ม: from the extras step back to the list; the house chosen stays, another joins the summary", async () => {
  const ci = day(124), co = day(125);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}&adults=2&children=0&unit=house-sakura`);
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.locator(".summary").getByText("House 01").first().waitFor();
  await pg.getByRole("button", { name: "+ เลือกที่พักเพิ่ม" }).click();
  const picks = pg.locator("#picks");
  await picks.getByText("House 01").first().waitFor();
  const card = (name) => pg.locator(".unit-pick", { has: pg.getByRole("heading", { name }) });
  await card(/House 02/).getByRole("button", { name: "เพิ่มหลังนี้" }).click();
  await picks.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.locator(".flow-stay").getByText("House 02").waitFor();
  await pg.locator(".summary").getByText("House 01").first().waitFor();
  await pg.locator(".summary").getByText("House 02").first().waitFor();
  if (SHOTS) await pg.screenshot({ path: `${SHOTS}/add-more-stays.png`, fullPage: true });
  // Again, but this time through a house page: its "เลือกที่พักนี้" adds the house to the two already chosen.
  await pg.getByRole("button", { name: "+ เลือกที่พักเพิ่ม" }).click();
  await card(/VIP-01/).getByRole("link", { name: "ดูรายละเอียด" }).click();
  await pg.waitForURL(/\/th\/accommodation\//);
  await pg.locator(".detail__book").click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  for (const name of ["House 01", "House 02", "VIP-01"]) await pg.locator(".summary").getByText(name).first().waitFor();
});

await check("จองเพิ่ม before paying: the new house joins the same Booking ID, details and dates", async () => {
  const ci = day(60), co = day(61);
  await pg.goto(`${BASE}/th/booking?checkIn=${ci}&checkOut=${co}`);
  await pg.locator("form.stay-search button[type=submit]").click();
  const card = (name) => pg.locator(".unit-pick", { has: pg.getByRole("heading", { name }) });
  await card(/House 01/).getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.locator("#bk-name").fill("จองเพิ่ม ทดสอบ");
  await pg.locator("#bk-phone").fill("0868888888");
  await pg.getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByLabel(/ข้าพเจ้ายอมรับนโยบายความเป็นส่วนตัว/).check();
  await pg.getByRole("button", { name: /ยืนยันการจอง/ }).click();
  await pg.getByRole("heading", { name: "จองเรียบร้อย" }).waitFor();
  const code = (await pg.locator(".confirmation__value").first().textContent()).trim();
  const before = (await (await req.get(`${BASE}/api/admin/bookings/${code}`)).json()).data;

  await pg.getByRole("button", { name: "จองเพิ่ม" }).click();
  const banner = pg.locator(".add-banner").first();
  await banner.getByText(`กำลังเพิ่มที่พักในการจอง ${code}`).waitFor();
  assert((await pg.locator("form.stay-search").count()) === 0, "dates are fixed: no date search");
  await card(/House 02/).getByRole("button", { name: "เลือกหลังนี้" }).click();
  await pg.screenshot({ path: `${SHOTS}/add-more-choose.png`, fullPage: true });
  await pg.locator("#picks").getByRole("button", { name: /ถัดไป/ }).click();
  await pg.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await pg.getByRole("button", { name: /ถัดไป/ }).click();
  // No guest-details step: straight to the review, with the booking as it is and the new total.
  await pg.getByRole("heading", { name: "การจองเดิม" }).waitFor();
  assert((await pg.locator("#bk-name").count()) === 0, "details are kept");
  await pg.screenshot({ path: `${SHOTS}/add-more-review.png`, fullPage: true });
  await pg.getByRole("button", { name: /ยืนยันเพิ่มในการจอง/ }).click();
  await pg.getByRole("heading", { name: "จองเรียบร้อย" }).waitFor();
  assert((await pg.locator(".confirmation__value").first().textContent()).trim() === code, "same Booking ID");

  const after = (await (await req.get(`${BASE}/api/admin/bookings/${code}`)).json()).data;
  assert(after.items.length === 2, `stays ${after.items.length}`);
  assert(after.totalSatang > before.totalSatang, "new total");
  assert(after.customerName === "จองเพิ่ม ทดสอบ" && after.checkIn === ci && after.checkOut === co, "same guest and dates");
  await pg.screenshot({ path: `${SHOTS}/add-more-done.png`, fullPage: true });
});

await check("no CSP violations or page errors", async () => {
  const bad = consoleErrors.filter((e) => /Content Security Policy|Refused to|pageerror/i.test(e));
  assert(!bad.length, bad.join("\n"));
});
await browser.close();
const failed = results.filter((r) => r[0] === "FAIL");
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
