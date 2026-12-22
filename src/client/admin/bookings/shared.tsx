import type { BookingStatus, PaymentStatus } from "../../../shared/booking-types.ts";
import { useAdmin } from "../AdminContext.tsx";

const TONE: Record<BookingStatus, string> = {
  PENDING: "warning",
  CONFIRMED: "active",
  CHECKED_IN: "active",
  CHECKED_OUT: "muted",
  CANCELLED: "deleted",
  EXPIRED: "muted",
  NO_SHOW: "deleted",
};

export function BookingStatusBadge({ status }: { status: BookingStatus }) {
  const { t } = useAdmin();
  return <span className={`adm-badge adm-badge--${TONE[status]}`}>{t.bk[`s${status}`]}</span>;
}

/** Business date (YYYY-MM-DD) in the admin language, never shifted by the browser's time zone. */
export function useStayDate() {
  const { locale } = useAdmin();
  const fmt = new Intl.DateTimeFormat(locale.code, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return (date: string) => fmt.format(new Date(`${date}T00:00:00Z`));
}

/** A stay as one short range: "27–28 Dec 2026", "31 Dec 2026 – 1 Jan 2027" (business dates, no time-zone shift). */
export function useStayRange() {
  const { locale } = useAdmin();
  const fmt = new Intl.DateTimeFormat(locale.code, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return (checkIn: string, checkOut: string) => {
    const a = new Date(`${checkIn}T00:00:00Z`);
    const b = new Date(`${checkOut}T00:00:00Z`);
    return typeof fmt.formatRange === "function" ? fmt.formatRange(a, b) : `${fmt.format(a)} – ${fmt.format(b)}`;
  };
}

/** When a booking was made, in Thai time: "22 Dec 10:41" (the year only when it is not this year). */
export function useBookedAt() {
  const { locale } = useAdmin();
  const zone = "Asia/Bangkok";
  const year = new Intl.DateTimeFormat("en", { year: "numeric", timeZone: zone });
  const short = new Intl.DateTimeFormat(locale.code, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone });
  const long = new Intl.DateTimeFormat(locale.code, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone });
  return (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return (year.format(d) === year.format(new Date()) ? short : long).format(d);
  };
}

const PAY_TONE: Record<PaymentStatus, string> = {
  UNPAID: "warning",
  PENDING_VERIFICATION: "warning",
  VERIFIED: "active",
  PAID: "active",
  REJECTED: "deleted",
  REFUNDED: "muted",
};

export function PaymentBadge({ status }: { status: PaymentStatus }) {
  const { t } = useAdmin();
  return <span className={`adm-badge adm-badge--${PAY_TONE[status]}`}>{t.bk[`p${status}`]}</span>;
}

/** Every stay of a booking in one line: "House 01 + VIP-02 + Camping · 2 tents". */
export function staysText(stays: { type: string; name: string; quantity: number }[], tents: (n: number) => string): string {
  return stays.map((s) => (s.type === "OWN_TENT" ? `${s.name} · ${tents(s.quantity)}` : s.name)).join(" + ");
}
