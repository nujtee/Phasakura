/** Admin dashboard (spec §48) and booking calendar (spec §49) API contract. */
import type { IcalChannel } from "./channel-types.ts";
import type { StayActionsDto } from "./stay.ts";
import type { BookingStatus, BookingStayBriefDto, PaymentStatus } from "./booking-types.ts";
import type { LocaleCode } from "./i18n/locales.ts";

export type ItemType = "HOUSE" | "VIP_TENT" | "OWN_TENT";

export interface StayRowDto {
  bookingCode: string;
  customerName: string;
  itemType: ItemType;
  /** Every stay's name ("House 01 + VIP-02"); `stays` has them one by one. */
  itemName: string;
  quantity: number;
  stays: BookingStayBriefDto[];
  /** Tarp areas booked with own-tent camping (0 = none). */
  tarps: number;
  adults: number;
  children: number;
  checkIn: string;
  checkOut: string;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  totalSatang: number;
  /** Still to pay (deposit plan: the rest, taken at check-in); 0 when paid in full. */
  balanceSatang: number;
  /** Deposit plan: amount asked online; null = full payment. */
  depositSatang: number | null;
  /** Check-in / check-out / no-show today (see shared/stay.ts). */
  stayActions: StayActionsDto;
}

export interface RevenueDto {
  bookings: number;
  accommodationSatang: number;
  foodSatang: number;
  totalSatang: number;
}

/** One OTA stay on the dashboard. */
export interface OtaStayDto {
  /** ICAL = nights held by the OTA's calendar (no guest details); CHANNEX = a booking that came through Channex. */
  source: "ICAL" | "CHANNEX";
  /** BOOKING / AGODA / AIRBNB / VRBO / OTHER for iCal (label = the name staff gave OTHER); the OTA's name for Channex. */
  channel: string;
  label: string | null;
  /** Unit codes and (Thai) names; empty when a Channex booking could not be placed. */
  units: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  /** Channex only. */
  guestName: string | null;
  bookingCode: string | null;
  amountMinor: number | null;
  currency: string | null;
  /** Channex: ACTIVE, or CONFLICT / UNMAPPED (not placed here — staff must act). iCal: ACTIVE. */
  status: "ACTIVE" | "CONFLICT" | "UNMAPPED";
}

export interface DashboardDto {
  /** Today in the property time zone. */
  date: string;
  monthStart: string;
  counts: {
    checkInsToday: number;
    checkOutsToday: number;
    inHouse: number;
    bookingsCreatedToday: number;
    bookingsCreatedMonth: number;
    pendingPayment: number;
    slipsToReview: number;
    /** Deposit plan: confirmed bookings that still owe the rest (taken at check-in or transferred before). */
    balanceDue: number;
  };
  /** Tonight's inventory. */
  inventory: {
    houses: { total: number; available: number };
    vip: { total: number; available: number };
    camping: { enabled: boolean; max: number; used: number; remaining: number };
  };
  /**
   * Stays booked on OTAs (Booking.com, Agoda, Airbnb…) that are not over yet: nights held through an imported
   * iCal calendar and bookings that came through Channex. Only with `bookings.view` (guest names).
   */
  ota: { stays: OtaStayDto[]; tonight: number } | null;
  /** Arrivals / departures — only with `bookings.view` (customer names). */
  arrivals: StayRowDto[] | null;
  departures: StayRowDto[] | null;
  /**
   * Money — only with `payments.view` or `reports.view`.
   * Revenue = paid & confirmed bookings by check-in date (stay basis), from booking snapshots.
   */
  money: {
    pendingPaymentSatang: number;
    /** Deposit plan: the rest still to receive from confirmed bookings (sum of total − paid). */
    balanceDueSatang: number;
    today: RevenueDto;
    month: RevenueDto;
    trend: { date: string; bookings: number; revenueSatang: number }[];
  } | null;
  /**
   * Last 30 days. Web analytics (visitors, page views, accommodation views, booking / checkout
   * started) come from the GA4 Data API (Phase 14) and are null when it is not connected or
   * unreachable; the rest is counted in D1. D1 is never replaced by analytics for money.
   */
  analytics: {
    days: number;
    /** GA4 connection: OK, NOT_CONFIGURED (no property id / key), ERROR (numbers may be from fetchedAt). */
    ga4: { status: "OK" | "NOT_CONFIGURED" | "ERROR"; fetchedAt: string | null };
    visitors: number | null;
    pageViews: number | null;
    accommodationViews: number | null;
    bookingStarted: number | null;
    checkoutStarted: number | null;
    searches: number;
    bookingsCreated: number;
    paymentSubmitted: number;
    confirmedBookings: number;
    revenueSatang: number | null;
    foodOrders: number;
    /** Sessions by GA4 default channel group (Organic Search, Direct, …); null without GA4 numbers. */
    channels: { name: string; sessions: number; users: number }[] | null;
    /**
     * Bookings made in the period by where they came from (migration 0052, counted in D1): source / medium as GA4
     * would name it; "(direct) / (none)" also holds bookings made before sources were recorded.
     * revenueSatang = paid & confirmed only; null without money permission.
     */
    bookingSources: { source: string; medium: string; bookings: number; confirmed: number; revenueSatang: number | null }[];
  };
}

export interface CalendarUnitDto {
  id: string;
  type: "HOUSE" | "VIP_TENT";
  code: string;
  status: string;
  names: Partial<Record<LocaleCode, string>>;
}

export interface CalendarNightDto {
  unitId: string;
  date: string;
  bookingCode: string | null;
  blockReason: string | null;
  /** A night an OTA calendar holds (iCal): it can't be unlocked here — only the OTA frees it. */
  icalChannel?: IcalChannel | null;
}

export interface CalendarBookingDto {
  bookingCode: string;
  /** null without `bookings.view`. */
  customerName: string | null;
  itemType: ItemType;
  unitId: string | null;
  itemName: string;
  quantity: number;
  /** Every stay of the booking (several houses / tents / camping). */
  stays: BookingStayBriefDto[];
  tarps: number;
  adults: number;
  children: number;
  checkIn: string;
  checkOut: string;
  nights: number;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  /** null without `bookings.view`. */
  totalSatang: number | null;
  /** Still to pay (deposit plan: taken at check-in); null without `bookings.view`. */
  balanceSatang: number | null;
  /** Check-in / check-out / no-show / undo check-in today (see shared/stay.ts). */
  stayActions: StayActionsDto;
}

export interface CalendarDto {
  from: string;
  /** Exclusive. */
  to: string;
  today: string;
  dates: string[];
  units: CalendarUnitDto[];
  nights: CalendarNightDto[];
  bookings: CalendarBookingDto[];
  /**
   * closed: locked from the calendar (no new tents). override: this night's tent count was set by hand
   * (max differs from / does not follow defaultMax).
   */
  camping: { enabled: boolean; defaultMax: number; nights: { date: string; max: number; used: number; closed: boolean; override: boolean }[] };
}

export const CALENDAR_MAX_DAYS = 62;

/** POST /api/admin/calendar/locks — lock or unlock many calendar cells at once (all or nothing). */
export interface CalendarLockRequestDto {
  /** TENTS: set the number of tents for the camping nights (campingDates only). */
  action: "LOCK" | "UNLOCK" | "TENTS";
  /** TENTS only: tents per night for these nights; null = back to the default (camping settings). */
  maxTents?: number | null;
  /** Required to lock house / tent cells (shown on the cell). */
  reason?: string;
  /** "<unitId>:<YYYY-MM-DD>" — one night of one house or VIP tent. */
  cells?: string[];
  /** Camping nights (YYYY-MM-DD): locked = no new tents; tents already booked stay. */
  campingDates?: string[];
}

export interface CalendarLockResultDto {
  action: "LOCK" | "UNLOCK" | "TENTS";
  /** Cells changed. */
  units: number;
  camping: number;
  /** Already in the asked state (or, unlocking, not a lock at all) — left alone. */
  skipped: number;
}

/** Cells per request (D1 batch size stays small). */
export const CALENDAR_LOCK_MAX = 400;

export interface AdminPaymentListItemDto {
  id: string;
  bookingCode: string;
  amountSatang: number;
  method: string;
  /** Channel the guest chose online (PROMPTPAY, BANK_TRANSFER, QR_CODE, PAYPAL); null = recorded by staff. */
  channel: string | null;
  status: PaymentStatus;
  hasSlip: boolean;
  reference: string | null;
  submittedAt: string;
  paidAt: string | null;
  verifiedAt: string | null;
  refundAmountSatang: number | null;
  refundedAt: string | null;
}

export interface BookingSettingsDto {
  holdMinutes: number;
  maxNights: number;
  maxAdvanceDays: number;
  maxTentsPerBooking: number;
  /**
   * Guests under this age count as children (migration 0057); null = not set: the camping "children under … stay free"
   * age is used, else 12. Absent before the migration.
   */
  childUnderAge?: number | null;
  /** Guests must give an e-mail address when booking on the website (migration 0058). Absent before it. */
  requireEmail?: boolean;
  updatedAt: string | null;
}

export const STAY_ACTIONS = ["check-in", "check-out", "no-show", "undo-check-in"] as const;
export type StayAction = (typeof STAY_ACTIONS)[number];
