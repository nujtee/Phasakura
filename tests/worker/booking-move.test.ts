import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AdminBookingDto, BookingMoveOptionsDto, BookingMoveRoomsDto, BookingRoomChoicesDto, PublicBookingDto, QuoteDto } from "../../src/shared/booking-types.ts";
import { Harness } from "../helpers/harness.ts";
import type { SQLInputValue } from "node:sqlite";

// Admin → booking → Change dates. Harness clock: 2027-01-10 (Bangkok). House 01: ฿3,500 / night, breakfast included.
let seq = 0;
const key = () => `move-key-${String(++seq).padStart(8, "0")}`;

async function book(h: Harness, body: Record<string, unknown>) {
  const full = { checkIn: "2027-02-01", checkOut: "2027-02-03", adults: 2, children: 0, stay: { kind: "UNIT", unitId: "dev_house_01" }, food: [], lang: "th", ...body };
  const q = await h.api<QuoteDto>("POST", "/api/public/bookings/quote", { body: full });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  const res = await h.api<PublicBookingDto>("POST", "/api/public/bookings", {
    body: { ...full, customer: { name: "Mover", phone: `08${String(10000000 + ++seq)}` }, privacyAccepted: true, expectedTotalSatang: q.data.totalSatang, idempotencyKey: key() },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.data;
}

async function setup() {
  const h = new Harness({ seed: true });
  const admin = await h.login(await h.user({ id: `root_${++seq}`, roles: ["SUPER_ADMIN"] }));
  const options = (code: string, from: string, days = 14) =>
    h.api<BookingMoveOptionsDto>("GET", `/api/admin/bookings/${code}/move-options?from=${from}&days=${days}`, { token: admin });
  const move = (code: string, checkIn: string, token = admin) => h.api<AdminBookingDto>("POST", `/api/admin/bookings/${code}/move`, { token, body: { checkIn } });
  const states = async (code: string, from: string, days = 14) =>
    Object.fromEntries((await options(code, from, days)).data.days.map((d) => [d.date, d.state]));
  return { h, admin, options, move, states };
}

const rows = (h: Harness, sql: string, ...args: SQLInputValue[]) => h.db.all<Record<string, unknown>>(sql, ...args).map((r) => ({ ...r }));

describe("change the stay dates (same nights, same price)", () => {
  it("house: calendar shows free / taken days; moving keeps the price and moves nights, meals and kitchen capacity", async () => {
    const { h, options, move, states } = await setup();
    const b = await book(h, { food: [{ optionId: "dev_food_dinner_a", serviceDate: "2027-02-01", adults: 2 }] });
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" }); // someone else, 10 Feb
    h.db.run("INSERT INTO booking_unit_nights (unit_id, stay_date, block_reason) VALUES ('dev_house_01', '2027-02-06', 'maintenance')");

    const s = await states(b.bookingCode, "2027-01-30", 14);
    assert.equal(s["2027-02-01"], "CURRENT");
    assert.equal(s["2027-02-02"], "OK", "overlapping its own nights is fine");
    assert.equal(s["2027-02-05"], "OTHER_UNITS", "2 nights would hit the blocked 6 Feb — House 02 is free then");
    assert.equal(s["2027-02-06"], "OTHER_UNITS");
    assert.equal(s["2027-02-07"], "OK");
    assert.equal(s["2027-02-09"], "OTHER_UNITS", "would hit the other booking on 10 Feb (House 02 free)");
    h.db.run("UPDATE accommodation_units SET status = 'INACTIVE' WHERE id = 'dev_house_02'");
    assert.equal((await states(b.bookingCode, "2027-02-05", 2))["2027-02-05"], "TAKEN", "no other house in service: taken");
    h.db.run("UPDATE accommodation_units SET status = 'ACTIVE' WHERE id = 'dev_house_02'");
    assert.equal(s["2027-02-11"], "OK");
    const o = (await options(b.bookingCode, "2027-01-05", 7)).data;
    assert.equal(o.today, "2027-01-10");
    assert.equal(o.days.find((d) => d.date === "2027-01-09")!.state, "PAST");
    assert.equal(o.nights, 2);

    const before = rows(h, "SELECT food_category_id, SUM(used_quantity) AS used FROM food_daily_capacity GROUP BY food_category_id ORDER BY 1");
    const moved = await move(b.bookingCode, "2027-02-02");
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.data.checkIn, "2027-02-02");
    assert.equal(moved.data.checkOut, "2027-02-04");
    assert.equal(moved.data.totalSatang, b.totalSatang, "the guest keeps the price they booked at");
    assert.equal(moved.data.status, "PENDING");

    const id = h.db.get<{ id: string }>("SELECT id FROM bookings WHERE booking_code = ?", b.bookingCode)!.id;
    assert.deepEqual(rows(h, "SELECT stay_date FROM booking_unit_nights WHERE booking_id = ? ORDER BY 1", id), [{ stay_date: "2027-02-02" }, { stay_date: "2027-02-03" }]);
    // Every meal moved by one day (dinner on the first evening, breakfast on the following mornings).
    const orders = rows(h, "SELECT f.code, o.service_date FROM food_orders o JOIN food_categories f ON f.id = o.food_category_id WHERE o.booking_id = ? ORDER BY 2, 1", id);
    assert.deepEqual(orders, [
      { code: "DINNER", service_date: "2027-02-02" }, { code: "BREAKFAST", service_date: "2027-02-03" }, { code: "BREAKFAST", service_date: "2027-02-04" },
    ]);
    assert.deepEqual(rows(h, "SELECT DISTINCT service_date FROM booking_food_items WHERE booking_id = ? ORDER BY 1", id).map((r) => r.service_date), ["2027-02-02", "2027-02-03", "2027-02-04"]);
    // Kitchen capacity: the same totals, now on the new days.
    assert.deepEqual(rows(h, "SELECT food_category_id, SUM(used_quantity) AS used FROM food_daily_capacity GROUP BY food_category_id ORDER BY 1"), before);
    assert.deepEqual(rows(h, "SELECT service_date, used_quantity FROM food_daily_capacity WHERE food_category_id = 'dev_food_dinner' AND used_quantity > 0"),
      [{ service_date: "2027-02-02", used_quantity: 2 }]);
    assert.equal(h.audits("MOVE_BOOKING").length, 1);
    assert.match(h.audits("MOVE_BOOKING")[0]!.new_value!, /2027-02-02/);
    // The snapshot (price per night as booked) is untouched.
    assert.equal(moved.data.item.subtotalSatang, b.item.subtotalSatang);
  });

  it("refuses taken, past, unchanged and far days; the database stays as it was", async () => {
    const { h, move } = await setup();
    const b = await book(h, {});
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" });
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11", stay: { kind: "UNIT", unitId: "dev_house_02" } });
    const nights = () => rows(h, "SELECT unit_id, stay_date, booking_id FROM booking_unit_nights ORDER BY 1, 2");
    const was = nights();
    assert.equal((await move(b.bookingCode, "2027-02-09")).error?.code, "DATES_UNAVAILABLE");
    assert.equal((await move(b.bookingCode, "2027-02-01")).error?.code, "SAME_DATES");
    assert.equal((await move(b.bookingCode, "2027-01-09")).error?.code, "DATE_IN_PAST");
    assert.equal((await move(b.bookingCode, "2029-06-01")).error?.code, "DATE_TOO_FAR");
    assert.equal((await move(b.bookingCode, "2027-02-30")).error?.details?.checkIn, "INVALID_DATE");
    assert.deepEqual(nights(), was);
  });

  it("camping with a tarp area: tents and tarp areas move between the nightly counters", async () => {
    const { h, move, states } = await setup();
    h.db.run("UPDATE camping_settings SET tarp_enabled = 1, tarp_price_per_night_satang = 15000, max_tarps_per_night = 2");
    const b = await book(h, { stay: { kind: "CAMPING", tents: 2, tarp: true }, adults: 2 });
    h.db.run("INSERT INTO camping_night_inventory (stay_date, max_tents, tents_used, is_override, updated_at) VALUES ('2027-02-21', 1, 0, 1, '2027-01-10T00:00:00Z')");
    h.db.run("INSERT INTO camping_tarp_night_inventory (stay_date, max_tarps, tarps_used, updated_at) VALUES ('2027-02-16', 1, 1, '2027-01-10T00:00:00Z')");
    const s = await states(b.bookingCode, "2027-02-14", 10);
    assert.equal(s["2027-02-15"], "TARP_FULL", "no tarp area left on 16 Feb");
    assert.equal(s["2027-02-20"], "TAKEN", "only 1 tent on 21 Feb");
    assert.equal(s["2027-02-18"], "OK");

    assert.equal((await move(b.bookingCode, "2027-02-15")).error?.code, "TARP_FULL");
    const res = await move(b.bookingCode, "2027-02-18");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const tents = rows(h, "SELECT stay_date, tents_used FROM camping_night_inventory WHERE stay_date IN ('2027-02-01', '2027-02-02', '2027-02-18', '2027-02-19') ORDER BY 1");
    assert.deepEqual(tents, [
      { stay_date: "2027-02-01", tents_used: 0 }, { stay_date: "2027-02-02", tents_used: 0 },
      { stay_date: "2027-02-18", tents_used: 2 }, { stay_date: "2027-02-19", tents_used: 2 },
    ]);
    const tarps = rows(h, "SELECT stay_date, tarps_used FROM camping_tarp_night_inventory WHERE stay_date IN ('2027-02-01', '2027-02-18', '2027-02-19') ORDER BY 1");
    assert.deepEqual(tarps, [{ stay_date: "2027-02-01", tarps_used: 0 }, { stay_date: "2027-02-18", tarps_used: 1 }, { stay_date: "2027-02-19", tarps_used: 1 }]);
    assert.equal(res.data.totalSatang, b.totalSatang);
  });

  it("a night taken between the calendar and the click: the database refuses, nothing moves", async () => {
    const { h, move } = await setup();
    const b = await book(h, { food: [{ optionId: "dev_food_dinner_a", serviceDate: "2027-02-01", adults: 2 }] });
    const id = h.db.get<{ id: string }>("SELECT id FROM bookings WHERE booking_code = ?", b.bookingCode)!.id;
    const snapshot = () => ({
      booking: { ...h.db.get("SELECT check_in, check_out FROM bookings WHERE id = ?", id) },
      nights: rows(h, "SELECT stay_date FROM booking_unit_nights WHERE booking_id = ? ORDER BY 1", id),
      orders: rows(h, "SELECT service_date FROM food_orders WHERE booking_id = ? ORDER BY 1", id),
      capacity: rows(h, "SELECT food_category_id, service_date, used_quantity FROM food_daily_capacity ORDER BY 1, 2"),
    });
    const was = snapshot();
    // Someone blocks 13 Feb after the check passed, right before the batch runs.
    const db = h.env.DB as unknown as { batch: (s: unknown[]) => Promise<unknown> };
    const batch = db.batch.bind(db);
    db.batch = async (statements: unknown[]) => {
      db.batch = batch;
      h.db.run("INSERT INTO booking_unit_nights (unit_id, stay_date, block_reason) VALUES ('dev_house_01', '2027-02-13', 'last minute')");
      return batch(statements);
    };
    const res = await move(b.bookingCode, "2027-02-12");
    assert.equal(res.status, 409);
    assert.equal(res.error?.code, "DATES_UNAVAILABLE");
    assert.deepEqual(snapshot(), was, "booking, nights, meals and kitchen counters all as before");
    assert.equal(h.audits("MOVE_BOOKING").length, 0);
  });

  it("a sold-out meal on the new day, a meal already cooking, a cancelled booking and missing permission stop the move", async () => {
    const { h, move, states } = await setup();
    const b = await book(h, { food: [{ optionId: "dev_food_dinner_a", serviceDate: "2027-02-01", adults: 2 }] });
    h.db.run("INSERT INTO food_daily_capacity (food_category_id, service_date, max_quantity, used_quantity, updated_at) VALUES ('dev_food_dinner', '2027-02-08', 3, 2, '2027-01-10T00:00:00Z')");
    assert.equal((await states(b.bookingCode, "2027-02-07", 3))["2027-02-08"], "FOOD_FULL");
    assert.equal((await move(b.bookingCode, "2027-02-08")).error?.code, "FOOD_UNAVAILABLE");

    const viewerId = `viewer_${++seq}`;
    const viewer = await h.login(await h.user({ id: viewerId }));
    h.grant(viewerId, "bookings.view");
    assert.equal((await move(b.bookingCode, "2027-02-12", viewer)).status, 403);
    assert.equal((await h.api("GET", `/api/admin/bookings/${b.bookingCode}/move-options?from=2027-02-01`, { token: viewer })).status, 403);

    h.db.run("UPDATE food_orders SET status = 'CONFIRMED' WHERE booking_id = (SELECT id FROM bookings WHERE booking_code = ?)", b.bookingCode);
    h.db.run("UPDATE food_orders SET status = 'PREPARING' WHERE booking_id = (SELECT id FROM bookings WHERE booking_code = ?)", b.bookingCode);
    assert.equal((await move(b.bookingCode, "2027-02-12")).error?.code, "KITCHEN_STARTED");

    const c = await book(h, { stay: { kind: "UNIT", unitId: "dev_house_02" } });
    const root = await h.login(await h.user({ id: `root2_${++seq}`, roles: ["SUPER_ADMIN"] }));
    assert.equal((await h.api("POST", `/api/admin/bookings/${c.bookingCode}/cancel`, { token: root, body: { reason: "guest asked" } })).status, 200);
    assert.equal((await move(c.bookingCode, "2027-02-12")).error?.code, "BOOKING_STATUS_INVALID");
  });
});

describe("change the dates of a stay already checked in", () => {
  it("staff move it; it goes back to confirmed (awaiting check-in on the new day); checked-out stays do not move", async () => {
    const { h, admin, move } = await setup();
    const b = await book(h, { checkIn: "2027-01-10", checkOut: "2027-01-11" });
    h.db.run("UPDATE bookings SET booking_status = 'CONFIRMED', payment_status = 'VERIFIED' WHERE booking_code = ?", b.bookingCode);
    assert.equal((await h.api("POST", `/api/admin/bookings/${b.bookingCode}/stay/check-in`, { token: admin })).status, 200);

    const moved = await move(b.bookingCode, "2027-01-15");
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.data.status, "CONFIRMED");
    assert.equal(moved.data.checkIn, "2027-01-15");
    assert.equal(moved.data.stayActions.checkIn, "NOT_YET");
    assert.deepEqual(rows(h, "SELECT stay_date FROM booking_unit_nights n JOIN bookings b ON b.id = n.booking_id WHERE b.booking_code = ?", b.bookingCode), [{ stay_date: "2027-01-15" }]);
    const audit = rows(h, "SELECT old_value, new_value FROM audit_logs WHERE action = 'MOVE_BOOKING'").at(-1)!;
    assert.match(String(audit.old_value), /"status":"CHECKED_IN"/);
    assert.match(String(audit.new_value), /"status":"CONFIRMED"/);

    const c = await book(h, { checkIn: "2027-01-10", checkOut: "2027-01-11", stay: { kind: "UNIT", unitId: "dev_house_02" } });
    h.db.run("UPDATE bookings SET booking_status = 'CONFIRMED', payment_status = 'VERIFIED' WHERE booking_code = ?", c.bookingCode);
    for (const a of ["check-in", "check-out"]) {
      assert.equal((await h.api("POST", `/api/admin/bookings/${c.bookingCode}/stay/${a}`, { token: admin })).status, 200);
    }
    assert.equal((await move(c.bookingCode, "2027-01-16")).error?.code, "BOOKING_STATUS_INVALID");
  });
});

describe("change dates → another room when the booked one is taken (migration 0042)", () => {
  const roomsOn = (h: Harness, admin: string, code: string, checkIn: string) =>
    h.api<BookingMoveRoomsDto>("GET", `/api/admin/bookings/${code}/move-rooms?checkIn=${checkIn}`, { token: admin });

  it("suggests a free house of the same type with its price; moving there keeps the booked price and names the new room everywhere", async () => {
    const { h, admin } = await setup();
    const b = await book(h, {});
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" }); // House 01 taken on the 10th
    const r = await roomsOn(h, admin, b.bookingCode, "2027-02-10");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.data.state, "OTHER_UNITS");
    const stay = r.data.stays[0]!;
    assert.equal(stay.unitId, "dev_house_01");
    assert.equal(stay.suggested, "dev_house_02");
    assert.deepEqual(stay.options.map((o) => [o.unitId, o.own, o.free]), [["dev_house_01", true, false], ["dev_house_02", false, true]]);
    assert.equal(stay.options[1]!.priceSatang, 2 * 320000, "House 02's own price for those two nights (shown only)");
    assert.ok(stay.options.every((o) => !o.unitId.startsWith("dev_vip")), "only houses for a house");
    assert.deepEqual(r.data.nearest, [], "it fits: no need for other days");

    const moved = await h.api<AdminBookingDto>("POST", `/api/admin/bookings/${b.bookingCode}/move`, { token: admin, body: { checkIn: "2027-02-10", rooms: [{ itemId: stay.itemId, unitId: "dev_house_02" }] } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.data.totalSatang, b.totalSatang, "the guest keeps the price they booked at");
    assert.equal(moved.data.items[0]!.unitId, "dev_house_02");
    assert.notEqual(moved.data.items[0]!.name, b.items[0]!.name, "the new room's name");
    const id = h.db.get<{ id: string }>("SELECT id FROM bookings WHERE booking_code = ?", b.bookingCode)!.id;
    assert.deepEqual(rows(h, "SELECT unit_id, stay_date FROM booking_unit_nights WHERE booking_id = ? ORDER BY 2", id),
      [{ unit_id: "dev_house_02", stay_date: "2027-02-10" }, { unit_id: "dev_house_02", stay_date: "2027-02-11" }]);
    assert.deepEqual(rows(h, "SELECT unit_id, unit_name_snapshot FROM booking_price_snapshots WHERE booking_id = ?", id)[0]!.unit_id, "dev_house_01", "what was sold stays on record");
    assert.match(h.audits("MOVE_BOOKING")[0]!.new_value!, /dev_house_02/);
    // Admin list and the guest's own page name the room the guest now has.
    const list = await h.api<{ items: { bookingCode: string; itemName: string }[] }>("GET", `/api/admin/bookings?q=${b.bookingCode}`, { token: admin });
    const listed = JSON.stringify(list.body);
    assert.ok(listed.includes(moved.data.items[0]!.name), listed.slice(0, 300));
  });

  it("without rooms given, an OTHER_UNITS day takes the suggested room; rooms that do not suit are refused", async () => {
    const { h, admin, move } = await setup();
    const b = await book(h, {});
    const other = await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" });
    const itemId = (await roomsOn(h, admin, b.bookingCode, "2027-02-10")).data.stays[0]!.itemId;
    const send = (rooms: unknown) => h.api("POST", `/api/admin/bookings/${b.bookingCode}/move`, { token: admin, body: { checkIn: "2027-02-10", rooms } });
    assert.equal((await send([{ itemId, unitId: "dev_house_01" }])).error?.code, "ROOM_NOT_FREE", "its own room is taken that day");
    assert.equal((await send([{ itemId, unitId: "dev_vip_01" }])).error?.code, "ROOM_NOT_FREE", "a VIP tent is not a house");
    assert.equal((await send([{ itemId: "nope", unitId: "dev_house_02" }])).error?.code, "ROOM_NOT_FREE");
    assert.equal((await send([{ itemId, unitId: "x y" }])).status, 422);
    const res = await move(b.bookingCode, "2027-02-10");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.data.items[0]!.unitId, "dev_house_02");
    assert.ok(other.bookingCode);
    // The database itself refuses another type or a room out of service.
    const item = h.db.get<{ id: string }>("SELECT i.id FROM booking_items i JOIN bookings b ON b.id = i.booking_id WHERE b.booking_code = ?", b.bookingCode)!.id;
    assert.throws(() => h.db.run("UPDATE booking_items SET unit_id = 'dev_vip_01' WHERE id = ?", item), /BOOKING_ITEM_UNIT_CHANGE_INVALID/);
    h.db.run("UPDATE accommodation_units SET status = 'MAINTENANCE' WHERE id = 'dev_house_01'");
    assert.throws(() => h.db.run("UPDATE booking_items SET unit_id = 'dev_house_01' WHERE id = ?", item), /BOOKING_ITEM_UNIT_CHANGE_INVALID/);
  });

  it("no room free that day: the nearest days that fit, nearest first (own room or another)", async () => {
    const { h, admin } = await setup();
    const b = await book(h, {});
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" });
    await book(h, { checkIn: "2027-02-09", checkOut: "2027-02-11", stay: { kind: "UNIT", unitId: "dev_house_02" } });
    const r = (await roomsOn(h, admin, b.bookingCode, "2027-02-10")).data;
    assert.equal(r.state, "TAKEN");
    assert.equal(r.stays[0]!.suggested, null);
    assert.deepEqual(r.nearest.slice(0, 3).map((d) => [d.checkIn, d.state]), [
      ["2027-02-11", "OK"], ["2027-02-12", "OK"], ["2027-02-08", "OK"],
    ]);
    assert.ok(r.nearest.every((d) => d.checkOut > d.checkIn));
  });

  it("two houses in one booking: each needs its own free house; one left is not enough", async () => {
    const { h, admin } = await setup();
    const q = { checkIn: "2027-02-01", checkOut: "2027-02-03", adults: 2, children: 0, food: [], lang: "th",
      stays: [{ kind: "UNIT", unitId: "dev_house_01", adults: 1, children: 0 }, { kind: "UNIT", unitId: "dev_house_02", adults: 1, children: 0 }] };
    const quote = await h.api<QuoteDto>("POST", "/api/public/bookings/quote", { body: q });
    const both = await h.api<PublicBookingDto>("POST", "/api/public/bookings", {
      body: { ...q, customer: { name: "Two", phone: "0811112222" }, privacyAccepted: true, expectedTotalSatang: quote.data.totalSatang, idempotencyKey: key() },
    });
    assert.equal(both.status, 201, JSON.stringify(both.body));
    await book(h, { checkIn: "2027-02-10", checkOut: "2027-02-11" }); // House 01 taken on the 10th, House 02 free
    const r = (await roomsOn(h, admin, both.data.bookingCode, "2027-02-10")).data;
    assert.equal(r.state, "TAKEN", "House 02 cannot hold both stays");
    assert.ok(r.nearest.length > 0);
  });
});

describe("another house for a booking, same dates (admin → Change house)", () => {
  const choices = (h: Harness, token: string, code: string) => h.api<BookingRoomChoicesDto>("GET", `/api/admin/bookings/${code}/rooms`, { token });
  const change = (h: Harness, token: string, code: string, rooms: { itemId: string; unitId: string }[]) =>
    h.api<AdminBookingDto>("POST", `/api/admin/bookings/${code}/rooms`, { token, body: { rooms } });
  const nightsOf = (h: Harness, code: string) =>
    rows(h, "SELECT n.unit_id, n.stay_date FROM booking_unit_nights n JOIN bookings b ON b.id = n.booking_id WHERE b.booking_code = ? ORDER BY 2, 1", code);

  it("lists the houses of the same type (own first, free or not); changing keeps dates, price and meals, and names the new house", async () => {
    const { h, admin } = await setup();
    const b = await book(h, { food: [{ optionId: "dev_food_dinner_a", serviceDate: "2027-02-01", adults: 2 }] });
    const list = await choices(h, admin, b.bookingCode);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.data.checkIn, "2027-02-01");
    const stay = list.data.stays[0]!;
    assert.equal(stay.unitId, "dev_house_01");
    assert.deepEqual(stay.options.map((o) => [o.unitId, o.own, o.free]), [["dev_house_01", true, true], ["dev_house_02", false, true]]);
    assert.equal(stay.options[1]!.priceSatang, 2 * 320000, "House 02's own price for these nights (shown only)");
    assert.ok(stay.options.every((o) => !o.unitId.startsWith("dev_vip")), "only houses for a house");

    const meals = rows(h, "SELECT service_date, status FROM food_orders ORDER BY 1");
    const capacity = rows(h, "SELECT food_category_id, service_date, used_quantity FROM food_daily_capacity ORDER BY 1, 2");
    const done = await change(h, admin, b.bookingCode, [{ itemId: stay.itemId, unitId: "dev_house_02" }]);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.data.items[0]!.unitId, "dev_house_02");
    assert.equal(done.data.items[0]!.name, stay.options[1]!.name, "the new house's name");
    assert.equal(done.data.checkIn, b.checkIn);
    assert.equal(done.data.checkOut, b.checkOut);
    assert.equal(done.data.totalSatang, b.totalSatang, "the guest keeps the price they booked at");
    assert.deepEqual(nightsOf(h, b.bookingCode), [{ unit_id: "dev_house_02", stay_date: "2027-02-01" }, { unit_id: "dev_house_02", stay_date: "2027-02-02" }]);
    assert.deepEqual(rows(h, "SELECT service_date, status FROM food_orders ORDER BY 1"), meals, "meals are not touched");
    assert.deepEqual(rows(h, "SELECT food_category_id, service_date, used_quantity FROM food_daily_capacity ORDER BY 1, 2"), capacity);
    assert.equal(rows(h, "SELECT unit_id FROM booking_price_snapshots")[0]!.unit_id, "dev_house_01", "what was sold stays on record");
    const audit = h.audits("CHANGE_BOOKING_ROOM")[0]!;
    assert.match(audit.old_value!, /dev_house_01/);
    assert.match(audit.new_value!, /dev_house_02/);
    // House 01 is free again for someone else on those nights; the list now shows House 02 as the booking's own.
    assert.equal((await h.api("POST", "/api/public/bookings/quote", { body: { checkIn: "2027-02-01", checkOut: "2027-02-03", adults: 2, children: 0, stay: { kind: "UNIT", unitId: "dev_house_01" }, food: [], lang: "th" } })).status, 200);
    assert.deepEqual((await choices(h, admin, b.bookingCode)).data.stays[0]!.options.map((o) => [o.unitId, o.own]), [["dev_house_02", true], ["dev_house_01", false]]);
  });

  it("a house someone else holds, the same house, another type, a cancelled or camping booking, no permission: refused, nothing changes", async () => {
    const { h, admin } = await setup();
    const b = await book(h, {});
    const other = await book(h, { checkIn: "2027-02-02", checkOut: "2027-02-04", stay: { kind: "UNIT", unitId: "dev_house_02" } }); // overlaps one night
    const itemId = (await choices(h, admin, b.bookingCode)).data.stays[0]!.itemId;
    const before = nightsOf(h, b.bookingCode);
    assert.deepEqual((await choices(h, admin, b.bookingCode)).data.stays[0]!.options.map((o) => [o.unitId, o.free]), [["dev_house_01", true], ["dev_house_02", false]]);

    const taken = await change(h, admin, b.bookingCode, [{ itemId, unitId: "dev_house_02" }]);
    assert.equal(taken.status, 409);
    assert.equal(taken.error?.code, "ROOM_NOT_FREE");
    assert.equal((await change(h, admin, b.bookingCode, [{ itemId, unitId: "dev_house_01" }])).error?.code, "SAME_ROOM");
    assert.equal((await change(h, admin, b.bookingCode, [{ itemId, unitId: "dev_vip_01" }])).error?.code, "ROOM_NOT_FREE", "a VIP tent is not a house");
    assert.equal((await change(h, admin, b.bookingCode, [{ itemId: "no_such_item", unitId: "dev_house_02" }])).error?.code, "ROOM_NOT_FREE");
    assert.equal((await change(h, admin, b.bookingCode, [])).status, 422);
    assert.deepEqual(nightsOf(h, b.bookingCode), before);
    assert.equal(h.audits("CHANGE_BOOKING_ROOM").length, 0);

    // Taken between the list and the click: the database refuses the whole batch.
    const c = await book(h, { checkIn: "2027-03-01", checkOut: "2027-03-02" });
    const cItem = (await choices(h, admin, c.bookingCode)).data.stays[0]!.itemId;
    let raced = false;
    const db = h.env.DB as unknown as { batch: (s: unknown[]) => Promise<unknown> };
    const batch = db.batch.bind(db);
    db.batch = async (statements: unknown[]) => {
      db.batch = batch;
      raced = true;
      h.db.run("INSERT INTO booking_unit_nights (unit_id, stay_date, block_reason) VALUES ('dev_house_02', '2027-03-01', 'last minute')");
      return batch(statements);
    };
    const race = await change(h, admin, c.bookingCode, [{ itemId: cItem, unitId: "dev_house_02" }]);
    db.batch = batch;
    assert.ok(raced, "the race was staged");
    assert.equal(race.error?.code, "ROOM_NOT_FREE", JSON.stringify(race.body));
    assert.deepEqual(nightsOf(h, c.bookingCode), [{ unit_id: "dev_house_01", stay_date: "2027-03-01" }]);

    const viewer = await h.login(await h.user({ id: `viewer_${++seq}`, roles: ["CONTENT_ADMIN"] }));
    assert.equal((await choices(h, viewer, b.bookingCode)).status, 403);
    assert.equal((await change(h, viewer, b.bookingCode, [{ itemId, unitId: "dev_house_02" }])).status, 403);

    const camp = await book(h, { stay: { kind: "CAMPING", tents: 1 }, checkIn: "2027-02-20", checkOut: "2027-02-21" });
    assert.equal((await choices(h, admin, camp.bookingCode)).error?.code, "BOOKING_STATUS_INVALID", "tents brought by the guest have no room");
    assert.equal((await h.api("POST", `/api/admin/bookings/${other.bookingCode}/cancel`, { token: admin, body: { reason: "guest asked" } })).status, 200);
    assert.equal((await choices(h, admin, other.bookingCode)).error?.code, "BOOKING_STATUS_INVALID");
    // The house the cancelled booking held is free now.
    assert.equal((await change(h, admin, b.bookingCode, [{ itemId, unitId: "dev_house_02" }])).status, 200);
  });

  it("two houses in one booking can swap with each other; a stay not named keeps its house", async () => {
    const { h, admin } = await setup();
    const q = { checkIn: "2027-02-01", checkOut: "2027-02-02", adults: 2, children: 0, food: [], lang: "th",
      stays: [{ kind: "UNIT", unitId: "dev_house_01", adults: 1, children: 0 }, { kind: "UNIT", unitId: "dev_house_02", adults: 1, children: 0 }] };
    const quote = await h.api<QuoteDto>("POST", "/api/public/bookings/quote", { body: q });
    const both = await h.api<PublicBookingDto>("POST", "/api/public/bookings", {
      body: { ...q, customer: { name: "Two", phone: "0811113333" }, privacyAccepted: true, expectedTotalSatang: quote.data.totalSatang, idempotencyKey: key() },
    });
    assert.equal(both.status, 201, JSON.stringify(both.body));
    const stays = (await choices(h, admin, both.data.bookingCode)).data.stays;
    const a = stays.find((s) => s.unitId === "dev_house_01")!;
    const b = stays.find((s) => s.unitId === "dev_house_02")!;
    // Only one named, into the house the other stay holds: refused (the other keeps its house).
    assert.equal((await change(h, admin, both.data.bookingCode, [{ itemId: a.itemId, unitId: "dev_house_02" }])).error?.code, "ROOM_NOT_FREE");
    const swapped = await change(h, admin, both.data.bookingCode, [{ itemId: a.itemId, unitId: "dev_house_02" }, { itemId: b.itemId, unitId: "dev_house_01" }]);
    assert.equal(swapped.status, 200, JSON.stringify(swapped.body));
    assert.deepEqual(rows(h, "SELECT booking_item_id, unit_id FROM booking_unit_nights ORDER BY 2"),
      [{ booking_item_id: b.itemId, unit_id: "dev_house_01" }, { booking_item_id: a.itemId, unit_id: "dev_house_02" }]);
    assert.equal(swapped.data.totalSatang, both.data.totalSatang);
  });
});

describe("staff correct the guest's contact details", () => {
  it("bookings.edit: name, phone, e-mail, LINE ID; the guest then finds the booking with the new phone; audited", async () => {
    const { h, admin } = await setup();
    const b = await book(h, {});
    const oldPhone = h.db.get<{ p: string }>("SELECT customer_phone AS p FROM bookings WHERE booking_code = ?", b.bookingCode)!.p;
    const put = (body: Record<string, unknown>, token = admin) => h.api<AdminBookingDto>("PUT", `/api/admin/bookings/${b.bookingCode}/customer`, { token, body });
    const ok = await put({ name: "มณีรัตน์ ใหม่", phone: "081-234-5678", email: "new@example.com", lineId: "@newline" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([ok.data.customerName, ok.data.customerPhone, ok.data.customerEmail, ok.data.customerLineId],
      ["มณีรัตน์ ใหม่", "081-234-5678", "new@example.com", "@newline"]);
    assert.equal(h.db.get<{ p: string }>("SELECT customer_phone_normalized AS p FROM bookings WHERE booking_code = ?", b.bookingCode)!.p, "0812345678");
    const audit = h.db.get<{ o: string; n: string }>("SELECT old_value AS o, new_value AS n FROM audit_logs WHERE action = 'EDIT_BOOKING_CUSTOMER'")!;
    assert.deepEqual(Object.keys(JSON.parse(audit.n)).sort(), ["email", "lineId", "name", "phone"]);
    const lookup = (phone: string) => h.api("POST", "/api/public/bookings/lookup", { body: { bookingCode: b.bookingCode, phone } });
    assert.equal((await lookup("0812345678")).status, 200, "the new phone finds it");
    assert.notEqual((await lookup(oldPhone)).status, 200, "the old one no longer does");
    // Clearing the optional ones; nothing changed → no second audit.
    assert.equal((await put({ name: "มณีรัตน์ ใหม่", phone: "081-234-5678", email: null, lineId: null })).data.customerEmail, null);
    assert.equal((await put({ name: "มณีรัตน์ ใหม่", phone: "081-234-5678", email: null, lineId: null })).status, 200);
    assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'EDIT_BOOKING_CUSTOMER'")!.n, 2);
    // Invalid input.
    assert.equal((await put({ name: "", phone: "0812345678" })).status, 422);
    assert.equal((await put({ name: "A", phone: "abc" })).status, 422);
    assert.equal((await put({ name: "A", phone: "0812345678", email: "not-an-email" })).status, 422);
    assert.equal((await put({ name: "A", phone: "0812345678", extra: 1 })).status, 422);
    // Without bookings.edit.
    const viewer = await h.login(await h.user({ id: `viewer_${++seq}`, roles: ["CONTENT_ADMIN"] }));
    assert.equal((await put({ name: "X", phone: "0812345678" }, viewer)).status, 403);
  });
});
