const { chromium } = await import("playwright");
const BASE = process.env.E2E_BASE ?? "https://localhost:4190";
const DIR = process.env.E2E_FIXTURES;
const SHOTS = process.env.E2E_SHOTS;
const H = { Origin: BASE, "X-Requested-With": "phasakura" };
const results = [];
const consoleErrors = [];
async function check(name, fn) {
  try { await fn(); results.push(["PASS", name]); console.log("PASS", name); }
  catch (e) { results.push(["FAIL", name, String(e).slice(0, 400)]); console.log("FAIL", name, String(e).slice(0, 400)); }
}
const day = (offset) => {
  const d = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};
let seq = 0;
async function book(req, body, phone) {
  const full = { adults: 2, children: 0, food: [], lang: "en", ...body };
  const q = await (await req.post(`${BASE}/api/public/bookings/quote`, { headers: H, data: full })).json();
  if (!q.data) throw new Error(JSON.stringify(q));
  const r = await (await req.post(`${BASE}/api/public/bookings`, { headers: H, data: { ...full, customer: { name: `Guest ${++seq}`, phone }, privacyAccepted: true, expectedTotalSatang: q.data.totalSatang, idempotencyKey: `e2e-key-${Date.now()}-${seq}` } })).json();
  if (!r.data) throw new Error(JSON.stringify(r));
  return r.data;
}
function watch(page) {
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`${page.url()} :: ${m.text()}`); });
  page.on("pageerror", (e) => consoleErrors.push(`${page.url()} :: pageerror ${e.message}`));
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox"] });

// ---------------------------------------------------------------- public (mobile TH)
const mobile = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "th-TH" });
const pm = await mobile.newPage(); watch(pm);
await check("public home shows floating CTA bar + footer contact (mobile TH)", async () => {
  await pm.goto(`${BASE}/th/`);
  const cta = pm.locator(".cta .cta__button");
  await cta.waitFor({ timeout: 10000 });
  if ((await cta.textContent()).trim() !== "จองที่พัก") throw new Error("label " + await cta.textContent());
  if ((await cta.getAttribute("href")) !== "/th/booking") throw new Error("href");
  const box = await pm.locator(".cta").boundingBox();
  if (box.y + box.height < 830) throw new Error("not at the bottom: " + JSON.stringify(box));
  await pm.locator(".site-footer__contact").waitFor();
  await pm.screenshot({ path: `${SHOTS}/g-public-cta-mobile.png`, fullPage: false });
});
await check("CTA hidden on the booking page", async () => {
  await pm.goto(`${BASE}/th/booking`);
  await pm.waitForTimeout(800);
  if (await pm.locator(".cta").count()) throw new Error("cta visible on booking page");
});

// ---------------------------------------------------------------- data via public API
const admin = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 }, locale: "en-US" });
const pa = await admin.newPage(); watch(pa);
const req = admin.request;
const today = day(0);
const A = await book(req, { checkIn: today, checkOut: day(2), stay: { kind: "UNIT", unitId: "dev_house_01" } }, "0811111111");
await book(req, { checkIn: today, checkOut: day(1), stay: { kind: "UNIT", unitId: "dev_vip_01" } }, "0822222222"); // occupies the VIP tent today
const C = await book(req, { checkIn: today, checkOut: day(1), adults: 3, stay: { kind: "CAMPING", tents: 3 } }, "0833333333");
const D = await book(req, { checkIn: day(3), checkOut: day(4), stay: { kind: "UNIT", unitId: "dev_house_02" }, food: [{ optionId: "dev_food_dinner_a", serviceDate: day(3), adults: 2 }] }, "0844444444");

await check("admin login (EN)", async () => {
  await pa.goto(`${BASE}/en/admin/login`);
  await pa.getByLabel("Email or username").fill("admin@example.test");
  await pa.locator("input[autocomplete=current-password]").fill("correct horse battery staple");
  await pa.getByRole("button", { name: "Sign in" }).click();
  await pa.waitForURL(`${BASE}/en/admin`);
});
for (const b of [A, C, D]) {
  const r = await req.post(`${BASE}/api/admin/bookings/${b.bookingCode}/payments`, { headers: H, data: { amountSatang: b.totalSatang, method: "CASH", paidAt: new Date(Date.now() - 60000).toISOString() } });
  if (!r.ok()) console.log("pay failed", await r.text());
}

await check("dashboard KPIs, revenue and arrivals", async () => {
  await pa.goto(`${BASE}/en/admin`);
  await pa.getByText("Check-ins today").waitFor();
  const kpi = pa.locator(".adm-kpi", { hasText: "Check-ins today" }).locator(".adm-kpi__value");
  if ((await kpi.textContent()) !== "3") throw new Error("check-ins " + await kpi.textContent());
  await pa.getByText(A.bookingCode).first().waitFor();
  await pa.getByText("Revenue (paid bookings, by check-in date)").waitFor();
  const tents = pa.locator(".adm-kpi", { hasText: "Tents booked tonight" }).locator(".adm-kpi__value");
  if ((await tents.textContent()) !== "3") throw new Error("tents");
  // 14-day chart: every count is written above its bar (not under it), also for a day with no booking.
  const cols = await pa.locator(".adm-trend__col").evaluateAll((els) => els.map((el) => {
    const n = el.querySelector(".adm-trend__n").getBoundingClientRect();
    const bar = el.querySelector(".adm-trend__bar").getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { above: n.bottom <= bar.top + 1, inside: n.top >= box.top - 1, text: el.querySelector(".adm-trend__n").textContent };
  }));
  if (cols.length !== 14 || cols.some((c) => !c.above || !c.inside)) throw new Error(`chart numbers above the bars: ${JSON.stringify(cols)}`);
  await pa.locator(".adm-trend").screenshot({ path: `${SHOTS}/g-admin-dashboard-trend.png` });
  await pa.screenshot({ path: `${SHOTS}/g-admin-dashboard.png`, fullPage: true });
});

await check("calendar week shows multi-night booking", async () => {
  await pa.goto(`${BASE}/en/admin/calendar`);
  await pa.locator(".adm-cal").waitFor();
  const cells = pa.locator(`.adm-cal a[href="/en/admin/bookings/${A.bookingCode}"]`);
  if ((await cells.count()) < 1) throw new Error("no cells for A");
  await pa.getByText("Bookings in this range").waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-calendar.png`, fullPage: true });
  await pa.getByRole("tab", { name: "Month" }).click();
  await pa.waitForTimeout(500);
  if ((await pa.locator(".adm-cal thead th").count()) < 29) throw new Error("month view columns");
  // On a phone the grid is compact: short rows and a narrow column of units, so more nights fit on screen.
  const size = pa.viewportSize();
  await pa.setViewportSize({ width: 390, height: 844 });
  await pa.waitForTimeout(300);
  const dims = await pa.evaluate(() => {
    const row = document.querySelector(".adm-cal tbody tr");
    const unit = document.querySelector(".adm-cal tbody .adm-cal__unit");
    return { row: row?.getBoundingClientRect().height ?? 0, unit: unit?.getBoundingClientRect().width ?? 0 };
  });
  await pa.screenshot({ path: `${SHOTS}/g-admin-calendar-phone.png` });
  if (dims.row > 44 || dims.unit > 100) throw new Error(`phone calendar not compact: ${JSON.stringify(dims)}`);
  if (size) await pa.setViewportSize(size);
});

await check("calendar: select a whole row of next month, lock it with a reason, then unlock it", async () => {
  await pa.goto(`${BASE}/en/admin/calendar`);
  await pa.getByRole("tab", { name: "Month" }).click();
  await pa.getByRole("button", { name: "Next" }).click();
  await pa.waitForTimeout(500);
  await pa.getByRole("button", { name: /Lock \/ unlock dates/ }).click();
  await pa.getByText(/Shift\+click selects a run/).waitFor();
  const row = pa.locator(".adm-cal tbody tr").first();
  const free = await row.locator('button.adm-cal__pick:not([aria-disabled="true"])').count();
  if (free < 20) throw new Error(`only ${free} selectable cells`);
  await row.locator("th button.adm-cal__headpick").click();
  await pa.getByText(`${free} selected`).waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-calendar-selected.png`, fullPage: true });
  await pa.getByLabel("Reason for the lock").fill("E2E maintenance");
  await pa.getByRole("button", { name: `Lock ${free}`, exact: true }).click();
  await pa.getByText(`Locked ${free} cells`).waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-calendar-locked.png`, fullPage: true });
  if ((await row.locator("td.adm-cal__blocked").count()) !== free) throw new Error("not every cell shows the lock");
  await row.locator("th button.adm-cal__headpick").click();
  await pa.getByRole("button", { name: `Unlock ${free}`, exact: true }).click();
  await pa.getByText(`Unlocked ${free} cells`).waitFor();
  if ((await row.locator("td.adm-cal__blocked").count()) !== 0) throw new Error("locks left behind");
});

await check("calendar: set camping to 23 tents for a week of next month, then back to the default", async () => {
  await pa.goto(`${BASE}/en/admin/calendar`);
  await pa.getByRole("tab", { name: "Month" }).click();
  await pa.getByRole("button", { name: "Next" }).click();
  await pa.waitForTimeout(500);
  await pa.getByRole("button", { name: /Lock \/ unlock dates/ }).click();
  const camp = pa.locator(".adm-cal tbody tr").last();
  const cells = camp.locator("button.adm-cal__pick");
  await cells.nth(2).click();
  await cells.nth(8).click({ modifiers: ["Shift"] });
  await pa.getByText("7 selected").waitFor();
  await pa.getByLabel("Tents per night").fill("23");
  await pa.getByRole("button", { name: "Set tents for 7 nights" }).click();
  await pa.getByText("Tents set for 7 nights").waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-calendar-tents.png`, fullPage: true });
  if ((await camp.getByText(/\/23 tents/).count()) !== 7) throw new Error("7 nights should show 23 tents");
  await cells.nth(2).click();
  await cells.nth(8).click({ modifiers: ["Shift"] });
  await pa.getByRole("button", { name: /Back to default/ }).click();
  await pa.getByText("Tents set for 7 nights").waitFor();
  if ((await camp.getByText(/\/23 tents/).count()) !== 0) throw new Error("not back to default");
});

await check("calendar: lock / unlock works in the Day, Month (this month) and Custom views too; past days are greyed out", async () => {
  const lockBtn = (n) => pa.getByRole("button", { name: `Lock ${n}`, exact: true });
  const unlockBtn = (n) => pa.getByRole("button", { name: `Unlock ${n}`, exact: true });
  // Day view (today): one cell of the last unit.
  await pa.goto(`${BASE}/en/admin/calendar`);
  await pa.getByRole("tab", { name: "Day" }).click();
  await pa.waitForTimeout(400);
  await pa.getByRole("button", { name: /Lock \/ unlock dates/ }).click();
  // Today: the first unit that is free (earlier checks booked some units for today).
  const dayCell = pa.locator(`.adm-cal tbody tr:not(:last-child) button.adm-cal__pick:not([aria-disabled="true"])`).first();
  const dayUnit = await dayCell.getAttribute("aria-label");
  await dayCell.click();
  await pa.getByText("1 selected").waitFor();
  await pa.getByLabel("Reason for the lock").fill("Day view");
  await lockBtn(1).click();
  await pa.getByText("Locked 1 cells").waitFor();
  await pa.getByRole("button", { name: dayUnit, exact: true }).click();
  await unlockBtn(1).click();
  await pa.getByText("Unlocked 1 cells").waitFor();
  await pa.getByRole("button", { name: "Done" }).click();

  // Month view, this month: today's column is scrolled into view; past days are greyed and say why.
  await pa.getByRole("tab", { name: "Month" }).click();
  await pa.waitForTimeout(400);
  await pa.getByRole("button", { name: /Lock \/ unlock dates/ }).click();
  const today = day(0);
  const head = pa.locator(`.adm-cal thead th[data-date="${today}"]`);
  if (!(await head.isVisible())) throw new Error("today's column not visible");
  if (today.slice(8) !== "01") {
    const first = pa.locator(".adm-cal thead th[data-date]").first();
    if (!(await first.getAttribute("class"))?.includes("adm-cal__past")) throw new Error("past day not greyed");
    await first.locator("button").click();
    await pa.getByText(/Can't select this: past days/).waitFor();
    await pa.screenshot({ path: `${SHOTS}/g-admin-calendar-month-past.png` });
  }
  await head.locator("button").click();
  const picked = Number((await pa.locator(".adm-cal__actions strong").textContent()).split(" ")[0]);
  if (!(picked >= 1)) throw new Error("today's column picked nothing");
  await pa.getByRole("button", { name: "Clear selection" }).click();
  await pa.getByRole("button", { name: "Done" }).click();

  // Custom range.
  await pa.getByRole("tab", { name: "Custom" }).click();
  await pa.getByLabel("From").fill(day(40));
  await pa.getByLabel("To").fill(day(44));
  await pa.getByRole("button", { name: "Show", exact: true }).click();
  await pa.locator(`.adm-cal thead th[data-date="${day(40)}"]`).waitFor();
  await pa.getByRole("button", { name: /Lock \/ unlock dates/ }).click();
  const row = pa.locator(".adm-cal tbody tr").first();
  await row.locator("th button.adm-cal__headpick").click();
  await pa.getByText("4 selected").waitFor();
  await pa.getByLabel("Reason for the lock").fill("Custom view");
  await lockBtn(4).click();
  await pa.getByText("Locked 4 cells").waitFor();
  await row.locator("th button.adm-cal__headpick").click();
  await unlockBtn(4).click();
  await pa.getByText("Unlocked 4 cells").waitFor();
});

await check("OTA channels: Super Admin switches iCal on, each unit gets its calendar links, the link serves an .ics; then off", async () => {
  await pa.goto(`${BASE}/en/admin/channels`);
  await pa.getByRole("heading", { name: "OTA channels", exact: true }).waitFor();
  await pa.getByText("iCal is off").waitFor();
  await pa.getByRole("button", { name: "Switch iCal on" }).click();
  const link = pa.getByLabel("Our calendar link (paste into Booking.com)").first();
  await link.waitFor();
  const url = await link.inputValue();
  if (!/\/api\/public\/ical\/[A-Za-z0-9_-]{43}\.ics$/.test(url)) throw new Error(`export link ${url}`);
  const res = await pa.request.get(url);
  if (res.status() !== 200 || !(await res.text()).startsWith("BEGIN:VCALENDAR")) throw new Error(`ics ${res.status()}`);
  await pa.screenshot({ path: `${SHOTS}/g-admin-channels.png`, fullPage: true });
  await pa.getByRole("button", { name: "Switch iCal off" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Switch iCal off" }).click();
  await pa.getByText(/iCal is off — a Super Admin/).waitFor();
  if ((await pa.request.get(url)).status() !== 404) throw new Error("link still served while off");
});

await check("Channex: Super Admin switches it on, tests the account, picks the property and creates every room in Channex", async () => {
  await pa.goto(`${BASE}/en/admin/channels`);
  await pa.getByRole("button", { name: "Switch Channex on" }).click();
  await pa.getByText("Channex account: test (staging.channex.io)").waitFor();
  await pa.getByRole("button", { name: "Test connection" }).click();
  await pa.getByText("Connected — 1 properties in this account").waitFor();
  await pa.getByRole("button", { name: "Use this property" }).click();
  await pa.getByText("Property saved").waitFor();
  await pa.getByRole("button", { name: "Create the rooms in Channex for me" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Create the rooms in Channex for me" }).click();
  await pa.getByText("Created 5").waitFor();
  if ((await pa.locator(".adm-channels__channex tbody tr", { hasText: "Mapped" }).count()) !== 5) throw new Error("not every unit mapped");
  await pa.getByRole("button", { name: "Load rooms from Channex" }).click();
  const pick = pa.getByLabel("Channex room type HOUSE-01");
  await pick.waitFor();
  if (!(await pick.inputValue())) throw new Error("the saved mapping is not shown in the list");
  await pa.getByLabel("OTA price markup (%)").fill("12");
  await pa.getByRole("button", { name: "Save %" }).click();
  await pa.getByText("Markup saved").waitFor();
  await pa.getByRole("button", { name: "Start sending" }).click();
  await pa.getByText(/Last sent .* · OK · \d+ changes/).waitFor();
  await pa.getByRole("heading", { name: "4. Bookings from the OTAs" }).waitFor();
  await pa.getByText("No OTA bookings yet").waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-channex.png`, fullPage: true });
  await pa.getByRole("button", { name: "Stop sending" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Stop sending" }).click();
  await pa.getByRole("button", { name: "Start sending" }).waitFor();
  await pa.getByRole("button", { name: "Switch Channex off" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Switch Channex off" }).click();
  await pa.getByRole("button", { name: "Switch Channex on" }).waitFor();
});

await check("check-in from the booking page", async () => {
  await pa.goto(`${BASE}/en/admin/bookings/${A.bookingCode}`);
  await pa.getByRole("button", { name: "Check in" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Check in" }).click();
  await pa.getByText(`${A.bookingCode}: Check in done`).waitFor();
  await pa.getByRole("button", { name: "Check out" }).waitFor();
});

await check("a future stay: Check in / No-show shown but not pressable before the arrival day", async () => {
  await pa.goto(`${BASE}/en/admin/bookings/${D.bookingCode}`);
  const stay = pa.getByRole("group", { name: "Stay" });
  if (!(await stay.getByRole("button", { name: "Check in" }).isDisabled())) throw new Error("check-in enabled early");
  if (!(await stay.getByRole("button", { name: "No-show" }).isDisabled())) throw new Error("no-show enabled early");
  await stay.getByText(/can be pressed from the arrival day/).waitFor();
});

await check("change dates: green / amber / red days; red shows the nearest free days; the move keeps nights and price and moves the meal", async () => {
  const F = await book(req, { checkIn: day(10), checkOut: day(12), stay: { kind: "UNIT", unitId: "dev_house_02" }, food: [{ optionId: "dev_food_dinner_a", serviceDate: day(10), adults: 2 }] }, "0866666666");
  await book(req, { checkIn: day(14), checkOut: day(15), stay: { kind: "UNIT", unitId: "dev_house_02" } }, "0877777777"); // someone else on day 14
  // Both houses taken on day 20: nothing fits there.
  await book(req, { checkIn: day(20), checkOut: day(21), stay: { kind: "UNIT", unitId: "dev_house_02" } }, "0861231234");
  await book(req, { checkIn: day(20), checkOut: day(21), stay: { kind: "UNIT", unitId: "dev_house_01" } }, "0861231235");
  await pa.goto(`${BASE}/en/admin/bookings/${F.bookingCode}`);
  await pa.getByRole("button", { name: "Change dates" }).click();
  const cal = pa.getByRole("group", { name: "Change dates" });
  const cell = (d) => cal.locator(`button[data-date="${d}"]`);
  const show = async (d) => {
    await cal.locator(".adm-move__grid").waitFor();
    if (!(await cell(d).count())) await cal.getByRole("button", { name: /^Next:/ }).click();
    await cell(d).waitFor();
  };
  await show(day(10));
  if ((await cell(day(10)).getAttribute("data-state")) !== "CURRENT" || !(await cell(day(10)).isDisabled())) throw new Error("current check-in day pickable");
  await cal.getByText("No day picked yet").waitFor();
  // Day 14: its house is taken, House 01 is free — amber, and House 01 is offered.
  await show(day(14));
  const amber = cell(day(14));
  if ((await amber.getAttribute("data-state")) !== "OTHER_UNITS" || (await amber.isDisabled())) throw new Error(`day 14: ${await amber.getAttribute("data-state")}`);
  if (!/adm-move__day--other/.test(await amber.getAttribute("class"))) throw new Error("other-room day not amber");
  await amber.click();
  await cal.getByText(/The booked room is not free that day/).waitFor();
  const roomSelect = cal.locator("select[id^=move-room-]");
  if ((await roomSelect.inputValue()) !== "dev_house_01") throw new Error(`suggested ${await roomSelect.inputValue()}`);
  await pa.screenshot({ path: `${SHOTS}/g-admin-move-other-room.png`, fullPage: true });
  // Day 20: no house free — red, and the nearest free days to pick from.
  await show(day(19));
  await cell(day(20)).waitFor();
  const red = cell(day(20));
  if ((await red.getAttribute("data-state")) !== "TAKEN") throw new Error(`day 20: ${await red.getAttribute("data-state")}`);
  if (!/adm-move__day--taken/.test(await red.getAttribute("class"))) throw new Error("taken day not red");
  await red.click();
  await cal.getByText("No room is free for this stay on the day picked").waitFor();
  await cal.getByText("Nearest free days", { exact: true }).waitFor();
  const nearest = cal.locator(".adm-move__nearest button");
  if ((await nearest.count()) < 1) throw new Error("no nearest days");
  await pa.screenshot({ path: `${SHOTS}/g-admin-move-nearest.png`, fullPage: true });
  await nearest.first().click();
  await cal.locator("select[id^=move-room-]").waitFor();
  await show(day(16));
  const green = cell(day(16));
  if ((await green.getAttribute("data-state")) !== "OK" || (await green.isDisabled())) throw new Error("free day not pickable");
  if (!/adm-move__day--ok/.test(await green.getAttribute("class"))) throw new Error("free day not green");
  await green.click();
  if ((await green.getAttribute("aria-pressed")) !== "true") throw new Error("not picked");
  await cal.getByText(/^New stay: .* \(2 nights\)$/).waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-move-dates.png`, fullPage: true });
  await cal.getByRole("button", { name: "Move to these dates" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Move to these dates" }).click();
  await pa.getByText(/^Dates changed: /).waitFor();
  const after = (await (await req.get(`${BASE}/api/admin/bookings/${F.bookingCode}`)).json()).data;
  if (after.checkIn !== day(16) || after.checkOut !== day(18) || after.nights !== 2) throw new Error(`dates ${after.checkIn} → ${after.checkOut}`);
  if (after.totalSatang !== F.totalSatang) throw new Error("price changed");
  if (after.food.map((f) => f.serviceDate).join() !== day(16)) throw new Error(`meal ${after.food.map((f) => f.serviceDate)}`);
  await pa.getByText("Prices as booked, for the original dates. The dates changed; the price did not.").waitFor();
  // Day 14 again (its house taken): moved to House 01 instead — the booking names the new house, price as booked.
  await pa.getByRole("button", { name: "Change dates" }).click();
  await show(day(14));
  await cell(day(14)).click();
  await cal.locator("select[id^=move-room-]").waitFor();
  await cal.getByRole("button", { name: "Move to these dates" }).click();
  await pa.locator("dialog[open]").getByText(/Room change: .* → /).waitFor();
  await pa.locator("dialog[open]").getByRole("button", { name: "Move to these dates" }).click();
  await pa.getByText(/^Dates changed: /).waitFor();
  const roomMoved = (await (await req.get(`${BASE}/api/admin/bookings/${F.bookingCode}`)).json()).data;
  if (roomMoved.checkIn !== day(14) || roomMoved.items[0].unitId !== "dev_house_01") throw new Error(`room ${roomMoved.items[0].unitId} ${roomMoved.checkIn}`);
  if (roomMoved.totalSatang !== F.totalSatang) throw new Error("price changed with the room");
  // Its old nights are free again: another guest can book day 10.
  await book(req, { checkIn: day(10), checkOut: day(11), stay: { kind: "UNIT", unitId: "dev_house_02" } }, "0888888888");
  // Thai, on a phone: the calendar fits the screen.
  await pa.setViewportSize({ width: 390, height: 844 });
  await pa.goto(`${BASE}/th/admin/bookings/${F.bookingCode}`);
  await pa.getByRole("button", { name: "เปลี่ยนวันเข้าพัก" }).click();
  await pa.locator(".adm-move__grid").waitFor();
  const grid = await pa.locator(".adm-move__grid").boundingBox();
  if (grid.x < 0 || grid.x + grid.width > 390) throw new Error(`calendar off screen ${JSON.stringify(grid)}`);
  await pa.locator(".adm-move").screenshot({ path: `${SHOTS}/g-admin-move-dates-th-mobile.png` });
  await pa.setViewportSize({ width: 1440, height: 900 });
});

await check("change house: the houses are listed by name (current / free / not free); the booking moves there, dates and price as booked", async () => {
  const G = await book(req, { checkIn: day(33), checkOut: day(35), stay: { kind: "UNIT", unitId: "dev_house_02" } }, "0861110001");
  await pa.goto(`${BASE}/en/admin/bookings/${G.bookingCode}`);
  await pa.getByRole("button", { name: "Change house" }).click();
  const panel = pa.getByRole("group", { name: "Change house" });
  const options = panel.locator(".adm-room__option");
  await options.first().waitFor();
  if ((await options.count()) !== 2) throw new Error(`houses listed: ${await options.count()}`);
  await options.nth(0).getByText("current").waitFor(); // its own house first
  await options.nth(1).getByText("free").waitFor();
  if (!(await panel.getByRole("button", { name: "Save the change" }).isDisabled())) throw new Error("save enabled with nothing chosen");
  const target = (await options.nth(1).locator(".adm-room__name").innerText()).trim();
  await options.nth(1).locator("input").check();
  await panel.getByText(/the booked price stays/).waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-change-house.png`, fullPage: true });
  await panel.getByRole("button", { name: "Save the change" }).click();
  await pa.locator("dialog[open]").getByText(new RegExp(` → ${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} — the dates and the booked price stay`)).waitFor();
  await pa.locator("dialog[open]").getByRole("button", { name: "Save the change" }).click();
  await pa.getByText(/^Accommodation changed: /).waitFor();
  const after = (await (await req.get(`${BASE}/api/admin/bookings/${G.bookingCode}`)).json()).data;
  if (after.items[0].unitId !== "dev_house_01" || after.items[0].name !== target) throw new Error(`house ${after.items[0].unitId} ${after.items[0].name}`);
  if (after.checkIn !== day(33) || after.checkOut !== day(35) || after.totalSatang !== G.totalSatang) throw new Error("dates or price changed");
  await pa.getByRole("group", { name: "Change house" }).waitFor({ state: "detached" });
  // The house it left is free again: another guest books it; then it shows as not free and cannot be chosen.
  await book(req, { checkIn: day(34), checkOut: day(35), stay: { kind: "UNIT", unitId: "dev_house_02" } }, "0861110002");
  await pa.setViewportSize({ width: 390, height: 844 });
  await pa.goto(`${BASE}/th/admin/bookings/${G.bookingCode}`);
  await pa.getByRole("button", { name: "เปลี่ยนบ้าน" }).click();
  const th = pa.getByRole("group", { name: "เปลี่ยนบ้าน" });
  const busy = th.locator(".adm-room__option--busy");
  await busy.getByText("ไม่ว่าง").waitFor();
  if (!(await busy.locator("input").isDisabled())) throw new Error("a taken house can be chosen");
  await th.getByText("ไม่มีที่พักอื่นว่างในวันเข้าพักนี้").waitFor();
  const box = await th.boundingBox();
  if (box.x < 0 || box.x + box.width > 390) throw new Error(`panel off screen ${JSON.stringify(box)}`);
  await th.screenshot({ path: `${SHOTS}/g-admin-change-house-th-mobile.png` });
  await pa.setViewportSize({ width: 1440, height: 900 });
});

await check("dashboard arrivals: check in straight from the list; bookings list: check out from the row", async () => {
  await pa.goto(`${BASE}/en/admin`);
  await pa.getByRole("button", { name: `Check in ${C.bookingCode}` }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Check in" }).click();
  await pa.getByText(`${C.bookingCode}: Check in done`).waitFor();
  await pa.getByRole("button", { name: `Check in ${C.bookingCode}` }).waitFor({ state: "detached" });
  // Arrivals offer check-in / no-show only: a guest just checked in is not one click from checking out.
  if (await pa.getByRole("button", { name: `Check out ${C.bookingCode}` }).count()) throw new Error("check-out offered in arrivals");
  await pa.screenshot({ path: `${SHOTS}/g-admin-dashboard-stay.png`, fullPage: true });
  // The calendar says who is in tonight: checked in vs still to come.
  await pa.goto(`${BASE}/en/admin/calendar`);
  const tonight = pa.locator(".calp-tonight");
  await tonight.getByText(/checked in/).first().waitFor();
  if (!/\d+ of \d+/.test(await tonight.innerText())) throw new Error("no 'n of total' in tonight's summary");
  await tonight.screenshot({ path: `${SHOTS}/g-admin-calendar-tonight.png` });
  // The calendar's bookings list has the same stay buttons as the bookings list.
  await pa.locator(".calp-list tr", { hasText: C.bookingCode }).getByRole("button", { name: `Check out ${C.bookingCode}` }).waitFor();

  await pa.goto(`${BASE}/en/admin/bookings`);
  const row = pa.locator("tbody tr", { hasText: C.bookingCode });
  await row.getByRole("button", { name: `Check out ${C.bookingCode}` }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Check out" }).click();
  await pa.getByText(`${C.bookingCode}: Check out done`).waitFor();
  await row.getByText("Checked out").waitFor();
  // Not paid yet: no stay buttons on that row.
  if (await pa.locator("tbody tr", { hasText: "0822222222" }).getByRole("button").count()) throw new Error("buttons on an unpaid booking");
  await pa.screenshot({ path: `${SHOTS}/g-admin-bookings-stay.png`, fullPage: true });
});

await check("payments list", async () => {
  await pa.goto(`${BASE}/en/admin/payments`);
  await pa.getByText(C.bookingCode).waitFor();
  if ((await pa.locator("tbody tr").count()) !== 3) throw new Error("rows " + await pa.locator("tbody tr").count());
});

await check("kitchen orders: confirm → preparing with note", async () => {
  await pa.goto(`${BASE}/en/admin/food-orders`);
  await pa.getByLabel("Service date").fill(day(3));
  await pa.getByText(D.bookingCode).waitFor();
  await pa.getByRole("button", { name: "Next: Confirmed" }).click();
  await pa.getByRole("button", { name: "Next: Preparing" }).waitFor();
  await pa.getByPlaceholder("Kitchen note").fill("No peanuts");
  await pa.getByRole("button", { name: "Save note" }).click();
  await pa.getByText("Saved").first().waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-kitchen.png`, fullPage: true });
});

await check("kitchen orders: by month, by year and a chosen range", async () => {
  await pa.goto(`${BASE}/en/admin/food-orders`);
  await pa.locator('select[name="range"]').selectOption("month");
  await pa.getByLabel("Month", { exact: true }).fill(day(3).slice(0, 7));
  await pa.getByText(D.bookingCode).first().waitFor();
  await pa.locator(".adm-orders-sum").getByText(/orders? on \d+ days?/).waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-kitchen-month.png`, fullPage: true });
  await pa.getByRole("button", { name: "This month" }).waitFor();
  await pa.locator('select[name="range"]').selectOption("year");
  await pa.getByRole("button", { name: "This year" }).waitFor();
  await pa.locator('select[name="year"]').selectOption(day(3).slice(0, 4));
  await pa.getByText(D.bookingCode).first().waitFor();
  await pa.locator('select[name="range"]').selectOption("custom");
  await pa.getByLabel("From").fill(day(3));
  await pa.getByLabel("To", { exact: true }).fill(day(4));
  await pa.getByText(D.bookingCode).first().waitFor();
  await pa.getByLabel("From").fill(day(40));
  await pa.getByLabel("To", { exact: true }).fill(day(41));
  await pa.getByText("No food orders in this period").waitFor();
  await pa.locator('select[name="range"]').selectOption("day");
  await pa.getByLabel("Service date").waitFor();
});

await check("food menu: add a dish, capacity grid", async () => {
  await pa.goto(`${BASE}/en/admin/food`);
  await pa.getByRole("button", { name: "+ Add dish" }).click();
  await pa.getByLabel("Meal category").selectOption({ label: "Dinner" });
  await pa.getByLabel("Code").fill("DINNER_E2E");
  await pa.getByLabel("Price (THB)").fill("320");
  await pa.getByLabel("Status").selectOption("ACTIVE");
  await pa.getByLabel("Name").fill("ชุดอาหารเย็นพิเศษ");
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("ชุดอาหารเย็นพิเศษ").waitFor();
  await pa.getByRole("tab", { name: "Daily capacity" }).click();
  await pa.locator(".adm-captable").waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-food-capacity.png`, fullPage: true });
});

await check("food category: code \"001\" is explained at the field; empty code is made by the system", async () => {
  await pa.goto(`${BASE}/th/admin/food`);
  await pa.getByRole("tab", { name: "หมวดอาหาร" }).click();
  await pa.getByRole("button", { name: "+ เพิ่มหมวด" }).click();
  const code = pa.getByLabel("รหัส (ไม่บังคับ)");
  await pa.getByText("เว้นว่างได้ ระบบสร้างให้ · ถ้ากรอกเอง: ตัวอักษรภาษาอังกฤษ A–Z และ _ เท่านั้น").waitFor();
  await code.fill("001");
  await pa.getByLabel("ชื่อ").first().fill("ของว่างยามดึก");
  await pa.getByRole("button", { name: "บันทึก" }).first().click();
  await pa.locator(".adm-field__error", { hasText: "รหัสหมวดใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ A–Z และ _" }).waitFor();
  await code.fill("late night");
  if (await code.inputValue() !== "LATE_NIGHT") throw new Error(`typed code tidied: ${await code.inputValue()}`);
  await code.fill("");
  await pa.getByRole("button", { name: "บันทึก" }).first().click();
  await pa.getByText("ของว่างยามดึก").first().waitFor();
  const cats = await (await req.get(`${BASE}/api/admin/cms/foodCategory`)).json();
  const made = (cats.data ?? []).find((c) => c.translations?.th?.name === "ของว่างยามดึก");
  if (!made || !/^CATEGORY(_[A-Z]+)?$/.test(made.code)) throw new Error(`auto code: ${JSON.stringify(made?.code)}`);
});

await check("home slide: upload, publish, visible in public API", async () => {
  await pa.goto(`${BASE}/en/admin/content-home`);
  await pa.getByRole("button", { name: "+ Add slide" }).click();
  await pa.locator("input[type=file]").first().setInputFiles(`${DIR}/slide.png`);
  await pa.locator(".adm-imagefield__preview img").first().waitFor();
  await pa.getByLabel("Title", { exact: true }).fill("ยินดีต้อนรับสู่ภูผาซากุระ");
  await pa.getByLabel("Button 1 link").fill("javascript:alert(1)");
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("Invalid link (use a /site-path or https://)").first().waitFor();
  await pa.getByLabel("Button 1 link").fill("/th/booking");
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("ยินดีต้อนรับสู่ภูผาซากุระ").waitFor();
  await pa.getByRole("button", { name: "Publish" }).first().click();
  await pa.getByText("Published", { exact: true }).first().waitFor();
  const home = await (await req.get(`${BASE}/api/public/home?lang=th`)).json();
  if (home.data.slides.length !== 1) throw new Error("public slides " + home.data.slides.length);
  await pa.screenshot({ path: `${SHOTS}/g-admin-home-slides.png`, fullPage: true });
});

await check("photo upload from a browser whose canvas cannot write WebP (Safari): still WebP, by the WebAssembly encoder", async () => {
  const px = await admin.newPage(); watch(px);
  // Safari's canvas ignores "image/webp" and answers PNG.
  await px.addInitScript(() => {
    const off = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = function (o) { return off.call(this, o?.type === "image/webp" ? { ...o, type: "image/png" } : o); };
    const tb = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (cb, type, q) { return tb.call(this, cb, type === "image/webp" ? "image/png" : type, q); };
  });
  await px.goto(`${BASE}/en/admin/content-home`);
  await px.getByRole("button", { name: "+ Add slide" }).click();
  const uploaded = px.waitForResponse((r) => r.url().endsWith("/api/admin/media") && r.request().method() === "POST");
  await px.locator("input[type=file]").first().setInputFiles(`${DIR}/slide.png`);
  const asset = (await (await uploaded).json()).data;
  if (asset.mimeType !== "image/webp") throw new Error(`main: ${asset.mimeType}`);
  if (asset.width !== 1600) throw new Error(`width ${asset.width}`);
  const widths = asset.variants.map((v) => v.width).sort((a, b) => a - b);
  if (widths.join() !== "640,1024") throw new Error(`renditions ${widths.join()}`);
  if (!asset.variants.every((v) => v.url.endsWith(".webp"))) throw new Error("a rendition is not WebP");
  await px.close();
});

await check("logo: a large one is scaled to 512 px WebP, a small light one is kept exactly as uploaded", async () => {
  await pa.goto(`${BASE}/en/admin/settings-branding`);
  let uploaded = pa.waitForResponse((r) => r.url().endsWith("/api/admin/media") && r.request().method() === "POST");
  await pa.locator("input[type=file]").first().setInputFiles(`${DIR}/slide.png`); // 1600 px wide
  let asset = (await (await uploaded).json()).data;
  if (asset.mimeType !== "image/webp" || asset.width !== 512) throw new Error(`large: ${asset.mimeType} ${asset.width}`);
  await pa.goto(`${BASE}/en/admin/settings-branding`);
  uploaded = pa.waitForResponse((r) => r.url().endsWith("/api/admin/media") && r.request().method() === "POST");
  await pa.locator("input[type=file]").first().setInputFiles(`${DIR}/logo.png`); // 480 px, a few kB
  asset = (await (await uploaded).json()).data;
  if (asset.mimeType !== "image/png" || asset.width !== 480) throw new Error(`small: ${asset.mimeType} ${asset.width}`);
});

await check("gallery: multi-upload two images, publish one", async () => {
  await pa.goto(`${BASE}/en/admin/content-gallery`);
  await pa.locator("input[type=file][multiple]").setInputFiles([`${DIR}/g1.png`, `${DIR}/g2.png`]);
  await pa.locator(".adm-cmsitem").nth(1).waitFor({ timeout: 10000 });
  await pa.getByRole("button", { name: "Publish" }).first().click();
  await pa.getByText("Published", { exact: true }).first().waitFor();
  const g = await (await req.get(`${BASE}/api/public/gallery?lang=en`)).json();
  if (g.data.images.length !== 1) throw new Error("public images " + g.data.images.length);
  await pa.screenshot({ path: `${SHOTS}/g-admin-gallery.png`, fullPage: true });
});

await check("gallery category (TH): a slug typed with capitals and spaces is tidied to house-01; Thai is explained", async () => {
  await pa.goto(`${BASE}/th/admin/content-gallery`);
  await pa.getByRole("tab", { name: "หมวด", exact: true }).click();
  await pa.getByRole("button", { name: "+ เพิ่มหมวด" }).click();
  const slug = pa.getByLabel("Slug (ภาษาอังกฤษตัวเล็ก ตัวเลข และ -)");
  await pa.getByText("เช่น house-01 · เว้นวรรคจะเปลี่ยนเป็น - และตัวพิมพ์ใหญ่เป็นตัวเล็กให้อัตโนมัติ").waitFor();
  await slug.fill("บ้านพัก");
  await pa.getByLabel("ชื่อ").first().fill("บ้านพัก");
  await pa.getByRole("button", { name: "บันทึก" }).first().click();
  await pa.locator(".adm-field__error", { hasText: "Slug ใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ a–z ตัวเลข 0–9 และขีด -" }).waitFor();
  await slug.fill("");
  await slug.pressSequentially(" House 01 ");
  await slug.blur();
  if ((await slug.inputValue()) !== "house-01") throw new Error(`slug shown as ${JSON.stringify(await slug.inputValue())}`);
  await pa.getByRole("button", { name: "บันทึก" }).first().click();
  await pa.getByText("/house-01").waitFor();
  const cats = await (await req.get(`${BASE}/api/admin/cms/galleryCategory`)).json();
  if (!(cats.data ?? []).some((cat) => cat.slug === "house-01")) throw new Error("not saved as house-01");
});

await check("gallery (TH): a published image in a draft category is flagged; publishing the category from the images tab shows it on the site", async () => {
  const cats = (await (await req.get(`${BASE}/api/admin/cms/galleryCategory`)).json()).data;
  const house = cats.find((x) => x.slug === "house-01");
  if (!house || house.status !== "DRAFT") throw new Error("house-01 draft category missing");
  const onSite = async () => (await (await req.get(`${BASE}/api/public/gallery?lang=th`)).json()).data.images.filter((i) => i.categorySlug === "house-01").length;
  await pa.goto(`${BASE}/th/admin/content-gallery`);
  await pa.getByText("รูปจะแสดงบนหน้าคลังภาพเมื่อเผยแพร่ทั้งรูปและหมวดของรูปแล้ว", { exact: false }).waitFor();
  await pa.locator("label.adm-field--inline", { hasText: "หมวด" }).locator("select").selectOption(house.id);
  await pa.getByText("หมวด “บ้านพัก” ยังไม่เผยแพร่ — รูปในหมวดนี้ยังไม่แสดงบนหน้าเว็บ แม้รูปจะเผยแพร่แล้ว").waitFor();
  await pa.locator("input[type=file][multiple]").setInputFiles([`${DIR}/g1.png`]);
  await pa.locator(".adm-cmsitem").first().waitFor({ timeout: 10000 });
  await pa.locator(".adm-cmsitem").first().getByRole("button", { name: "เผยแพร่", exact: true }).click();
  await pa.getByText("บ้านพัก · ปกติ · หมวดยังไม่เผยแพร่ จึงยังไม่แสดงบนเว็บ").waitFor();
  if ((await onSite()) !== 0) throw new Error("image of a draft category on the site");
  await pa.getByRole("button", { name: "เผยแพร่หมวด “บ้านพัก”" }).click();
  await pa.getByText(/^เผยแพร่หมวด “บ้านพัก” แล้ว/).waitFor();
  await pa.getByText("บ้านพัก · ปกติ", { exact: true }).waitFor();
  if ((await onSite()) !== 1) throw new Error("image not on the site after publishing its category");
  await pa.screenshot({ path: `${SHOTS}/g-admin-gallery-category-published.png`, fullPage: true });
});

await check("branding: upload logo → public header shows it", async () => {
  await pa.goto(`${BASE}/en/admin/settings-branding`);
  await pa.locator("input[type=file]").first().setInputFiles(`${DIR}/logo.png`);
  await pa.locator(".adm-imagefield__preview img").first().waitFor();
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("Saved").first().waitFor();
  const site = await (await req.get(`${BASE}/api/public/site?lang=en`)).json();
  if (!site.data.logo.main) throw new Error("no logo");
  // The app icon (install on phones) is made from the new logo by the browser, then used by the manifest.
  await pa.getByText("App icon saved").waitFor();
  await pa.locator(".brand-appicon__img").evaluate((img) => img.complete || new Promise((r) => { img.onload = r; }));
  await pa.locator(".brand-appicon").screenshot({ path: `${SHOTS}/g-admin-app-icon.png` });
  const manifest = await (await req.get(`${BASE}/manifest.webmanifest?app=admin&lang=en`)).json();
  if (manifest.icons?.[0]?.sizes !== "512x512") throw new Error("manifest icon " + JSON.stringify(manifest.icons));
  const png = await req.get(new URL(manifest.icons[0].src, BASE).toString());
  if (png.headers()["content-type"] !== "image/png") throw new Error("icon type " + png.headers()["content-type"]);
});

await check("theme: Sakura preset → draft → publish → public colours", async () => {
  await pa.goto(`${BASE}/en/admin/settings-theme`);
  await pa.getByRole("button", { name: "Sakura", exact: true }).click();
  await pa.getByRole("button", { name: "Save draft" }).click();
  await pa.getByText("Saved").first().waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-theme.png`, fullPage: true });
  await pa.getByRole("button", { name: "Publish theme" }).click();
  await pa.locator("dialog[open]").getByRole("button", { name: "Publish theme" }).click();
  await pa.getByText("Published").first().waitFor();
  const p2 = await admin.newPage(); watch(p2);
  await p2.goto(`${BASE}/en/`);
  await p2.locator(".site-header, header").first().waitFor();
  await p2.waitForTimeout(800);
  const primary = await p2.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-primary").trim());
  if (primary !== "#b0476b") throw new Error("primary " + primary);
  await p2.screenshot({ path: `${SHOTS}/g-public-sakura.png` });
  await p2.close();
});

await check("theme preview mode on the live site (draft, admins only)", async () => {
  await pa.goto(`${BASE}/en/admin/settings-theme`);
  await pa.getByRole("button", { name: "Dark", exact: true }).click();
  await pa.getByRole("button", { name: "Save draft" }).click();
  await pa.getByText("Saved").first().waitFor();
  const p3 = await admin.newPage(); watch(p3);
  await p3.goto(`${BASE}/en/?themePreview=1`);
  await p3.getByText("Previewing the draft theme (admins only)").waitFor();
  await p3.waitForTimeout(500);
  const bg = await p3.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-background").trim());
  if (bg !== "#111614") throw new Error("preview bg " + bg);
  await p3.screenshot({ path: `${SHOTS}/g-public-preview-dark.png` });
  await p3.getByRole("button", { name: "Exit preview" }).click();
  await p3.waitForTimeout(300);
  const bg2 = await p3.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-background").trim());
  if (bg2 === "#111614") throw new Error("still preview");
  await p3.close();
  // A visitor without a session never sees the draft.
  const anon = await browser.newContext({ ignoreHTTPSErrors: true }); const p4 = await anon.newPage();
  await p4.goto(`${BASE}/en/?themePreview=1`);
  await p4.waitForTimeout(1200);
  if (await p4.getByText("Previewing the draft theme").count()) throw new Error("anon saw preview");
  await anon.close();
});

await check("booking CTA settings change the public button", async () => {
  await pa.goto(`${BASE}/en/admin/settings-booking-cta`);
  await pa.getByRole("tab", { name: "EN" }).click();
  await pa.getByLabel("Button text (EN)").fill("Reserve your stay");
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("Saved").first().waitFor();
  const p5 = await admin.newPage(); watch(p5);
  await p5.goto(`${BASE}/en/gallery`);
  await p5.locator(".cta__button").getByText("Reserve your stay").waitFor();
  await p5.screenshot({ path: `${SHOTS}/g-public-cta-desktop.png` });
  await p5.close();
});

await check("marketing: CAPI cannot be enabled without the Cloudflare secret", async () => {
  await pa.goto(`${BASE}/en/admin/capi`);
  await pa.getByLabel("Enable CAPI (server-side)").check();
  await pa.getByLabel("Pixel ID (digits)").fill("123456789012");
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText("META_CAPI_ACCESS_TOKEN is not set in Cloudflare Secrets").first().waitFor();
});

await check("SEO: save title; redirect to reserved path refused", async () => {
  await pa.goto(`${BASE}/en/admin/seo`);
  await pa.getByRole("tab", { name: "Gallery" }).click();
  await pa.getByLabel("SEO title (aim for ≤ 60 characters)").fill("แกลเลอรีภาพ");
  await pa.getByRole("button", { name: "Save" }).first().click();
  await pa.getByText("Saved").first().waitFor();
  await pa.getByRole("button", { name: "+ Add redirect" }).click();
  await pa.getByLabel("From path").fill("/admin/users");
  await pa.getByLabel("To path").fill("/th/");
  await pa.getByRole("button", { name: "Save" }).last().click();
  await pa.getByText("This path is reserved by the system").first().waitFor();
  await pa.screenshot({ path: `${SHOTS}/g-admin-seo.png`, fullPage: true });
});

await check("Administration → Menu: hide the Marketing group and Kitchen report for everyone, then show them again", async () => {
  await pa.goto(`${BASE}/en/admin/admin-menu`);
  await pa.getByRole("heading", { name: "Admin menu" }).waitFor();
  const nav = pa.getByRole("navigation", { name: "Admin navigation" });
  await nav.getByRole("button", { name: "Marketing" }).waitFor();
  // The start page and this page cannot be unticked.
  if (!(await pa.getByRole("checkbox", { name: "Dashboard · Always shown" }).isDisabled())) throw new Error("dashboard hideable");
  if (!(await pa.getByRole("checkbox", { name: "Admin menu · Always shown" }).isDisabled())) throw new Error("menu page hideable");
  await pa.getByRole("group", { name: "Marketing" }).getByLabel("Show the whole group").uncheck();
  await pa.getByRole("group", { name: "Food" }).getByLabel("Kitchen report").uncheck();
  await pa.getByText("35 of 39 items shown").waitFor();
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText(/Menu saved/).waitFor();
  await nav.getByRole("button", { name: "Marketing" }).waitFor({ state: "detached" });
  await pa.screenshot({ path: `${SHOTS}/g-admin-menu.png`, fullPage: true });
  // For everyone, after a reload too; the pages themselves still open for people allowed to see them.
  await pa.goto(`${BASE}/en/admin/kitchen`);
  await pa.getByRole("heading", { name: "Kitchen report" }).first().waitFor();
  if (await nav.getByRole("link", { name: "Kitchen report" }).count()) throw new Error("kitchen still in the menu");
  await nav.getByRole("link", { name: "Food orders" }).waitFor();
  if (await nav.getByRole("button", { name: "Marketing" }).count()) throw new Error("marketing back after reload");
  await pa.goto(`${BASE}/en/admin/admin-menu`);
  await pa.getByRole("button", { name: "Show every item" }).click();
  await pa.getByRole("button", { name: "Save" }).click();
  await pa.getByText(/Menu saved/).waitFor();
  await nav.getByRole("button", { name: "Marketing" }).waitFor();
});

await check("website settings + booking rules", async () => {
  await pa.goto(`${BASE}/en/admin/settings-website`);
  await pa.getByLabel("Payment hold (minutes)").fill("45");
  await pa.locator("form", { hasText: "Booking rules" }).getByRole("button", { name: "Save" }).click();
  await pa.getByText("Saved").first().waitFor();
});

await check("houses list: change the status from the list (draft / bookable / closed / maintenance)", async () => {
  const p = await pa.context().newPage();
  await p.goto(`${BASE}/th/admin/houses`);
  const pick = p.locator("select.adm-statuspick").first();
  await pick.waitFor();
  const before = await pick.inputValue();
  const label = await pick.getAttribute("aria-label");
  const saved = p.waitForResponse((r) => r.request().method() === "PATCH" && /\/api\/admin\/accommodations\//.test(r.url()));
  await pick.selectOption({ label: "ปิดปรับปรุง" });
  if ((await saved).status() !== 200) throw new Error("status saved");
  // Still there after a reload: it was stored, not only shown.
  await p.reload();
  const again = p.getByLabel(label);
  await again.waitFor();
  if (await again.inputValue() !== "MAINTENANCE") throw new Error(`stored: ${await again.inputValue()}`);
  if (SHOTS) await p.locator(".adm-unitlist").screenshot({ path: `${SHOTS}/houses-status.png` });
  await again.selectOption(before);
  await p.waitForResponse((r) => r.request().method() === "PATCH");
  await p.close();
});

await check("amenities: add several in a row (form stays open), saved to the house, errors next to the field", async () => {
  const p = await pa.context().newPage();
  // 409 for the deliberately taken code (and the automatic retry) is expected here; anything else is not.
  p.on("console", (m) => { if (m.type() === "error" && !/status of 409/.test(m.text())) consoleErrors.push(`${p.url()} :: ${m.text()}`); });
  await p.goto(`${BASE}/th/admin/houses/dev_house_01`);
  const card = p.locator(".adm-card", { has: p.getByRole("heading", { name: "สิ่งอำนวยความสะดวก", level: 2 }) });
  await card.waitFor();
  await card.getByRole("button", { name: "+ เพิ่มรายการใหม่" }).click();
  const form = card.getByRole("form", { name: "เพิ่มสิ่งอำนวยความสะดวกใหม่" });
  const thai = form.getByLabel("ชื่อ (ไทย)");
  await thai.waitFor();
  if (!(await thai.evaluate((el) => el === document.activeElement))) throw new Error("focus in the first field");
  const add = async (th, en, code) => {
    await thai.fill(th);
    await form.getByLabel("ชื่อ (English)").fill(en);
    await form.getByLabel("รหัส (ไม่บังคับ)").fill(code);
    await form.getByRole("button", { name: "เพิ่ม", exact: true }).click();
  };
  // 1st, 2nd (Thai only → automatic code), 3rd (English "WiFi" → code "wifi" is taken by the seed → wifi_2): no reopening.
  await add("ที่จอดรถ", "Parking", "");
  await form.getByText("เพิ่ม “ที่จอดรถ” และเลือกให้ที่พักนี้แล้ว").waitFor();
  if (await thai.inputValue() !== "") throw new Error("form emptied for the next one");
  if (!(await thai.evaluate((el) => el === document.activeElement))) throw new Error("focus back in the first field");
  await add("สระว่ายน้ำ", "", "");
  await form.getByText("เพิ่ม “สระว่ายน้ำ” และเลือกให้ที่พักนี้แล้ว").waitFor();
  await add("ไวไฟความเร็วสูง", "WiFi", "");
  await form.getByText("เพิ่ม “ไวไฟความเร็วสูง” และเลือกให้ที่พักนี้แล้ว").waitFor();
  for (const name of ["ที่จอดรถ", "สระว่ายน้ำ", "ไวไฟความเร็วสูง"]) {
    if (!(await card.getByRole("checkbox", { name }).isChecked())) throw new Error(`${name} ticked`);
  }
  // A typed code that is taken: the message is at the code field, the form keeps what was typed.
  await add("ที่จอดรถในร่ม", "", "parking");
  await form.getByText("รหัสนี้ถูกใช้แล้ว").waitFor();
  if (await thai.inputValue() !== "ที่จอดรถในร่ม") throw new Error("typed name kept after an error");
  // Missing Thai name: message at the Thai field, nothing sent.
  await thai.fill("");
  await form.getByRole("button", { name: "เพิ่ม", exact: true }).click();
  await form.getByText("ต้องมีภาษาไทย").waitFor();
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/amenities-add.png` });
  // Saved to the house (not only ticked on screen).
  await p.reload();
  await card.waitFor();
  for (const name of ["ที่จอดรถ", "สระว่ายน้ำ", "ไวไฟความเร็วสูง"]) {
    if (!(await card.getByRole("checkbox", { name }).isChecked())) throw new Error(`${name} saved`);
  }
  // Rename one (✎): the new name everywhere; delete another (🗑): the question says how many stays tick it.
  await card.getByRole("button", { name: "แก้ไข: สระว่ายน้ำ" }).click();
  const edit = card.getByRole("form", { name: "แก้ไข “สระว่ายน้ำ”" });
  await edit.getByLabel("ชื่อ (ไทย)").fill("สระว่ายน้ำกลางแจ้ง");
  await edit.getByLabel("ชื่อ (English)").fill("Outdoor pool");
  await edit.getByRole("button", { name: "บันทึกชื่อ" }).click();
  await card.getByText("แก้ไข “สระว่ายน้ำกลางแจ้ง” แล้ว").waitFor();
  if (!(await card.getByRole("checkbox", { name: "สระว่ายน้ำกลางแจ้ง" }).isChecked())) throw new Error("renamed, still ticked");
  await card.getByRole("button", { name: "ลบ: ที่จอดรถ", exact: true }).click();
  const dialog = p.locator("dialog[open]");
  await dialog.getByText(/ลบ “ที่จอดรถ” ออกจากรายการ\? ที่พักที่เลือกรายการนี้อยู่ 1 หลัง/).waitFor();
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/amenities-delete.png` });
  await dialog.getByRole("button", { name: "ลบ", exact: true }).click();
  await card.getByText("ลบ “ที่จอดรถ” แล้ว").waitFor();
  await p.reload();
  await card.waitFor();
  if (await card.getByRole("checkbox", { name: "ที่จอดรถ", exact: true }).count()) throw new Error("deleted item still listed");
  if (!(await card.getByRole("checkbox", { name: "สระว่ายน้ำกลางแจ้ง" }).isChecked())) throw new Error("rename saved");
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/amenities-edit.png` });
  await p.close();
});

await check("camping: owner offers a tarp area; a guest books dates, 2 adults + 1 child, 1 tent + tarp on a phone; admin sees it", async () => {
  // Owner (EN admin): Camping → tarp area on, ฿150 per area per night, 2 areas per night.
  const p = await pa.context().newPage(); watch(p);
  await p.goto(`${BASE}/en/admin/camping`);
  const box = p.locator("fieldset.adm-tarp");
  await box.waitFor();
  await box.getByLabel("Offer a tarp area").check();
  await box.getByLabel("Price / area / night (THB)").fill("150");
  await box.getByLabel("Tarp areas per night").fill("2");
  // A note under the option for guests (Thai only: other languages fall back to it).
  await box.getByLabel("Note under the tarp option (ไทย)").fill("เต็นท์ขนาดใหญ่เกิน 3×3 เมตร กรุณาเลือกเพิ่มพื้นที่กางทาร์ป");
  // The camping ground photo (shown on the home page and the booking page).
  const settingsForm = p.locator("form.adm-card").first();
  await settingsForm.locator("input[type=file]").first().setInputFiles(`${DIR}/hero-a.png`);
  await settingsForm.locator(".adm-imagefield__preview img").first().waitFor({ timeout: 30000 });
  await settingsForm.getByRole("button", { name: "Save" }).click();
  await p.getByText("Saved").first().waitFor();
  const camp = (await (await req.get(`${BASE}/api/public/accommodations?lang=th`)).json()).data.camping;
  if (!camp.cover?.url) throw new Error("no camping photo on the public site");
  await p.getByRole("columnheader", { name: /Tarp/ }).waitFor();
  await p.close();

  // Someone already has 3 tents on the second night.
  await book(req, { checkIn: day(21), checkOut: day(22), adults: 3, stay: { kind: "CAMPING", tents: 3 } }, "0812121212");

  // Guest (TH, 390 px): the camping card has its own form.
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "th-TH" });
  const g = await ctx.newPage(); watch(g);
  await g.goto(`${BASE}/th/booking#sec-camping`);
  const form = g.getByRole("form", { name: "เลือกวันที่ จำนวนคน และจำนวนเต็นท์" });
  await form.waitFor();
  await form.getByLabel("เช็คอิน").fill(day(20));
  await form.getByLabel("เช็คเอาท์").fill(day(22));
  // Spots left show as soon as the dates are set: the fewest over the nights, and each night when they differ.
  await form.getByText("เหลือพื้นที่กางเต็นท์อีก 27 ที่ ในวันที่เลือก").waitFor();
  await form.getByText(/เหลือ 30 ที่ · .* เหลือ 27 ที่$/).waitFor();
  await form.getByText("เหลือ 2 พื้นที่ในวันที่เลือก").waitFor();
  await form.getByText("เต็นท์ขนาดใหญ่เกิน 3×3 เมตร กรุณาเลือกเพิ่มพื้นที่กางทาร์ป").waitFor();
  await form.locator(".camping-form__option").screenshot({ path: `${SHOTS}/camping-tarp-note.png` });
  await form.getByLabel("เช็คอิน").fill(day(21));
  await form.getByText("เหลือพื้นที่กางเต็นท์อีก 27 ที่ ในวันที่เลือก").waitFor();
  if (await form.getByText(/ เหลือ 30 ที่/).count()) throw new Error("one night: no per-night list");
  await form.getByLabel("เช็คอิน").fill(day(20));
  await form.getByText(/เหลือ 30 ที่ · .* เหลือ 27 ที่$/).waitFor();
  await form.getByRole("button", { name: "เพิ่ม เด็ก" }).click();
  if ((await form.getByRole("group", { name: "ผู้ใหญ่" }).locator("output").textContent()) !== "2") throw new Error("2 adults");
  if ((await form.getByRole("group", { name: "เด็ก" }).locator("output").textContent()) !== "1") throw new Error("1 child");
  await form.getByText("+฿150 / คืน · 1 พื้นที่ต่อการจอง").waitFor();
  await form.getByRole("checkbox", { name: /เพิ่มพื้นที่กางทาร์ป/ }).check();
  if (SHOTS) await form.screenshot({ path: `${SHOTS}/camping-form-phone.png` });
  await form.getByRole("button", { name: "จองลานกางเต็นท์" }).click();

  await g.getByRole("heading", { name: "รายการเพิ่มเติม" }).waitFor();
  await g.locator(".flow-stay").getByText("1 เต็นท์ + พื้นที่กางทาร์ป").waitFor();
  const summary = g.locator(".summary").first();
  await summary.getByText("พื้นที่กางทาร์ป × 2 คืน").waitFor();
  if (!/฿300/.test(await summary.locator(".summary__line", { hasText: "พื้นที่กางทาร์ป × 2 คืน" }).innerText())) throw new Error("tarp ฿150 × 2 nights");
  await g.getByRole("button", { name: /ถัดไป/ }).click();
  await g.getByLabel("ชื่อ-นามสกุล").fill("Tarp Camper");
  await g.getByLabel("เบอร์โทรศัพท์").fill("0899999999");
  await g.getByRole("button", { name: /ถัดไป/ }).click();
  await g.getByRole("checkbox", { name: /ข้าพเจ้ายอมรับนโยบายความเป็นส่วนตัว/ }).check();
  await g.getByRole("button", { name: /ยืนยันการจอง/ }).click();
  await g.getByRole("heading", { name: "จองเรียบร้อย" }).waitFor();
  const code = (await g.locator(".confirmation__value").first().innerText()).trim();
  await g.locator(".summary").getByText("พื้นที่กางทาร์ป × 2 คืน").waitFor();
  if (SHOTS) await g.screenshot({ path: `${SHOTS}/camping-tarp-confirmation.png`, fullPage: true });
  await ctx.close();

  // Admin: list and detail show the tarp area.
  await pa.goto(`${BASE}/en/admin/bookings/${code}`);
  await pa.getByText("Tarp area × 2 nights").waitFor();
  await pa.getByRole("definition").filter({ hasText: /1 tents \+ tarp area/ }).waitFor();
  await pa.getByRole("heading", { name: /1 tents \+ tarp area/ }).waitFor();

  // Calendar: tap the camping night → who is camping that night, their state and stay buttons.
  await pa.goto(`${BASE}/en/admin/calendar`);
  await pa.getByRole("tab", { name: "Custom" }).click();
  await pa.getByLabel("From").fill(day(20));
  await pa.getByLabel("To").fill(day(23));
  await pa.getByRole("button", { name: "Show" }).click();
  await pa.getByRole("button", { name: /Who is camping the night of/ }).nth(1).click();
  const dlg = pa.locator("dialog.calp-campdlg[open]");
  await dlg.getByRole("heading", { name: /Camping · night of/ }).waitFor();
  if ((await dlg.locator(".calp-campdlg__item").count()) < 2) throw new Error("both camping bookings of the second night");
  await dlg.getByText("3 tent(s)").waitFor();
  await dlg.screenshot({ path: `${SHOTS}/g-admin-calendar-camping-night.png` });
  await dlg.getByRole("button", { name: "Close" }).click();
});

// ---------------------------------------------------------------- permissions
await check("content admin: no money on dashboard, no payments menu", async () => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
  const p = await ctx.newPage(); watch(p);
  await p.goto(`${BASE}/en/admin/login`);
  await p.getByLabel("Email or username").fill("content@example.test");
  await p.locator("input[autocomplete=current-password]").fill("correct horse battery staple");
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.waitForURL(`${BASE}/en/admin`);
  await p.getByText("Check-ins today").waitFor();
  if (await p.getByText("Revenue (paid bookings, by check-in date)").count()) throw new Error("revenue visible");
  if (await p.getByText("Arriving today").count()) throw new Error("arrivals visible");
  const nav = p.locator("#adm-sidebar nav");
  if (await nav.getByRole("button", { name: "Finance" }).count()) throw new Error("finance menu group visible");
  if (await nav.getByRole("link", { name: "Payments", exact: true, includeHidden: true }).count()) throw new Error("payments menu visible");
  // Menu groups start collapsed: open "Website" to reach its pages.
  await nav.getByRole("button", { name: "Website" }).click();
  await nav.getByRole("link", { name: "Gallery" }).waitFor();
  await ctx.close();
});

await check("Users → Menu access: Super Admin lets the content admin see Payments and takes Gallery away", async () => {
  await pa.goto(`${BASE}/en/admin/users/content`);
  const access = pa.getByRole("group", { name: "Menu access" });
  const seePayments = access.getByRole("checkbox", { name: "See Payments", exact: true });
  await seePayments.waitFor();
  if (await seePayments.isChecked()) throw new Error("content admin already sees payments");
  await seePayments.check();
  await access.getByRole("checkbox", { name: "See Gallery", exact: true }).uncheck();
  // "Manage" needs "See": ticking Manage Food orders also ticks See Food orders.
  await access.getByRole("checkbox", { name: "Manage Food orders", exact: true }).check();
  if (!(await access.getByRole("checkbox", { name: "See Food orders", exact: true }).isChecked())) throw new Error("manage without see");
  await pa.screenshot({ path: `${SHOTS}/g-admin-menu-access.png`, fullPage: true });
  const marked = await access.locator("th", { has: pa.getByText("Set for this user") }).allTextContents();
  if (marked.length !== 3) throw new Error("badges " + JSON.stringify(marked));
  await access.getByRole("button", { name: "Save" }).first().click();
  await pa.getByText("Saved").first().waitFor();

  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
  const p = await ctx.newPage(); watch(p);
  await p.goto(`${BASE}/en/admin/login`);
  await p.getByLabel("Email or username").fill("content@example.test");
  await p.locator("input[autocomplete=current-password]").fill("correct horse battery staple");
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.waitForURL(`${BASE}/en/admin`);
  const nav = p.locator("#adm-sidebar nav");
  await nav.getByRole("button", { name: "Finance" }).click();
  await nav.getByRole("link", { name: "Payments", exact: true }).click();
  await p.getByRole("heading", { name: "Payments" }).first().waitFor();
  await nav.getByRole("button", { name: "Website" }).click();
  await nav.getByRole("link", { name: "Home" }).waitFor();
  if (await nav.getByRole("link", { name: "Gallery" }).count()) throw new Error("gallery still in the menu");
  await ctx.close();

  // Back to the role's defaults.
  await pa.reload();
  await access.getByRole("button", { name: "Use the roles for everything" }).click();
  await access.getByRole("button", { name: "Save" }).first().click();
  await pa.getByText("Saved").first().waitFor();
  if (await access.getByText("Set for this user").count()) throw new Error("overrides left");
});

await check("mobile admin dashboard renders (390px)", async () => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const p = await ctx.newPage(); watch(p);
  await p.goto(`${BASE}/th/admin/login`);
  await p.getByLabel("อีเมลหรือชื่อผู้ใช้").fill("viewer@example.test");
  await p.locator("input[autocomplete=current-password]").fill("correct horse battery staple");
  await p.getByRole("button", { name: "เข้าสู่ระบบ" }).click();
  await p.waitForURL(`${BASE}/th/admin`);
  await p.getByText("เช็กอินวันนี้").first().waitFor();
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (overflow) throw new Error("horizontal overflow");
  await p.screenshot({ path: `${SHOTS}/g-admin-dashboard-mobile.png`, fullPage: true });
  await ctx.close();
});

await browser.close();
const csp = consoleErrors.filter((e) => /Content Security Policy|Refused to/i.test(e));
// Expected: 401 from /api/auth/me before sign-in, 4xx from the deliberate validation checks.
const real = consoleErrors.filter((e) => !/status of (401|409|422)/.test(e));
console.log("\nexpected HTTP 4xx logs:", consoleErrors.length - real.length);
console.log("console errors:", real.length, real.slice(0, 10));
console.log("CSP errors:", csp.length);
console.log(`\n${results.filter((r) => r[0] === "PASS").length}/${results.length} passed`);
