import { useEffect, useId, useState, type FormEvent } from "react";
import type { PublicBookingDto } from "../../shared/booking-types.ts";
import type { SlipChannel, SlipUploadResultDto } from "../../shared/payment-types.ts";
import { fill } from "../accommodation/UnitCard.tsx";
import { apiUpload } from "../api/client.ts";
import { bookingErrorText } from "./api.ts";
import { useBookingT } from "./useBookingT.ts";

type Result = { booking: PublicBookingDto } & SlipUploadResultDto;

/** Guest slip upload. Booking ID + phone prove the booking is theirs; the image goes to private storage. */
export function SlipUpload<T = Result>({ bookingCode, phone, channel, onDone, path = "/api/public/bookings/slip", required }: {
  bookingCode: string; phone: string; channel?: SlipChannel; onDone: (r: T) => void;
  /** Where the slip goes: the booking's payment (default) or a date change (/api/public/bookings/move/slip). */
  path?: string;
  /** Why the slip is needed, said in the box (default: a transfer is only checked once its slip is attached). */
  required?: string;
}) {
  const bt = useBookingT();
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A small preview of the chosen slip, so the guest sees it is the right picture before sending
  // (a data: URL — the page's CSP allows data: images, not blob:).
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    setPreview(null);
    if (!file) return;
    let live = true;
    const reader = new FileReader();
    reader.onload = () => { if (live && typeof reader.result === "string") setPreview(reader.result); };
    reader.readAsDataURL(file);
    return () => { live = false; reader.abort(); };
  }, [file]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("bookingCode", bookingCode);
      form.set("phone", phone);
      form.set("file", file);
      if (channel) form.set("channel", channel);
      onDone(await apiUpload<T>(path, form));
    } catch (err) {
      setError(bookingErrorText(bt, err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="slip" onSubmit={(e) => void submit(e)} aria-labelledby={`${id}-h`} aria-describedby={`${id}-req`}>
      <div className="slip__head">
        <span className="slip__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21.4 11.1 12.2 20.3a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
          </svg>
        </span>
        <h3 id={`${id}-h`} className="slip__title">{bt.slipTitle}</h3>
      </div>
      <p id={`${id}-req`} className="slip__required"><strong>{bt.slipRequiredLead}</strong> {required ?? bt.slipRequired}</p>
      <label className={`slip__pick${file ? " slip__pick--chosen" : ""}`}>
        <input type="file" accept="image/jpeg,image/png,image/webp" className="visually-hidden" id={`${id}-f`}
          aria-describedby={`${id}-hint`} onChange={(e) => { setFile(e.target.files?.[0] ?? null); setError(null); }} />
        {preview
          ? <img className="slip__preview" src={preview} alt="" />
          : <span className="slip__plus" aria-hidden="true">+</span>}
        <span className="slip__pick-text">
          <span className="slip__pick-label">{file ? bt.changeSlip : bt.chooseSlip}</span>
          <span className="slip__name">{file?.name ?? bt.slipHint}</span>
        </span>
      </label>
      {file && <p id={`${id}-hint`} className="field-hint">{bt.slipHint}</p>}
      {!file && <span id={`${id}-hint`} hidden />}
      {error && <p className="field-error" role="alert">{error}</p>}
      <button type="submit" className="button button--primary slip__send" disabled={!file || busy} aria-busy={busy || undefined}>
        {busy ? bt.sendingSlip : bt.sendSlip}
      </button>
    </form>
  );
}

/** Status line for the guest about their payment (and, when staff wrote one, the reason). */
export function SlipStatus({ booking }: { booking: PublicBookingDto }) {
  const bt = useBookingT();
  if (booking.status === "CANCELLED" && booking.cancelReason) {
    return <p className="notice notice--error" role="status">{fill(bt.cancelledReason, { reason: booking.cancelReason })}</p>;
  }
  if (booking.paymentStatus === "PENDING_VERIFICATION") return <p className="notice" role="status">{bt.pay.reviewing}</p>;
  if (booking.paymentStatus === "VERIFIED" || booking.paymentStatus === "PAID") return <p className="notice notice--ok" role="status">{bt.slipVerified}</p>;
  if (booking.paymentStatus === "REJECTED" && booking.status === "PENDING") {
    return (
      <p className="notice notice--error" role="alert">
        {booking.paymentRejectedReason ? fill(bt.slipRejectedReason, { reason: booking.paymentRejectedReason }) : bt.slipRejected}
      </p>
    );
  }
  return null;
}
