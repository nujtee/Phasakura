import type { D1DatabaseLike, D1PreparedStatementLike } from "../env.ts";
import { SERVED, SERVED_LEGACY, type ServedSql } from "./food-served.sql.ts";
import { withFallback } from "./schema-fallback.ts";
import { containsPattern } from "./sql-like.ts";
import { STAY_NAMES_SQL, STAYS_JSON_SQL } from "./stay-sql.ts";

export interface BookingRow {
  id: string;
  booking_code: string;
  language_code: string;
  source: string;
  check_in: string;
  check_out: string;
  nights: number;
  adults: number;
  children: number;
  customer_name: string;
  customer_phone: string;
  customer_phone_normalized: string;
  customer_email: string | null;
  customer_line_id: string | null;
  customer_note: string | null;
  booking_status: string;
  payment_status: string;
  accommodation_subtotal_satang: number;
  food_subtotal_satang: number;
  subtotal_satang: number;
  discount_satang: number;
  total_satang: number;
  /** Deposit plan: amount asked online; null = full payment (migration 0025). */
  deposit_satang: number | null;
  /** App fee (migration 0027): units charged and the fee in satang (part of the subtotal / total). */
  app_fee_units: number;
  app_fee_satang: number;
  currency: string;
  expires_at: string | null;
  /** When the booking was confirmed (payment in); later payments are the rest of a deposit. */
  confirmed_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  idempotency_key: string | null;
  privacy_accepted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BookingItemRow {
  id: string;
  item_type: "HOUSE" | "VIP_TENT" | "OWN_TENT";
  unit_id: string | null;
  quantity: number;
  status: string;
  slug: string | null;
  unit_name_snapshot: string;
  pricing_type: "PER_UNIT_NIGHT" | "PER_ADULT_NIGHT";
  nightly_prices_json: string | null;
  snapshot_subtotal_satang: number;
  adults: number;
  children: number;
  /** Deposit plan: the part of this stay left for check-in (migration 0026). */
  pay_later_satang: number;
  /** Set when staff cancelled this stay alone (the booking goes on). */
  cancelled_at: string | null;
  cancel_reason: string | null;
}

export interface BookingIncludedRow {
  meal_name_snapshot: string;
  persons_per_night_snapshot: number;
  number_of_nights: number;
  category_code: string;
  booking_item_id: string;
  /** Name of the stay the meal comes with, and whether that stay is still on. */
  stay_name: string;
  item_status: string;
}

export interface BookingFoodRow {
  food_option_id: string;
  service_date: string;
  option_name_snapshot: string;
  category_code_snapshot: string;
  pricing_type_snapshot: "PER_PERSON" | "PER_SET" | "PER_ITEM" | "PER_NIGHT";
  unit_price_snapshot_satang: number;
  adults: number;
  children: number;
  quantity: number;
  included_quantity: number;
  subtotal_satang: number;
  status: string;
  /** The day and time the dish is really served (its own setting, else its category's). */
  served_date: string;
  served_time: string | null;
}

export interface AdminBookingListRow {
  id: string;
  booking_code: string;
  booking_status: string;
  payment_status: string;
  check_in: string;
  check_out: string;
  nights: number;
  adults: number;
  children: number;
  customer_name: string;
  customer_phone: string;
  total_satang: number;
  deposit_satang: number | null;
  /** Money received: verified / paid payments. */
  paid_satang: number;
  expires_at: string | null;
  created_at: string;
  item_type: "HOUSE" | "VIP_TENT" | "OWN_TENT";
  item_name: string;
  quantity: number;
  /** Every stay (STAYS_JSON_SQL). */
  stays_json: string | null;
  tarps: number;
}

export interface BookingTarpRow {
  quantity: number;
  price_per_night_satang: number;
  number_of_nights: number;
  subtotal_satang: number;
  status: string;
}

const bookingColumns = (deposit: string, fee: boolean) => `id, booking_code, language_code, source, check_in, check_out, nights, adults, children, customer_name,
  customer_phone, customer_phone_normalized, customer_email, customer_line_id, customer_note, booking_status, payment_status,
  accommodation_subtotal_satang, food_subtotal_satang, subtotal_satang, discount_satang, total_satang, ${deposit} AS deposit_satang, currency, expires_at,
  confirmed_at, cancelled_at, cancel_reason, idempotency_key, privacy_accepted_at, created_at, updated_at,
  ${fee ? "app_fee_units, app_fee_satang" : "0 AS app_fee_units, 0 AS app_fee_satang"}`;
const BOOKING_COLUMNS = bookingColumns("deposit_satang", true);
/** Before migration 0027: no booking has an app fee. */
const BOOKING_COLUMNS_NO_FEE = bookingColumns("deposit_satang", false);
/** Before migration 0025: no booking has a deposit either. */
const BOOKING_COLUMNS_LEGACY = bookingColumns("NULL", false);

/** Money received for booking `b` (verified / paid payments). What is still due = total_satang − this. */
export const PAID_SQL = `(SELECT COALESCE(SUM(${netPayment("p")}), 0) FROM payments p WHERE p.booking_id = b.id)`;

/**
 * Money kept from payment `p`: a verified / paid payment in full, and what is left of a partly refunded one (staff
 * refund what was paid for a cancelled stay, migration 0026). Same rule as trg_bookings_checkin_paid.
 */
export function netPayment(p: string): string {
  return `CASE WHEN ${p}.status IN ('VERIFIED', 'PAID') THEN ${p}.amount_satang
               WHEN ${p}.status = 'REFUNDED' THEN ${p}.amount_satang - COALESCE(${p}.refund_amount_satang, ${p}.amount_satang)
               ELSE 0 END`;
}

/** SQL for bookings. The service composes these statements into one atomic batch. */
export class BookingRepository {
  constructor(private readonly db: D1DatabaseLike) {}

  /** One booking by `where` (bound to ?1), readable before the latest booking migrations are applied. */
  private readBooking(where: string, value: string): Promise<BookingRow | null> {
    const read = (columns: string) => () => this.db.prepare(`SELECT ${columns} FROM bookings WHERE ${where}`).bind(value).first<BookingRow>();
    return withFallback(read(BOOKING_COLUMNS), () => withFallback(read(BOOKING_COLUMNS_NO_FEE), read(BOOKING_COLUMNS_LEGACY)));
  }

  findByCode(code: string): Promise<BookingRow | null> {
    return this.readBooking("booking_code = ?1", code);
  }

  /** Current and upcoming bookings made with this phone (for "forgot Booking ID": the code goes to the booking's e-mail). */
  async activeIdsByPhone(phoneNormalized: string, today: string, limit: number): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id FROM bookings
          WHERE customer_phone_normalized = ?1 AND check_out >= ?2 AND booking_status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
          ORDER BY check_in LIMIT ?3`,
      )
      .bind(phoneNormalized, today, limit)
      .all<{ id: string }>();
    return results.map((r) => r.id);
  }

  findById(id: string): Promise<BookingRow | null> {
    return this.readBooking("id = ?1", id);
  }

  findByIdempotencyKey(key: string): Promise<BookingRow | null> {
    return this.readBooking("idempotency_key = ?1", key);
  }

  /** The booking's stays in the order chosen (cancelled ones included: see `status` / `cancelled_at`). */
  async items(bookingId: string): Promise<BookingItemRow[]> {
    const read = async (extra: string) => (await this.db
      .prepare(
        `SELECT i.id, i.item_type, i.unit_id, i.quantity, i.status, u.slug, COALESCE(i.unit_name, s.unit_name_snapshot) AS unit_name_snapshot, s.pricing_type,
                s.nightly_prices_json, s.subtotal_satang AS snapshot_subtotal_satang, i.adults, i.children, ${extra}
           FROM booking_items i
           JOIN booking_price_snapshots s ON s.booking_item_id = i.id
           LEFT JOIN accommodation_units u ON u.id = i.unit_id
          WHERE i.booking_id = ?1 ORDER BY i.created_at, i.id`,
      )
      .bind(bookingId)
      .all<BookingItemRow>()).results;
    // Before migration 0026: one stay per booking, nothing left for check-in per stay, never cancelled alone.
    return withFallback(
      () => read("i.pay_later_satang, i.cancelled_at, i.cancel_reason"),
      () => read("0 AS pay_later_satang, NULL AS cancelled_at, NULL AS cancel_reason"),
    );
  }

  /** Tarp area snapshot of a booking (camping add-on), if it has one. */
  async tarp(bookingId: string): Promise<BookingTarpRow | null> {
    try {
      return await this.db
        .prepare("SELECT quantity, price_per_night_satang, number_of_nights, subtotal_satang, status FROM booking_tarps WHERE booking_id = ?1")
        .bind(bookingId)
        .first<BookingTarpRow>();
    } catch (error) {
      if (/no such table/i.test(String(error))) return null; // before migration 0021
      throw error;
    }
  }

  async includedMeals(bookingId: string): Promise<BookingIncludedRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT m.meal_name_snapshot, m.persons_per_night_snapshot, m.number_of_nights, c.code AS category_code,
                m.booking_item_id, COALESCE(i.unit_name, s.unit_name_snapshot) AS stay_name, i.status AS item_status
           FROM booking_included_meals m JOIN food_categories c ON c.id = m.food_category_id
           JOIN booking_items i ON i.id = m.booking_item_id
           JOIN booking_price_snapshots s ON s.booking_item_id = m.booking_item_id
          WHERE m.booking_id = ?1 ORDER BY i.created_at, i.id, c.sort_order, m.id`,
      )
      .bind(bookingId)
      .all<BookingIncludedRow>();
    return results;
  }

  async food(bookingId: string): Promise<BookingFoodRow[]> {
    // The day / time a dish is really served follows the dish's own setting (migration 0066), else its category's.
    return withFallback(() => this.foodWith(bookingId, SERVED), () => this.foodWith(bookingId, SERVED_LEGACY));
  }

  private async foodWith(bookingId: string, served: ServedSql): Promise<BookingFoodRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT f.food_option_id, f.service_date, f.option_name_snapshot, f.category_code_snapshot, f.pricing_type_snapshot,
                f.unit_price_snapshot_satang, f.adults, f.children, f.quantity, f.included_quantity, f.subtotal_satang, f.status,
                ${served.date} AS served_date, ${served.time} AS served_time
           FROM booking_food_items f JOIN food_options fo ON fo.id = f.food_option_id JOIN food_categories c ON c.id = fo.food_category_id
          WHERE f.booking_id = ?1
          ORDER BY f.service_date, f.category_code_snapshot, f.included_quantity DESC, f.option_name_snapshot`,
      )
      .bind(bookingId)
      .all<BookingFoodRow>();
    return results;
  }

  async list(filter: {
    status?: string; payment?: string; from?: string; to?: string; q?: string; qPhone?: string | null; before?: string; limit: number;
    /** Only confirmed deposit bookings that still owe money (taken at check-in or transferred before). */
    due?: boolean;
  }): Promise<AdminBookingListRow[]> {
    return withFallback(() => this.listWith(filter, "b.deposit_satang"), () => this.listWith(filter, "NULL"));
  }

  private async listWith(filter: {
    status?: string; payment?: string; from?: string; to?: string; q?: string; qPhone?: string | null; before?: string; limit: number;
    /** Only confirmed deposit bookings that still owe money (taken at check-in or transferred before). */
    due?: boolean;
  }, deposit: string): Promise<AdminBookingListRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT b.id, b.booking_code, b.booking_status, b.payment_status, b.check_in, b.check_out, b.nights, b.adults, b.children,
                b.customer_name, b.customer_phone, b.total_satang, ${deposit} AS deposit_satang, ${PAID_SQL} AS paid_satang, b.expires_at, b.created_at,
                i.item_type, COALESCE(${STAY_NAMES_SQL}, s.unit_name_snapshot) AS item_name, i.quantity, ${STAYS_JSON_SQL} AS stays_json,
                (SELECT COALESCE(SUM(t.quantity), 0) FROM booking_tarps t WHERE t.booking_id = b.id) AS tarps
           FROM bookings b
           JOIN booking_items i ON i.id = (SELECT id FROM booking_items WHERE booking_id = b.id ORDER BY created_at, id LIMIT 1)
           JOIN booking_price_snapshots s ON s.booking_item_id = i.id
          WHERE (?1 IS NULL OR b.booking_status = ?1)
            AND (?2 IS NULL OR b.check_out > ?2)
            AND (?3 IS NULL OR b.check_in <= ?3)
            AND (?4 IS NULL OR b.booking_code = ?4 OR b.customer_phone_normalized = ?5 OR b.customer_name LIKE ?6 ESCAPE '\\')
            AND (?7 IS NULL OR b.created_at < ?7)
            AND (?9 IS NULL OR b.payment_status = ?9)
            AND (?10 = 0 OR (b.booking_status = 'CONFIRMED' AND ${deposit} IS NOT NULL AND b.total_satang > ${PAID_SQL}))
          ORDER BY b.created_at DESC, b.id DESC LIMIT ?8`,
      )
      .bind(
        filter.status ?? null,
        filter.from ?? null,
        filter.to ?? null,
        filter.q ?? null,
        filter.qPhone ?? null,
        filter.q ? containsPattern(filter.q) : null,
        filter.before ?? null,
        filter.limit,
        filter.payment ?? null,
        filter.due ? 1 : 0,
      )
      .all<AdminBookingListRow>();
    return results;
  }

  async dueForExpiry(now: string, limit: number): Promise<{ id: string; booking_code: string; check_in: string; check_out: string }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, booking_code, check_in, check_out FROM bookings
          WHERE booking_status = 'PENDING' AND payment_status IN ('UNPAID', 'REJECTED') AND expires_at IS NOT NULL AND expires_at <= ?1
          ORDER BY expires_at LIMIT ?2`,
      )
      .bind(now, limit)
      .all<{ id: string; booking_code: string; check_in: string; check_out: string }>();
    return results;
  }

  // ================================================================ create (one atomic batch)

  insertBookingStatement(b: {
    id: string; code: string; lang: string; checkIn: string; checkOut: string; nights: number; adults: number; children: number;
    name: string; phone: string; phoneNormalized: string; email: string | null; lineId: string | null; note: string | null;
    accommodationSubtotal: number; foodSubtotal: number; total: number; deposit: number | null; currency: string; expiresAt: string;
    idempotencyKey: string; privacyAcceptedAt: string; now: string;
    /** App fee (migration 0027): units and satang; the insert trigger holds the credits or refuses the booking. */
    appFeeUnits?: number; appFeeSatang?: number;
  }): D1PreparedStatementLike {
    const feeUnits = b.appFeeUnits ?? 0;
    const fee = b.appFeeSatang ?? 0;
    // No fee (credit system off): the columns keep their default, so this insert also works before migration 0027.
    const feeColumns = fee > 0 ? ", app_fee_units, app_fee_satang" : "";
    const feeValues = fee > 0 ? ", ?24, ?25" : "";
    const binds: unknown[] = [b.id, b.code, b.lang, b.checkIn, b.checkOut, b.nights, b.adults, b.children, b.name, b.phone, b.phoneNormalized,
      b.email, b.lineId, b.note, b.accommodationSubtotal, b.foodSubtotal, b.accommodationSubtotal + b.foodSubtotal + fee,
      b.currency, b.expiresAt, b.idempotencyKey, b.privacyAcceptedAt, b.now, b.deposit, ...(fee > 0 ? [feeUnits, fee] : [])];
    return this.db
      .prepare(
        `INSERT INTO bookings (id, booking_code, language_code, source, check_in, check_out, nights, adults, children,
           customer_name, customer_phone, customer_phone_normalized, customer_email, customer_line_id, customer_note,
           booking_status, payment_status, accommodation_subtotal_satang, food_subtotal_satang, subtotal_satang,
           discount_satang, total_satang, currency, expires_at, idempotency_key, privacy_accepted_at, created_at, updated_at,
           deposit_satang${feeColumns})
         VALUES (?1, ?2, ?3, 'WEB', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'PENDING', 'UNPAID', ?15, ?16, ?17, 0, ?17,
           ?18, ?19, ?20, ?21, ?22, ?22, ?23${feeValues})`,
      )
      .bind(...binds);
  }

  /**
   * One stay of the booking. `payLater`: the part of this stay left for check-in on a deposit plan (migration 0026).
   * `order` keeps the stays in the order chosen (created_at + order milliseconds, all in the same batch).
   */
  insertItemStatement(i: {
    id: string; bookingId: string; type: string; unitId: string | null; quantity: number; adults: number; children: number;
    payLater: number; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_items (id, booking_id, item_type, unit_id, quantity, adults, children, created_at, pay_later_satang)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(i.id, i.bookingId, i.type, i.unitId, i.quantity, i.adults, i.children, i.now, i.payLater);
  }

  /** PK (unit_id, stay_date) makes a second booking of the same night fail the whole batch. */
  lockNightStatement(unitId: string, date: string, bookingId: string, itemId: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_unit_nights (unit_id, stay_date, booking_id, booking_item_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(unitId, date, bookingId, itemId, now);
  }

  /**
   * Camping: create the night row at the *current* default capacity (read inside the
   * transaction, never a value cached at quote time), then take tents.
   * CHECK (tents_used <= max_tents) rejects overflow and rolls back the whole booking.
   */
  reserveTentsStatements(date: string, tents: number, now: string): D1PreparedStatementLike[] {
    return [
      this.db
        .prepare(
          `INSERT OR IGNORE INTO camping_night_inventory (stay_date, max_tents, tents_used, is_override, updated_at)
           SELECT ?1, max_tents_per_night, 0, 0, ?2 FROM camping_settings WHERE id = 1`,
        )
        .bind(date, now),
      this.db
        .prepare("UPDATE camping_night_inventory SET tents_used = tents_used + ?2, updated_at = ?3 WHERE stay_date = ?1")
        .bind(date, tents, now),
    ];
  }

  /** Tarp areas: same pattern as tents — night row at the current default, then take; CHECK rejects overflow. */
  reserveTarpStatements(date: string, quantity: number, now: string): D1PreparedStatementLike[] {
    return [
      this.db
        .prepare(
          `INSERT OR IGNORE INTO camping_tarp_night_inventory (stay_date, max_tarps, tarps_used, updated_at)
           SELECT ?1, max_tarps_per_night, 0, ?2 FROM camping_settings WHERE id = 1`,
        )
        .bind(date, now),
      this.db
        .prepare("UPDATE camping_tarp_night_inventory SET tarps_used = tarps_used + ?2, updated_at = ?3 WHERE stay_date = ?1")
        .bind(date, quantity, now),
    ];
  }

  /** Tarp price snapshot (immutable money fields; triggers check camping + option offered). */
  insertTarpStatement(t: {
    id: string; bookingId: string; quantity: number; pricePerNight: number; nights: number; subtotal: number; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_tarps (id, booking_id, quantity, price_per_night_satang, number_of_nights, subtotal_satang, status, captured_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ACTIVE', ?7)`,
      )
      .bind(t.id, t.bookingId, t.quantity, t.pricePerNight, t.nights, t.subtotal, t.now);
  }

  insertPriceSnapshotStatement(s: {
    id: string; bookingId: string; itemId: string; unitId: string | null; name: string; unitType: string; price: number;
    pricingType: string; quantity: number; nights: number; adults: number; children: number; nightlyJson: string;
    subtotal: number; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_price_snapshots (id, booking_id, booking_item_id, unit_id, unit_name_snapshot, unit_type,
           price_snapshot_satang, pricing_type, quantity, number_of_nights, adult_count, child_count, nightly_prices_json,
           subtotal_satang, discount_satang, total_satang, captured_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?14, ?15)`,
      )
      .bind(s.id, s.bookingId, s.itemId, s.unitId, s.name, s.unitType, s.price, s.pricingType, s.quantity, s.nights,
        s.adults, s.children, s.nightlyJson, s.subtotal, s.now);
  }

  insertIncludedMealStatement(m: {
    id: string; bookingId: string; itemId: string; includedMealId: string; categoryId: string; optionId: string | null;
    name: string; persons: number; nights: number; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_included_meals (id, booking_id, booking_item_id, included_meal_id, food_category_id, food_option_id,
           meal_name_snapshot, persons_per_night_snapshot, number_of_nights, captured_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      )
      .bind(m.id, m.bookingId, m.itemId, m.includedMealId, m.categoryId, m.optionId, m.name, m.persons, m.nights, m.now);
  }

  /** Same pattern as camping: CHECK(used_quantity <= max_quantity) rejects overflow atomically. */
  reserveFoodStatements(categoryId: string, date: string, quantity: number, defaultMax: number, now: string): D1PreparedStatementLike[] {
    return [
      this.db
        .prepare(
          `INSERT OR IGNORE INTO food_daily_capacity (food_category_id, service_date, max_quantity, used_quantity, updated_at)
           VALUES (?1, ?2, ?3, 0, ?4)`,
        )
        .bind(categoryId, date, defaultMax, now),
      this.db
        .prepare(
          `UPDATE food_daily_capacity SET used_quantity = used_quantity + ?3, updated_at = ?4
            WHERE food_category_id = ?1 AND service_date = ?2`,
        )
        .bind(categoryId, date, quantity, now),
    ];
  }

  /** Kitchen orders a booking already has (stays added later grow these instead of creating a second one). */
  async foodOrdersOf(bookingId: string): Promise<{ id: string; food_category_id: string; service_date: string }[]> {
    const { results } = await this.db
      .prepare("SELECT id, food_category_id, service_date FROM food_orders WHERE booking_id = ?1")
      .bind(bookingId)
      .all<{ id: string; food_category_id: string; service_date: string }>();
    return results;
  }

  /** More people / portions on an existing kitchen order (a cancelled one opens again). */
  growFoodOrderStatement(orderId: string, persons: number, reserved: number, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `UPDATE food_orders SET total_persons = total_persons + ?2, capacity_reserved = capacity_reserved + ?3,
           status = CASE WHEN status = 'CANCELLED' THEN 'PENDING' ELSE status END, updated_at = ?4
          WHERE id = ?1`,
      )
      .bind(orderId, persons, reserved, now);
  }

  /**
   * Guest adds stays before paying (migration 0059): the whole batch stops (BATCH_GUARD) unless the booking is
   * exactly as read — still waiting for its first payment, not run out of time, no payment of any kind.
   */
  addStaysGuardStatement(bookingId: string, readAt: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO batch_guards (reason) SELECT 'ADD_STAYS'
          WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE id = ?1 AND updated_at = ?2 AND booking_status = 'PENDING'
                              AND payment_status = 'UNPAID' AND (expires_at IS NULL OR expires_at > ?3))
             OR EXISTS (SELECT 1 FROM payments WHERE booking_id = ?1)`,
      )
      .bind(bookingId, readAt, now);
  }

  /** The booking's money and guests once the added stays are in (CHECKs: subtotal / total add up, deposit below total). */
  addStaysBookingStatement(b: {
    id: string; adults: number; children: number; accommodation: number; food: number; appFeeSatang: number; appFeeUnits: number;
    total: number; deposit: number | null; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `UPDATE bookings SET adults = ?2, children = ?3, accommodation_subtotal_satang = ?4, food_subtotal_satang = ?5,
           app_fee_satang = ?6, app_fee_units = ?7, subtotal_satang = ?4 + ?5 + ?6, total_satang = ?8, deposit_satang = ?9, updated_at = ?10
          WHERE id = ?1`,
      )
      .bind(b.id, b.adults, b.children, b.accommodation, b.food, b.appFeeSatang, b.appFeeUnits, b.total, b.deposit, b.now);
  }

  insertFoodOrderStatement(o: {
    id: string; bookingId: string; categoryId: string; date: string; persons: number; reserved: number; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO food_orders (id, booking_id, food_category_id, service_date, status, total_persons, capacity_reserved,
           created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'PENDING', ?5, ?6, ?7, ?7)`,
      )
      .bind(o.id, o.bookingId, o.categoryId, o.date, o.persons, o.reserved, o.now);
  }

  /** `itemId`: the stay an included meal comes with (it goes with that stay if staff cancel it); null for extra food. */
  insertFoodItemStatement(f: {
    id: string; bookingId: string; orderId: string; optionId: string; date: string; name: string; categoryCode: string;
    pricingType: string; unitPrice: number; childPricing: string; childPrice: number | null; adults: number; children: number;
    quantity: number; included: number; subtotal: number; itemId: string | null; now: string;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_food_items (id, booking_id, food_order_id, food_option_id, service_date, option_name_snapshot,
           category_code_snapshot, pricing_type_snapshot, unit_price_snapshot_satang, child_pricing_snapshot,
           child_price_snapshot_satang, adults, children, quantity, included_quantity, subtotal_satang, created_at, booking_item_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
      )
      .bind(f.id, f.bookingId, f.orderId, f.optionId, f.date, f.name, f.categoryCode, f.pricingType, f.unitPrice,
        f.childPricing, f.childPrice, f.adults, f.children, f.quantity, f.included, f.subtotal, f.now, f.itemId);
  }

  // ================================================================ cancel one stay (the booking goes on)

  /**
   * Staff cancel one stay of a booking that holds several (migration 0026). Statement 1 marks the stay cancelled only
   * while the booking is still exactly as read (status live, same updated_at) and RETURNs its id; every later
   * statement runs only if that happened (marker: the stay's cancelled_at = now). The booking's money is the
   * caller's calculation from that same read: totals, guests and the deposit worked out from the stays left.
   */
  cancelStayStatements(c: {
    bookingId: string; itemId: string; readAt: string; reason: string; now: string;
    checkIn: string; checkOut: string;
    /** Own-tent camping: tents to give back, and whether its tarp area goes too. */
    tents: number; tarp: boolean;
    booking: { accommodation: number; total: number; deposit: number | null; adults: number; children: number; appFeeSatang: number; appFeeUnits: number; feeChanged: boolean };
  }): D1PreparedStatementLike[] {
    const db = this.db;
    // ?1 = item, ?2 = booking, ?3 = now in every statement after the first.
    const done = "EXISTS (SELECT 1 FROM booking_items WHERE id = ?1 AND booking_id = ?2 AND cancelled_at = ?3)";
    const head = [c.itemId, c.bookingId, c.now] as const;
    const statements: D1PreparedStatementLike[] = [
      db
        .prepare(
          `UPDATE booking_items SET status = 'CANCELLED', cancelled_at = ?3, cancel_reason = ?4
            WHERE id = ?1 AND booking_id = ?2 AND status = 'ACTIVE'
              AND EXISTS (SELECT 1 FROM bookings WHERE id = ?2 AND booking_status IN ('PENDING', 'CONFIRMED') AND updated_at = ?5)
              AND (SELECT COUNT(*) FROM booking_items WHERE booking_id = ?2 AND status = 'ACTIVE') >= 2
            RETURNING id`,
        )
        .bind(...head, c.reason, c.readAt),
      // The booking without that stay (CHECKs: total = accommodation + food, deposit below the total, an adult left).
      db
        .prepare(
          c.booking.feeChanged
            ? `UPDATE bookings SET accommodation_subtotal_satang = ?4, subtotal_satang = ?4 + food_subtotal_satang + ?9,
                 total_satang = ?5, deposit_satang = ?6, adults = ?7, children = ?8, app_fee_satang = ?9, app_fee_units = ?10, updated_at = ?3
                WHERE id = ?2 AND ${done}`
            // The app fee stays as it is (none, or already paid): it is still part of the subtotal.
            : `UPDATE bookings SET accommodation_subtotal_satang = ?4, subtotal_satang = ?4 + food_subtotal_satang + ?9,
                 total_satang = ?5, deposit_satang = ?6, adults = ?7, children = ?8, updated_at = ?3
                WHERE id = ?2 AND ${done}`,
        )
        .bind(...head, c.booking.accommodation, c.booking.total, c.booking.deposit, c.booking.adults, c.booking.children,
          c.booking.appFeeSatang, ...(c.booking.feeChanged ? [c.booking.appFeeUnits] : [])),
      // Its nights free up for other guests.
      db.prepare(`DELETE FROM booking_unit_nights WHERE booking_item_id = ?1 AND booking_id = ?2 AND ${done}`).bind(...head),
    ];
    if (c.tents > 0) {
      statements.push(
        db
          .prepare(
            `UPDATE camping_night_inventory SET tents_used = MAX(0, tents_used - ?4), updated_at = ?3
              WHERE stay_date >= ?5 AND stay_date < ?6 AND ${done}`,
          )
          .bind(...head, c.tents, c.checkIn, c.checkOut),
      );
    }
    if (c.tarp) {
      statements.push(
        db
          .prepare(
            `UPDATE camping_tarp_night_inventory
                SET tarps_used = MAX(0, tarps_used - (SELECT COALESCE(SUM(quantity), 0) FROM booking_tarps WHERE booking_id = ?2 AND status = 'ACTIVE')),
                    updated_at = ?3
              WHERE stay_date >= ?4 AND stay_date < ?5 AND ${done}`,
          )
          .bind(...head, c.checkIn, c.checkOut),
        db.prepare(`UPDATE booking_tarps SET status = 'CANCELLED' WHERE booking_id = ?2 AND status = 'ACTIVE' AND ${done}`).bind(...head),
      );
    }
    statements.push(
      // Meals that came with the stay: the kitchen cooks for fewer people (an order left with nothing is cancelled).
      db
        .prepare(
          `UPDATE food_orders
              SET total_persons = MAX(0, total_persons - (SELECT COALESCE(SUM(f.quantity), 0) FROM booking_food_items f
                                                          WHERE f.food_order_id = food_orders.id AND f.booking_item_id = ?1 AND f.status = 'ACTIVE')),
                  updated_at = ?3
            WHERE booking_id = ?2 AND status <> 'CANCELLED'
              AND id IN (SELECT food_order_id FROM booking_food_items WHERE booking_item_id = ?1 AND status = 'ACTIVE') AND ${done}`,
        )
        .bind(...head),
      db.prepare(`UPDATE booking_food_items SET status = 'CANCELLED' WHERE booking_item_id = ?1 AND status = 'ACTIVE' AND ${done}`).bind(...head),
      db
        .prepare(
          `UPDATE food_orders SET status = 'CANCELLED', updated_at = ?3
            WHERE booking_id = ?2 AND status IN ('PENDING', 'CONFIRMED') AND capacity_reserved = 0
              AND NOT EXISTS (SELECT 1 FROM booking_food_items f WHERE f.food_order_id = food_orders.id AND f.status = 'ACTIVE') AND ${done}`,
        )
        .bind(...head),
      // A PayPal order made for the old amount is no longer valid.
      db
        .prepare(`UPDATE paypal_orders SET status = 'CANCELLED', failure_code = 'BOOKING_CHANGED', updated_at = ?3 WHERE booking_id = ?2 AND status = 'CREATED' AND ${done}`)
        .bind(...head),
    );
    return statements;
  }

  // ================================================================ end of a hold (cancel / expire)

  /** PENDING + UNPAID + past expiry → EXPIRED. RETURNING tells the caller whether this call made the change. */
  expireStatement(bookingId: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `UPDATE bookings SET booking_status = 'EXPIRED', updated_at = ?2
          WHERE id = ?1 AND booking_status = 'PENDING' AND payment_status IN ('UNPAID', 'REJECTED') AND expires_at <= ?2
          RETURNING id`,
      )
      .bind(bookingId, now);
  }

  /** Staff correct the guest's name / phone / e-mail / LINE ID. */
  updateCustomerStatement(bookingId: string, c: { name: string; phone: string; phoneNormalized: string; email: string | null; lineId: string | null }, now: string) {
    return this.db
      .prepare(
        `UPDATE bookings SET customer_name = ?2, customer_phone = ?3, customer_phone_normalized = ?4, customer_email = ?5,
                customer_line_id = ?6, updated_at = ?7 WHERE id = ?1`,
      )
      .bind(bookingId, c.name, c.phone, c.phoneNormalized, c.email, c.lineId, now);
  }

  /** Stay lifecycle step (check-in / check-out / no-show). Only from the expected status. */
  transitionStatement(bookingId: string, from: string, to: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(`UPDATE bookings SET booking_status = ?3, updated_at = ?4 WHERE id = ?1 AND booking_status = ?2 RETURNING id`)
      .bind(bookingId, from, to, now);
  }

  async settings(): Promise<{ hold_minutes: number; max_nights: number; max_advance_days: number; max_tents_per_booking: number; updated_at: string } | null> {
    return this.db
      .prepare("SELECT hold_minutes, max_nights, max_advance_days, max_tents_per_booking, updated_at FROM booking_settings WHERE id = 1")
      .first();
  }

  /** The child age set in Admin (migration 0057): null = not set; undefined = before the migration. */
  async childMaxAge(): Promise<number | null | undefined> {
    return withFallback(
      async () => (await this.db.prepare("SELECT child_max_age FROM booking_settings WHERE id = 1").first<{ child_max_age: number | null }>())?.child_max_age ?? null,
      async () => undefined,
    );
  }

  /** Guests must give an e-mail address (migration 0058); undefined = before the migration (not asked). */
  async requireEmail(): Promise<boolean | undefined> {
    return withFallback(
      async () => ((await this.db.prepare("SELECT require_email FROM booking_settings WHERE id = 1").first<{ require_email: number }>())?.require_email ?? 1) === 1,
      async () => undefined,
    );
  }

  requireEmailStatement(on: boolean): D1PreparedStatementLike {
    return this.db.prepare("UPDATE booking_settings SET require_email = ?1 WHERE id = 1").bind(on ? 1 : 0);
  }

  /** Written on its own, after the row exists (migration 0057). */
  childMaxAgeStatement(age: number | null): D1PreparedStatementLike {
    return this.db.prepare("UPDATE booking_settings SET child_max_age = ?1 WHERE id = 1").bind(age);
  }

  saveSettingsStatement(s: { holdMinutes: number; maxNights: number; maxAdvanceDays: number; maxTentsPerBooking: number }, actorId: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO booking_settings (id, hold_minutes, max_nights, max_advance_days, max_tents_per_booking, updated_at, updated_by)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (id) DO UPDATE SET hold_minutes = excluded.hold_minutes, max_nights = excluded.max_nights,
           max_advance_days = excluded.max_advance_days, max_tents_per_booking = excluded.max_tents_per_booking,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .bind(s.holdMinutes, s.maxNights, s.maxAdvanceDays, s.maxTentsPerBooking, now, actorId);
  }

  cancelStatement(bookingId: string, actorId: string, reason: string, now: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `UPDATE bookings SET booking_status = 'CANCELLED', cancelled_at = ?3, cancelled_by = ?2, cancel_reason = ?4, updated_at = ?3
          WHERE id = ?1 AND booking_status IN ('PENDING', 'CONFIRMED')
          RETURNING id`,
      )
      .bind(bookingId, actorId, now, reason);
  }

  /**
   * Gives back nights, tents and kitchen portions. Every statement only acts when the
   * booking is already CANCELLED/EXPIRED *and* the resource is still held (item ACTIVE,
   * capacity_reserved > 0), so running it twice can never release twice.
   * Must follow the status change inside the same batch.
   */
  // ================================================================ an expired booking paid after all (migration 0037)

  /**
   * EXPIRED → CONFIRMED with the payment staff recorded. Statement 1 changes the booking only while it is still
   * EXPIRED (and RETURNs its id); every later statement runs only if that happened (marker: CONFIRMED, confirmed_at
   * = now). The stays the expiry released (cancelled, no cancelled_at — a stay staff cancelled alone keeps its own)
   * take their nights, tents, tarp area and meals again; a UNIQUE / CHECK failure rolls the whole batch back.
   */
  reinstateStatements(r: {
    bookingId: string; now: string; nights: string[];
    units: { itemId: string; unitId: string }[]; tents: number; tarps: number;
  }): D1PreparedStatementLike[] {
    const db = this.db;
    const done = "EXISTS (SELECT 1 FROM bookings WHERE id = ?1 AND booking_status = 'CONFIRMED' AND confirmed_at = ?2)";
    const head = [r.bookingId, r.now] as const;
    const statements: D1PreparedStatementLike[] = [
      db
        .prepare(
          `UPDATE bookings SET booking_status = 'CONFIRMED', payment_status = 'PAID', confirmed_at = ?2, expires_at = NULL, updated_at = ?2
            WHERE id = ?1 AND booking_status = 'EXPIRED' AND payment_status IN ('UNPAID', 'REJECTED')
            RETURNING id`,
        )
        .bind(...head),
      db
        .prepare(`UPDATE booking_items SET status = 'ACTIVE' WHERE booking_id = ?1 AND status = 'CANCELLED' AND cancelled_at IS NULL AND ${done}`)
        .bind(...head),
    ];
    for (const u of r.units) {
      for (const night of r.nights) {
        statements.push(
          db
            .prepare(
              `INSERT INTO booking_unit_nights (unit_id, stay_date, booking_id, booking_item_id, created_at)
               SELECT ?3, ?4, ?1, ?5, ?2 WHERE ${done}`,
            )
            .bind(...head, u.unitId, night, u.itemId),
        );
      }
    }
    for (const night of r.nights) {
      if (r.tents > 0) {
        statements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO camping_night_inventory (stay_date, max_tents, tents_used, is_override, updated_at)
               SELECT ?3, max_tents_per_night, 0, 0, ?2 FROM camping_settings WHERE id = 1 AND ${done}`,
            )
            .bind(...head, night),
          db.prepare(`UPDATE camping_night_inventory SET tents_used = tents_used + ?4, updated_at = ?2 WHERE stay_date = ?3 AND ${done}`)
            .bind(...head, night, r.tents),
        );
      }
      if (r.tarps > 0) {
        statements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO camping_tarp_night_inventory (stay_date, max_tarps, tarps_used, updated_at)
               SELECT ?3, max_tarps_per_night, 0, ?2 FROM camping_settings WHERE id = 1 AND ${done}`,
            )
            .bind(...head, night),
          db.prepare(`UPDATE camping_tarp_night_inventory SET tarps_used = tarps_used + ?4, updated_at = ?2 WHERE stay_date = ?3 AND ${done}`)
            .bind(...head, night, r.tarps),
        );
      }
    }
    if (r.tarps > 0) {
      statements.push(db.prepare(`UPDATE booking_tarps SET status = 'ACTIVE' WHERE booking_id = ?1 AND status = 'CANCELLED' AND ${done}`).bind(...head));
    }
    statements.push(
      // Meals: extra food, and meals that came with a stay taken back (not those of a stay cancelled alone).
      db
        .prepare(
          `UPDATE booking_food_items SET status = 'ACTIVE'
            WHERE booking_id = ?1 AND status = 'CANCELLED' AND ${done}
              AND (booking_item_id IS NULL OR booking_item_id IN (SELECT id FROM booking_items WHERE booking_id = ?1 AND status = 'ACTIVE'))`,
        )
        .bind(...head),
      // Orders with a meal again; portions taken from the kitchen's daily limit where the meal has one.
      db
        .prepare(
          `UPDATE food_orders
              SET status = 'PENDING', updated_at = ?2,
                  capacity_reserved = CASE WHEN (SELECT default_daily_capacity FROM food_categories c WHERE c.id = food_orders.food_category_id) IS NULL THEN 0
                    ELSE (SELECT COALESCE(SUM(f.quantity), 0) FROM booking_food_items f
                           WHERE f.food_order_id = food_orders.id AND f.status = 'ACTIVE' AND f.included_quantity = 0) END
            WHERE booking_id = ?1 AND status = 'CANCELLED' AND ${done}
              AND EXISTS (SELECT 1 FROM booking_food_items f WHERE f.food_order_id = food_orders.id AND f.status = 'ACTIVE')`,
        )
        .bind(...head),
      db
        .prepare(
          `INSERT OR IGNORE INTO food_daily_capacity (food_category_id, service_date, max_quantity, used_quantity, updated_at)
           SELECT o.food_category_id, o.service_date, c.default_daily_capacity, 0, ?2
             FROM food_orders o JOIN food_categories c ON c.id = o.food_category_id
            WHERE o.booking_id = ?1 AND o.capacity_reserved > 0 AND c.default_daily_capacity IS NOT NULL AND ${done}`,
        )
        .bind(...head),
      db
        .prepare(
          `UPDATE food_daily_capacity
              SET used_quantity = used_quantity + (SELECT COALESCE(SUM(o.capacity_reserved), 0) FROM food_orders o
                                                   WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                                                     AND o.service_date = food_daily_capacity.service_date),
                  updated_at = ?2
            WHERE ${done}
              AND EXISTS (SELECT 1 FROM food_orders o
                           WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                             AND o.service_date = food_daily_capacity.service_date AND o.capacity_reserved > 0)`,
        )
        .bind(...head),
    );
    return statements;
  }

  releaseStatements(bookingId: string, checkIn: string, checkOut: string, now: string): D1PreparedStatementLike[] {
    const ended = `EXISTS (SELECT 1 FROM bookings WHERE id = ?1 AND booking_status IN ('CANCELLED', 'EXPIRED'))`;
    return [
      this.db.prepare(`DELETE FROM booking_unit_nights WHERE booking_id = ?1 AND ${ended}`).bind(bookingId),
      this.db
        .prepare(
          `UPDATE camping_night_inventory
              SET tents_used = MAX(0, tents_used - (SELECT COALESCE(SUM(quantity), 0) FROM booking_items
                                                    WHERE booking_id = ?1 AND item_type = 'OWN_TENT' AND status = 'ACTIVE')),
                  updated_at = ?4
            WHERE stay_date >= ?2 AND stay_date < ?3 AND ${ended}
              AND EXISTS (SELECT 1 FROM booking_items WHERE booking_id = ?1 AND item_type = 'OWN_TENT' AND status = 'ACTIVE')`,
        )
        .bind(bookingId, checkIn, checkOut, now),
      this.db
        .prepare(
          `UPDATE food_daily_capacity
              SET used_quantity = MAX(0, used_quantity - (SELECT o.capacity_reserved FROM food_orders o
                                                          WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                                                            AND o.service_date = food_daily_capacity.service_date)),
                  updated_at = ?2
            WHERE ${ended}
              AND EXISTS (SELECT 1 FROM food_orders o
                           WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                             AND o.service_date = food_daily_capacity.service_date AND o.capacity_reserved > 0)`,
        )
        .bind(bookingId, now),
      this.db
        .prepare(`UPDATE food_orders SET capacity_reserved = 0, status = 'CANCELLED', updated_at = ?2 WHERE booking_id = ?1 AND ${ended}`)
        .bind(bookingId, now),
      this.db.prepare(`UPDATE booking_food_items SET status = 'CANCELLED' WHERE booking_id = ?1 AND status = 'ACTIVE' AND ${ended}`).bind(bookingId),
      // Tarp areas: give the nights back, then mark the snapshot cancelled (counter first: it reads the ACTIVE rows).
      this.db
        .prepare(
          `UPDATE camping_tarp_night_inventory
              SET tarps_used = MAX(0, tarps_used - (SELECT COALESCE(SUM(quantity), 0) FROM booking_tarps
                                                    WHERE booking_id = ?1 AND status = 'ACTIVE')),
                  updated_at = ?4
            WHERE stay_date >= ?2 AND stay_date < ?3 AND ${ended}
              AND EXISTS (SELECT 1 FROM booking_tarps WHERE booking_id = ?1 AND status = 'ACTIVE')`,
        )
        .bind(bookingId, checkIn, checkOut, now),
      this.db.prepare(`UPDATE booking_tarps SET status = 'CANCELLED' WHERE booking_id = ?1 AND status = 'ACTIVE' AND ${ended}`).bind(bookingId),
      this.db.prepare(`UPDATE booking_items SET status = 'CANCELLED' WHERE booking_id = ?1 AND status = 'ACTIVE' AND ${ended}`).bind(bookingId),
    ];
  }

  /**
   * Guests left early (CHECKED_OUT before the check-out date): give back the nights from `from` (today) on —
   * rooms / VIP tents, own-tent camping, tarp areas — and the meals of those days the kitchen has not started.
   * Earlier nights stay sold. Done once per booking: the first statement RETURNs the id only when it applies,
   * and the RELEASE_NIGHTS audit row written in the same batch marks it done.
   */
  releaseFromStatements(bookingId: string, from: string, now: string): D1PreparedStatementLike[] {
    const open = `EXISTS (SELECT 1 FROM bookings WHERE id = ?1 AND booking_status = 'CHECKED_OUT' AND check_out > ?2)
      AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE module = 'bookings' AND record_id = ?1 AND action = 'RELEASE_NIGHTS')`;
    const until = "(SELECT check_out FROM bookings WHERE id = ?1)";
    const notStarted = "('PENDING', 'CONFIRMED')";
    return [
      this.db.prepare(`UPDATE bookings SET updated_at = ?3 WHERE id = ?1 AND ${open} RETURNING id`).bind(bookingId, from, now),
      this.db.prepare(`DELETE FROM booking_unit_nights WHERE booking_id = ?1 AND stay_date >= ?2 AND ${open}`).bind(bookingId, from),
      this.db
        .prepare(
          `UPDATE camping_night_inventory
              SET tents_used = MAX(0, tents_used - (SELECT COALESCE(SUM(quantity), 0) FROM booking_items
                                                    WHERE booking_id = ?1 AND item_type = 'OWN_TENT' AND status = 'ACTIVE')),
                  updated_at = ?3
            WHERE stay_date >= ?2 AND stay_date < ${until} AND ${open}
              AND EXISTS (SELECT 1 FROM booking_items WHERE booking_id = ?1 AND item_type = 'OWN_TENT' AND status = 'ACTIVE')`,
        )
        .bind(bookingId, from, now),
      this.db
        .prepare(
          `UPDATE camping_tarp_night_inventory
              SET tarps_used = MAX(0, tarps_used - (SELECT COALESCE(SUM(quantity), 0) FROM booking_tarps
                                                    WHERE booking_id = ?1 AND status = 'ACTIVE')),
                  updated_at = ?3
            WHERE stay_date >= ?2 AND stay_date < ${until} AND ${open}
              AND EXISTS (SELECT 1 FROM booking_tarps WHERE booking_id = ?1 AND status = 'ACTIVE')`,
        )
        .bind(bookingId, from, now),
      // Meals from today the kitchen has not started: capacity back first (it reads the orders), then the lines, then the orders.
      this.db
        .prepare(
          `UPDATE food_daily_capacity
              SET used_quantity = MAX(0, used_quantity - (SELECT o.capacity_reserved FROM food_orders o
                                                          WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                                                            AND o.service_date = food_daily_capacity.service_date)),
                  updated_at = ?3
            WHERE service_date >= ?2 AND ${open}
              AND EXISTS (SELECT 1 FROM food_orders o
                           WHERE o.booking_id = ?1 AND o.food_category_id = food_daily_capacity.food_category_id
                             AND o.service_date = food_daily_capacity.service_date AND o.capacity_reserved > 0 AND o.status IN ${notStarted})`,
        )
        .bind(bookingId, from, now),
      this.db
        .prepare(
          `UPDATE booking_food_items SET status = 'CANCELLED'
            WHERE booking_id = ?1 AND status = 'ACTIVE' AND service_date >= ?2 AND ${open}
              AND food_order_id IN (SELECT id FROM food_orders WHERE booking_id = ?1 AND status IN ${notStarted})`,
        )
        .bind(bookingId, from),
      this.db
        .prepare(
          `UPDATE food_orders SET capacity_reserved = 0, status = 'CANCELLED', status_changed_at = ?3, updated_at = ?3
            WHERE booking_id = ?1 AND service_date >= ?2 AND status IN ${notStarted} AND ${open}`,
        )
        .bind(bookingId, from, now),
    ];
  }

  /** What a checked-out booking still holds from `from` on (rooms, camping, tarp), unless already given back. */
  async heldFrom(bookingId: string, from: string): Promise<{ nights: number; released: boolean }> {
    const row = await this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM booking_unit_nights WHERE booking_id = ?1 AND stay_date >= ?2) AS unit_nights,
           (SELECT CAST(julianday(check_out) - julianday(?2) AS INTEGER) FROM bookings WHERE id = ?1) AS days_left,
           EXISTS (SELECT 1 FROM booking_items WHERE booking_id = ?1 AND item_type = 'OWN_TENT' AND status = 'ACTIVE') AS camping,
           EXISTS (SELECT 1 FROM audit_logs WHERE module = 'bookings' AND record_id = ?1 AND action = 'RELEASE_NIGHTS') AS released`,
      )
      .bind(bookingId, from)
      .first<{ unit_nights: number; days_left: number | null; camping: number; released: number }>();
    const released = Boolean(row?.released);
    const days = Math.max(0, row?.days_left ?? 0);
    const nights = released ? 0 : Math.max(row?.unit_nights ?? 0, row?.camping ? days : 0);
    return { nights, released };
  }

}
