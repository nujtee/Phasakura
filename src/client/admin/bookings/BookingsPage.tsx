import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { AdminBookingSummaryDto, BookingStatus, PaymentStatus } from "../../../shared/booking-types.ts";
import type { SlipQueueDto, SlipQueueItemDto } from "../../../shared/payment-types.ts";
import { apiGet } from "../../api/client.ts";
import { SlipCard } from "../payments/SlipsPage.tsx";
import { formatBaht } from "../../../shared/booking-rules.ts";
import { format } from "../../../shared/i18n/admin-messages.ts";
import { Link } from "../../router/Router.tsx";
import { useAdmin } from "../AdminContext.tsx";
import { Alert, Button } from "../ui.tsx";
import { useCursorList } from "../useCursorList.ts";
import { BookingStatusBadge, PaymentBadge, staysText, useBookedAt, useStayRange } from "./shared.tsx";
import { StayButtons } from "./StayButtons.tsx";

const PAYMENTS: PaymentStatus[] = ["UNPAID", "PENDING_VERIFICATION", "VERIFIED", "PAID", "REJECTED", "REFUNDED"];
const STATUSES: BookingStatus[] = ["PENDING", "CONFIRMED", "CHECKED_IN", "CHECKED_OUT", "CANCELLED", "EXPIRED", "NO_SHOW"];

export function BookingsPage() {
  const { t, c, href, locale, can } = useAdmin();
  const stayRange = useStayRange();
  const bookedAt = useBookedAt();
  const [status, setStatus] = useState<string>("");
  // Deep links from the dashboard, e.g. ?payment=UNPAID (allow-listed values only).
  const initialPayment = (() => {
    const p = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("payment");
    return p && ["UNPAID", "PENDING_VERIFICATION", "VERIFIED", "PAID", "REJECTED", "REFUNDED"].includes(p) ? p : "";
  })();
  // …or ?due=1: confirmed deposit bookings that still owe the rest (dashboard "still due at check-in").
  const initialDue = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("due") === "1";
  const [payment, setPayment] = useState<string>(initialPayment);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");
  const [due, setDue] = useState(initialDue);
  const [filters, setFilters] = useState({ status: "", payment: initialPayment, from: "", to: "", q: "", due: initialDue ? "1" : "" });

  // Bumped after a slip is approved / declined here, so the rows show their new state.
  const [version, setVersion] = useState(0);
  const buildUrl = useCallback((before: string | null) => {
    void version;
    const params = new URLSearchParams({ limit: "30" });
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    if (before) params.set("before", before);
    return `/api/admin/bookings?${params}`;
  }, [filters, version]);
  const { items, cursor, loading, error, more, update } = useCursorList<AdminBookingSummaryDto>(buildUrl);
  const [stayMsg, setStayMsg] = useState<string | null>(null);

  // Slips waiting for a check (first payment, the rest of a deposit, or a date move), by booking:
  // the row gets a "Check slip" button that opens the same review card as the Slips page.
  const canSlips = can("slips.view");
  const [slips, setSlips] = useState<{ byCode: Map<string, SlipQueueItemDto>; mode: SlipQueueDto["approvalMode"] | null; count: number }>({ byCode: new Map(), mode: null, count: 0 });
  useEffect(() => {
    if (!canSlips) return;
    let live = true;
    apiGet<SlipQueueDto>("/api/admin/slips?status=PENDING_VERIFICATION&limit=100").then((d) => {
      if (!live) return;
      const byCode = new Map<string, SlipQueueItemDto>();
      for (const item of d.items) if (!byCode.has(item.bookingCode)) byCode.set(item.bookingCode, item);
      setSlips({ byCode, mode: d.approvalMode, count: d.items.length });
    }, () => undefined);
    return () => { live = false; };
  }, [canSlips, version]);
  const [reviewing, setReviewing] = useState<SlipQueueItemDto | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (reviewing && !d.open) d.showModal?.();
    if (!reviewing && d.open) d.close?.();
  }, [reviewing]);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setFilters({ status, payment, from, to, q: q.trim(), due: due ? "1" : "" });
  };

  return (
    <section>
      <div className="adm-pagehead">
        <h1 className="adm-h1">{t.bk.title}</h1>
      </div>

      {slips.count > 0 && (
        <div className="bkl-slips" role="status">
          <span className="bkl-slips__icon" aria-hidden="true">🧾</span>
          <strong>{format(c.bkSlip.waiting, { n: slips.count })}</strong>
          <span className="adm-muted adm-small">{c.bkSlip.waitingHint}</span>
          <Link to={href("slips")} className="bkl-slips__all">{c.bkSlip.openQueue} →</Link>
        </div>
      )}

      <form role="search" className="adm-filters adm-filters--panel" onSubmit={apply}>
        <label className="adm-filter">
          <span>{t.bk.status}</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">{t.bk.allStatuses}</option>
            {STATUSES.map((s) => <option key={s} value={s}>{t.bk[`s${s}`]}</option>)}
          </select>
        </label>
        <label className="adm-filter">
          <span>{t.bk.payment}</span>
          <select value={payment} onChange={(e) => setPayment(e.target.value)}>
            <option value="">{t.pay.allPayments}</option>
            {PAYMENTS.map((p) => <option key={p} value={p}>{t.bk[`p${p}`]}</option>)}
          </select>
        </label>
        <label className="adm-filter">
          <span>{t.bk.stayFrom}</span>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="adm-filter">
          <span>{t.bk.stayTo}</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label className="adm-filter adm-filter--grow">
          <span>{t.common.search}</span>
          <input type="search" placeholder={t.bk.searchPlaceholder} maxLength={60} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <label className="adm-filter adm-filter--toggle">
          <input type="checkbox" checked={due} onChange={(e) => setDue(e.currentTarget.checked)} />
          <span>{t.bk.dueOnly}</span>
        </label>
        <Button type="submit" variant="secondary">{t.common.search}</Button>
      </form>

      {error && <Alert kind="error">{error}</Alert>}
      {stayMsg && <Alert kind="success">{stayMsg}</Alert>}
      <div className="adm-tablewrap">
        <table className="adm-table bkl">
          <thead>
            <tr>
              <th scope="col">{t.bk.code}</th>
              <th scope="col">{t.bk.guest}</th>
              <th scope="col">{t.bk.stay}</th>
              <th scope="col">{t.bk.item}</th>
              <th scope="col" className="adm-num">{t.bk.total}</th>
              <th scope="col">{t.bk.status}</th>
            </tr>
          </thead>
          <tbody>
            {!loading && items.length === 0 && <tr className="bkl__none"><td colSpan={6} className="adm-table__empty">{t.bk.empty}</td></tr>}
            {items.map((b) => (
              <tr key={b.id} className={`bkl__row bkl__row--${b.status.toLowerCase()}`}>
                <td className="bkl__code">
                  <Link to={href("bookings", b.bookingCode)} className="adm-table__primary adm-mono">{b.bookingCode}</Link>
                  <div className="bkl__booked"><span>{t.bk.bookedAt}</span> <time dateTime={b.createdAt}>{bookedAt(b.createdAt)}</time></div>
                </td>
                <td className="bkl__guest">
                  <div className="bkl__name">{b.customerName}</div>
                  <div className="adm-muted adm-small">{b.customerPhone}</div>
                </td>
                <td className="bkl__stay">
                  <div className="bkl__dates">{stayRange(b.checkIn, b.checkOut)}</div>
                  <div className="adm-muted adm-small">{format(t.bk.nights, { n: b.nights })} · {format(t.bk.guests, { adults: b.adults, children: b.children })}</div>
                </td>
                <td className="bkl__item">
                  <div>{b.stays.length > 1 ? staysText(b.stays, (n) => format(t.bk.tents, { n })) : b.itemName}</div>
                  {b.stays.length <= 1 && b.itemType === "OWN_TENT" && <div className="adm-muted adm-small">{format(t.bk.tents, { n: b.quantity })}{b.tarps > 0 && ` + ${t.bk.tarp}`}</div>}
                  {b.stays.length > 1 && b.tarps > 0 && <div className="adm-muted adm-small">+ {t.bk.tarp}</div>}
                </td>
                <td className="adm-num bkl__total">
                  <div className="bkl__amount">{formatBaht(b.totalSatang, locale.code)}</div>
                  {/* Deposit plan: what is still to be taken at check-in. */}
                  {b.depositSatang !== null && b.status === "CONFIRMED" && b.balanceSatang > 0 && (
                    <div className="adm-small adm-due">{format(t.pay.balanceBadge, { amount: formatBaht(b.balanceSatang, locale.code) })}</div>
                  )}
                </td>
                <td className="bkl__status">
                  <div className="bkl__badges">
                    <BookingStatusBadge status={b.status} />
                    <PaymentBadge status={b.paymentStatus} />
                  </div>
                  {slips.byCode.has(b.bookingCode) && (
                    <button type="button" className="bkl__slipbtn" onClick={() => setReviewing(slips.byCode.get(b.bookingCode) ?? null)}>
                      🧾 {c.bkSlip.check}
                    </button>
                  )}
                  <StayButtons compact code={b.bookingCode} checkIn={b.checkIn} actions={b.stayActions}
                    balanceSatang={b.status === "CONFIRMED" ? b.balanceSatang : 0}
                    onDone={(next, message) => {
                      update((rows) => rows.map((r) => (r.bookingCode === next.bookingCode
                        ? { ...r, status: next.status, paymentStatus: next.paymentStatus, stayActions: next.stayActions, balanceSatang: next.balanceSatang } : r)));
                      setStayMsg(message);
                    }} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {loading && <p role="status">{t.common.loading}</p>}
      {cursor && !loading && <Button variant="secondary" onClick={more}>{t.common.loadMore}</Button>}
      <dialog ref={dialogRef} className="adm-dialog bkl-review" aria-label={reviewing ? `${c.bkSlip.check} · ${reviewing.bookingCode}` : c.bkSlip.check}
        onClose={() => setReviewing(null)} onCancel={() => setReviewing(null)}>
        {reviewing && (
          <>
            <div className="bkl-review__head">
              <strong>{c.bkSlip.check}</strong>
              <Button variant="ghost" onClick={() => setReviewing(null)}>{t.common.close}</Button>
            </div>
            <SlipCard key={reviewing.paymentId} item={reviewing} approvalMode={slips.mode}
              onChanged={(text) => { setReviewing(null); setStayMsg(text); setVersion((v) => v + 1); }} />
          </>
        )}
      </dialog>
    </section>
  );
}
