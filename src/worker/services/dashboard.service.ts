import type { IcalChannel } from "../../shared/channel-types.ts";
import { parseStays } from "../repositories/stay-sql.ts";
import { stayActions } from "../../shared/stay.ts";
import { balanceDue } from "../../shared/booking-rules.ts";
import type { BookingStatus, PaymentStatus } from "../../shared/booking-types.ts";
import type { CalendarDto, DashboardDto, OtaStayDto, RevenueDto, StayRowDto } from "../../shared/dashboard-types.ts";
import { CALENDAR_MAX_DAYS } from "../../shared/dashboard-types.ts";
import { addDays, diffDays, isIsoDate, monthRange, todayIn, utcOffsetMinutes, DEFAULT_TIMEZONE } from "../../shared/dates.ts";
import type { LocaleCode } from "../../shared/i18n/locales.ts";
import { ValidationError } from "../http/errors.ts";
import type { BookingItemListRow, DashboardRepository, RevenueRow } from "../repositories/dashboard.repository.ts";
import type { InventoryRepository } from "../repositories/inventory.repository.ts";
import type { AuthContext, Clock, RequestMeta } from "./auth-context.ts";
import type { AuthorizationService } from "./authorization.service.ts";
import type { Ga4DashboardResult } from "./ga4-report.service.ts";
import type { SourceGroupRow } from "../repositories/attribution.repository.ts";
import { sourceMedium } from "../../shared/campaign.ts";

const TREND_DAYS = 14;
const SOURCE_ROWS = 10;

/** Booking groups → source / medium rows (most bookings first, the rest summed as "(other)"). */
export function bookingSources(rows: SourceGroupRow[], seesMoney: boolean): DashboardDto["analytics"]["bookingSources"] {
  const merged = new Map<string, { source: string; medium: string; bookings: number; confirmed: number; revenue: number }>();
  for (const r of rows) {
    const sm = sourceMedium(r.click_kind === null && !r.utm_source && !r.referrer_host ? null
      : { utmSource: r.utm_source, utmMedium: r.utm_medium, referrerHost: r.referrer_host, clickKind: r.click_kind ?? "NONE" });
    const key = `${sm.source}\u0000${sm.medium}`;
    const m = merged.get(key) ?? { ...sm, bookings: 0, confirmed: 0, revenue: 0 };
    m.bookings += r.bookings;
    m.confirmed += r.confirmed;
    m.revenue += r.revenue;
    merged.set(key, m);
  }
  const sorted = [...merged.values()].sort((a, b) => b.bookings - a.bookings || b.revenue - a.revenue || a.source.localeCompare(b.source));
  const top = sorted.slice(0, SOURCE_ROWS);
  const rest = sorted.slice(SOURCE_ROWS);
  if (rest.length) {
    top.push(rest.reduce((acc, r) => ({ ...acc, bookings: acc.bookings + r.bookings, confirmed: acc.confirmed + r.confirmed, revenue: acc.revenue + r.revenue }),
      { source: "(other)", medium: "", bookings: 0, confirmed: 0, revenue: 0 }));
  }
  return top.map((r) => ({ source: r.source, medium: r.medium, bookings: r.bookings, confirmed: r.confirmed, revenueSatang: seesMoney ? r.revenue : null }));
}
const ANALYTICS_DAYS = 30;

/** Dashboard (spec §48) and booking calendar (spec §49). Widgets follow the viewer's permissions. */
export class DashboardService {
  constructor(
    private readonly repo: DashboardRepository,
    private readonly inventory: InventoryRepository,
    private readonly authz: AuthorizationService,
    private readonly clock: Clock,
    /** GA4 Data API numbers for the date range (Phase 14); absent = not connected. */
    private readonly ga4: ((from: string, to: string) => Promise<Ga4DashboardResult>) | null = null,
  ) {}

  private async zone() {
    const tz = (await this.inventory.siteTimezone()) ?? DEFAULT_TIMEZONE;
    const now = this.clock();
    const minutes = utcOffsetMinutes(tz, now);
    return { today: todayIn(tz, now), offset: `${minutes >= 0 ? "+" : ""}${minutes} minutes` };
  }

  async dashboard(actor: AuthContext, meta: RequestMeta): Promise<DashboardDto> {
    await this.authz.requirePermission(actor, "dashboard.view", meta);
    const { today, offset } = await this.zone();
    const { start: monthStart, next: nextMonth } = monthRange(today);
    const seesBookings = this.authz.can(actor, "bookings.view");
    const seesMoney = this.authz.can(actor, "payments.view") || this.authz.can(actor, "reports.view");

    const analyticsFrom = addDays(today, -(ANALYTICS_DAYS - 1));
    const [counts, due, inv, analytics, web, sourceRows] = await Promise.all([
      this.repo.counts(today, monthStart, offset),
      this.repo.balanceDue(),
      this.repo.inventoryTonight(today),
      this.repo.analytics(analyticsFrom, offset),
      this.ga4 ? this.ga4(analyticsFrom, today).catch((): Ga4DashboardResult => ({ status: "ERROR", fetchedAt: null, numbers: null }))
        : Promise.resolve<Ga4DashboardResult>({ status: "NOT_CONFIGURED", fetchedAt: null, numbers: null }),
      this.repo.sourceGroups(analyticsFrom, offset),
    ]);
    const ga = web.numbers;
    const units = (type: string) => inv.units.find((u) => u.unit_type === type) ?? { total: 0, available: 0 };
    const campingEnabled = inv.camping?.is_enabled === 1;
    const campingMax = campingEnabled ? inv.camping?.max_tents ?? 0 : 0;
    const campingUsed = inv.camping?.used ?? 0;

    let arrivals: StayRowDto[] | null = null;
    let departures: StayRowDto[] | null = null;
    let ota: DashboardDto["ota"] = null;
    if (seesBookings) {
      const [a, d, ical, channex] = await Promise.all([
        this.repo.arrivals(today), this.repo.departures(today),
        // A stay that began before today and goes on still shows (its first night is looked for up to 60 days back).
        this.repo.icalNights(addDays(today, -60)), this.repo.channexStays(today),
      ]);
      arrivals = a.map((r) => stayRow(r, today));
      departures = d.map((r) => stayRow(r, today));
      const stays = [...icalStays(ical), ...channex.map((o): OtaStayDto => ({
        source: "CHANNEX", channel: o.ota_name, label: null, units: o.units ?? "", checkIn: o.arrival_date, checkOut: o.departure_date,
        nights: diffDays(o.arrival_date, o.departure_date), guestName: o.guest_name, bookingCode: o.booking_code,
        amountMinor: o.amount_minor, currency: o.currency, status: o.status as OtaStayDto["status"],
      }))].filter((s) => s.checkOut > today).sort((x, y) => x.checkIn.localeCompare(y.checkIn) || x.units.localeCompare(y.units));
      ota = { stays, tonight: stays.filter((s) => s.status === "ACTIVE" && s.checkIn <= today && s.checkOut > today).length };
    }

    let money: DashboardDto["money"] = null;
    if (seesMoney) {
      const trendFrom = addDays(today, -(TREND_DAYS - 1));
      const [day, month, trendRows] = await Promise.all([
        this.repo.revenue(today, addDays(today, 1)),
        this.repo.revenue(monthStart, nextMonth),
        this.repo.trend(trendFrom, offset),
      ]);
      const byDay = new Map(trendRows.map((r) => [r.day, r]));
      money = {
        pendingPaymentSatang: counts.pending_satang,
        balanceDueSatang: due.satang,
        today: revenue(day),
        month: revenue(month),
        trend: Array.from({ length: TREND_DAYS }, (_, i) => {
          const date = addDays(trendFrom, i);
          const r = byDay.get(date);
          return { date, bookings: r?.bookings ?? 0, revenueSatang: r?.revenue ?? 0 };
        }),
      };
    }

    return {
      date: today,
      monthStart,
      counts: {
        checkInsToday: counts.check_ins,
        checkOutsToday: counts.check_outs,
        inHouse: counts.in_house,
        bookingsCreatedToday: counts.created_today,
        bookingsCreatedMonth: counts.created_month,
        pendingPayment: counts.pending_payment,
        slipsToReview: counts.slips,
        balanceDue: due.bookings,
      },
      inventory: {
        houses: { total: units("HOUSE").total, available: units("HOUSE").available },
        vip: { total: units("VIP_TENT").total, available: units("VIP_TENT").available },
        camping: { enabled: campingEnabled, max: campingMax, used: campingUsed, remaining: Math.max(0, campingMax - campingUsed) },
      },
      ota,
      arrivals,
      departures,
      money,
      analytics: {
        days: ANALYTICS_DAYS,
        ga4: { status: web.status, fetchedAt: web.fetchedAt },
        visitors: ga?.visitors ?? null,
        pageViews: ga?.pageViews ?? null,
        accommodationViews: ga?.events.view_accommodation ?? null,
        bookingStarted: ga?.events.begin_booking ?? null,
        checkoutStarted: ga?.events.begin_checkout ?? null,
        searches: analytics.searches,
        bookingsCreated: analytics.created,
        paymentSubmitted: analytics.slips,
        confirmedBookings: analytics.confirmed,
        revenueSatang: seesMoney ? analytics.revenue : null,
        foodOrders: analytics.food_orders,
        channels: ga?.breakdown?.channels ?? null,
        bookingSources: bookingSources(sourceRows, seesMoney),
      },
    };
  }

  async calendar(actor: AuthContext, from: string | undefined, to: string | undefined, meta: RequestMeta): Promise<CalendarDto> {
    await this.authz.requirePermission(actor, "calendar.view", meta);
    const { today } = await this.zone();
    const start = from ?? today;
    const end = to ?? addDays(start, 7);
    if (!isIsoDate(start)) throw new ValidationError({ from: "INVALID_DATE" });
    if (!isIsoDate(end)) throw new ValidationError({ to: "INVALID_DATE" });
    const days = diffDays(start, end);
    if (days < 1 || days > CALENDAR_MAX_DAYS) throw new ValidationError({ to: "RANGE_TOO_LONG" });
    const details = this.authz.can(actor, "bookings.view");

    const [unitRows, nights, bookings, camping] = await Promise.all([
      this.repo.calendarUnits(),
      this.repo.calendarNights(start, end),
      this.repo.calendarBookings(start, end),
      this.repo.calendarCamping(start, end),
    ]);

    const units = new Map<string, CalendarDto["units"][number]>();
    for (const r of unitRows) {
      const unit = units.get(r.id) ?? { id: r.id, type: r.unit_type, code: r.unit_code, status: r.status, names: {} };
      if (r.language_code && r.name) unit.names[r.language_code as LocaleCode] = r.name;
      units.set(r.id, unit);
    }
    const dates = Array.from({ length: days }, (_, i) => addDays(start, i));
    const campingByDate = new Map(camping.nights.map((n) => [n.stay_date, n]));
    const campingEnabled = camping.settings?.is_enabled === 1;

    return {
      from: start,
      to: end,
      today,
      dates,
      units: [...units.values()],
      nights: nights.map((n) => ({
        unitId: n.unit_id, date: n.stay_date, bookingCode: n.booking_code, blockReason: n.booking_code ? null : n.block_reason,
        icalChannel: n.booking_code ? null : (n.ical_channel as IcalChannel | null),
      })),
      bookings: bookings.map((b) => ({
        bookingCode: b.booking_code,
        customerName: details ? b.customer_name : null,
        itemType: b.item_type,
        unitId: b.unit_id,
        itemName: b.item_name,
        quantity: b.quantity,
        stays: parseStays(b.stays_json),
        tarps: b.tarps,
        adults: b.adults,
        children: b.children,
        checkIn: b.check_in,
        checkOut: b.check_out,
        nights: b.nights,
        status: b.booking_status as BookingStatus,
        paymentStatus: b.payment_status as PaymentStatus,
        totalSatang: details ? b.total_satang : null,
        balanceSatang: details ? balanceDue(b.total_satang, b.paid_satang) : null,
        stayActions: stayActions(b.booking_status, b.check_in, b.check_out, today),
      })),
      camping: {
        enabled: campingEnabled,
        defaultMax: camping.settings?.max_tents_per_night ?? 0,
        nights: dates.map((date) => {
          const n = campingByDate.get(date);
          return { date, max: n?.max_tents ?? (camping.settings?.max_tents_per_night ?? 0), used: n?.tents_used ?? 0, closed: (n?.closed ?? 0) !== 0,
            override: n?.is_override === 1 };
        }),
      },
    };
  }
}

function stayRow(r: BookingItemListRow, today: string): StayRowDto {
  return {
    bookingCode: r.booking_code,
    customerName: r.customer_name,
    itemType: r.item_type,
    itemName: r.item_name,
    quantity: r.quantity,
    stays: parseStays(r.stays_json),
    tarps: r.tarps,
    adults: r.adults,
    children: r.children,
    checkIn: r.check_in,
    checkOut: r.check_out,
    status: r.booking_status as BookingStatus,
    paymentStatus: r.payment_status as PaymentStatus,
    totalSatang: r.total_satang,
    balanceSatang: balanceDue(r.total_satang, r.paid_satang),
    depositSatang: r.deposit_satang,
    stayActions: stayActions(r.booking_status, r.check_in, r.check_out, today),
  };
}

function revenue(r: RevenueRow): RevenueDto {
  return { bookings: r.bookings, accommodationSatang: r.accommodation, foodSatang: r.food, totalSatang: r.total };
}

/** iCal nights (ordered by unit, feed, date) joined into stays: consecutive nights of one unit from one OTA. */
export function icalStays(rows: { unit_id: string; unit_code: string; unit_name: string | null; channel: string; label: string | null; stay_date: string }[]): OtaStayDto[] {
  const out: (OtaStayDto & { key: string })[] = [];
  for (const r of rows) {
    const key = `${r.unit_id}|${r.channel}|${r.label ?? ""}`;
    const last = out[out.length - 1];
    if (last && last.key === key && last.checkOut === r.stay_date) {
      last.checkOut = addDays(r.stay_date, 1);
      last.nights += 1;
      continue;
    }
    out.push({
      key, source: "ICAL", channel: r.channel, label: r.label, units: r.unit_name ? `${r.unit_code} · ${r.unit_name}` : r.unit_code,
      checkIn: r.stay_date, checkOut: addDays(r.stay_date, 1), nights: 1, guestName: null, bookingCode: null, amountMinor: null, currency: null,
      status: "ACTIVE",
    });
  }
  return out.map(({ key: _k, ...s }) => s);
}
