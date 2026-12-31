import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { formatBaht } from "../../../shared/booking-rules.ts";
import type { CalendarBookingDto, CalendarDto, CalendarLockRequestDto, CalendarLockResultDto } from "../../../shared/dashboard-types.ts";
import { addDays, diffDays, monthRange } from "../../../shared/dates.ts";
import { format } from "../../../shared/i18n/admin-messages.ts";
import { apiGet, apiRequest } from "../../api/client.ts";
import { Link } from "../../router/Router.tsx";
import { useAdmin } from "../AdminContext.tsx";
import { PageTabs } from "../cms/CmsKit.tsx";
import { Alert, Button, errorMessage } from "../ui.tsx";
import { BookingStatusBadge, PaymentBadge, staysText, useStayDate, useStayRange } from "./shared.tsx";
import { StayButtons } from "./StayButtons.tsx";

type View = "day" | "week" | "month" | "custom";

/** A selectable calendar cell: "u|<unitId>|<date>" (house / VIP tent night) or "c|<date>" (camping night). */
const unitKey = (unitId: string, date: string) => `u|${unitId}|${date}`;
const campKey = (date: string) => `c|${date}`;

/** Monday of the week containing `date` (business dates, UTC arithmetic). */
function weekStart(date: string): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((dow + 6) % 7));
}

function rangeFor(view: View, anchor: string): { from: string; to: string } {
  if (view === "day") return { from: anchor, to: addDays(anchor, 1) };
  if (view === "week") { const from = weekStart(anchor); return { from, to: addDays(from, 7) }; }
  const m = monthRange(anchor);
  return { from: m.start, to: m.next };
}

/** Booking calendar (spec §49): every stay night of every unit, camping per night, bookings in range. */
export function CalendarPage() {
  const { t, c, locale, href, can } = useAdmin();
  const stayDate = useStayDate();
  const stayRange = useStayRange();
  const [campNight, setCampNight] = useState<string | null>(null);
  const campRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = campRef.current;
    if (!d) return;
    if (campNight && !d.open) d.showModal?.();
    if (!campNight && d.open) d.close?.();
  }, [campNight]);
  const [view, setView] = useState<View>("week");
  const [anchor, setAnchor] = useState<string | null>(null);
  const [custom, setCustom] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const [data, setData] = useState<CalendarDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Lock / unlock mode: pick cells, then lock the free ones or unlock the locked ones.
  const canBlock = can("accommodation.block");
  const canCamp = can("camping.edit");
  const [picking, setPicking] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lastPick, setLastPick] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [tents, setTents] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async (from: string | null, to: string | null) => {
    setError(null);
    try {
      const q = from && to ? `?from=${from}&to=${to}` : "";
      const res = await apiGet<CalendarDto>(`/api/admin/calendar${q}`);
      setData(res);
      setSelected(new Set());
      setLastPick(null);
      return res;
    } catch (err) {
      setError(errorMessage(t, err));
      return null;
    }
  }, [t]);

  useEffect(() => {
    if (view === "custom") return;
    if (!anchor) {
      // First load: ask the server for "today" (property time zone), then align to the view.
      void load(null, null).then((res) => res && setAnchor(res.today));
      return;
    }
    const r = rangeFor(view, anchor);
    void load(r.from, r.to);
  }, [view, anchor, load]);

  const step = (dir: 1 | -1) => {
    if (!anchor) return;
    if (view === "day") setAnchor(addDays(anchor, dir));
    else if (view === "week") setAnchor(addDays(anchor, 7 * dir));
    else if (view === "month") {
      const m = monthRange(anchor);
      setAnchor(dir === 1 ? m.next : monthRange(addDays(m.start, -1)).start);
    }
  };

  const byUnitDate = useMemo(() => {
    const map = new Map<string, { bookingCode: string | null; blockReason: string | null; icalChannel?: string | null }>();
    for (const n of data?.nights ?? []) map.set(`${n.unitId}|${n.date}`, n);
    return map;
  }, [data]);
  const bookingByCode = useMemo(() => new Map((data?.bookings ?? []).map((b) => [b.bookingCode, b])), [data]);

  const campByDate = useMemo(() => new Map((data?.camping.nights ?? []).map((n) => [n.date, n])), [data]);

  /** Can this cell be picked? Booked nights never; a free night only from today (a lock can still be lifted in the past). */
  const selectable = (key: string): boolean => {
    if (!data) return false;
    const parts = key.split("|");
    if (parts[0] === "c") {
      const n = campByDate.get(parts[1]!);
      return canCamp && data.camping.enabled && !!n && (n.closed || n.date >= data.today);
    }
    const n = byUnitDate.get(`${parts[1]}|${parts[2]}`);
    // A night an OTA calendar holds (iCal) is freed only by that OTA.
    return canBlock && (n ? !n.bookingCode && !n.icalChannel : parts[2]! >= data.today);
  };
  /** Locked now (a block, or a closed camping night)? */
  const isLocked = (key: string): boolean => {
    const parts = key.split("|");
    if (parts[0] === "c") return campByDate.get(parts[1]!)?.closed ?? false;
    return !!byUnitDate.get(`${parts[1]}|${parts[2]}`);
  };
  /** Adds all `keys` (selectable ones), or removes them if they are all selected already. */
  const toggleMany = (keys: string[]) => {
    const pickable = keys.filter(selectable);
    setHint(pickable.length ? null : c.cal.nothingToPick);
    if (!pickable.length) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (pickable.every((k) => next.has(k))) pickable.forEach((k) => next.delete(k));
      else pickable.forEach((k) => next.add(k));
      return next;
    });
  };
  const rowKeys = (rowId: string | null) => (data?.dates ?? []).map((d) => (rowId === null ? campKey(d) : unitKey(rowId, d)));
  const pick = (key: string, event: MouseEvent) => {
    setNotice(null);
    const row = key.startsWith("c|") ? null : key.split("|")[1]!;
    if (event.shiftKey && lastPick && (lastPick.startsWith("c|") ? null : lastPick.split("|")[1]) === row) {
      const keys = rowKeys(row);
      const [a, b] = [keys.indexOf(lastPick), keys.indexOf(key)].sort((x, y) => x - y);
      const run = keys.slice(a, (b ?? a!) + 1).filter(selectable);
      setSelected((prev) => new Set([...prev, ...run]));
    } else if (!selectable(key)) {
      setHint(c.cal.nothingToPick);
    } else {
      setHint(null);
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    }
    setLastPick(key);
  };
  const pickColumn = (date: string) => {
    setNotice(null);
    toggleMany([...(data?.units ?? []).map((u) => unitKey(u.id, date)), ...(data?.camping.enabled ? [campKey(date)] : [])]);
  };
  // Month / custom views are wide: bring today's column into view (past days cannot be locked).
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !data || !data.dates.includes(data.today)) return;
    const head = wrap.querySelector<HTMLElement>(`th[data-date="${data.today}"]`);
    const unitCol = wrap.querySelector<HTMLElement>("thead .adm-cal__unit");
    if (head) wrap.scrollLeft = Math.max(0, head.offsetLeft - (unitCol?.offsetWidth ?? 0));
  }, [data, picking]);

  const toLock = [...selected].filter((k) => !isLocked(k));
  const toUnlock = [...selected].filter(isLocked);
  const needsReason = toLock.some((k) => k.startsWith("u|"));
  // Camping nights picked from today on: their number of tents can be set (e.g. 30 → 23) or put back to the default.
  const campDates = [...selected].filter((k) => k.startsWith("c|")).map((k) => k.slice(2)).filter((d) => !!data && d >= data.today);

  const apply = async (action: "LOCK" | "UNLOCK" | "TENTS", maxTents?: number | null) => {
    if (!data) return;
    const keys = action === "LOCK" ? toLock : toUnlock;
    if (action === "LOCK" && needsReason && !reason.trim()) { setError(c.cal.reasonRequired); return; }
    const body: CalendarLockRequestDto = action === "TENTS" ? { action, maxTents, campingDates: campDates } : {
      action,
      ...(action === "LOCK" && needsReason ? { reason: reason.trim() } : {}),
      cells: keys.filter((k) => k.startsWith("u|")).map((k) => { const [, unit, date] = k.split("|"); return `${unit}:${date}`; }),
      campingDates: keys.filter((k) => k.startsWith("c|")).map((k) => k.slice(2)),
    };
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<CalendarLockResultDto>("POST", "/api/admin/calendar/locks", body);
      await load(data.from, data.to);
      setNotice(format(action === "LOCK" ? c.cal.lockedDone : action === "UNLOCK" ? c.cal.unlockedDone : c.cal.tentsDone, { n: res.units + res.camping }));
    } catch (err) {
      setError(errorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const setTentCount = () => {
    const n = Number(tents);
    if (tents.trim() === "" || !Number.isInteger(n) || n < 0 || n > 1000) { setError(c.cal.tentsRequired); return; }
    void apply("TENTS", n);
  };

  const weekday = new Intl.DateTimeFormat(locale.code, { weekday: "short", timeZone: "UTC" });
  const dayNum = new Intl.DateTimeFormat(locale.code, { day: "numeric", timeZone: "UTC" });
  /** Column head: weekday small on top, the day number big under it. */
  const dayHead = (d: string) => {
    const date = new Date(`${d}T00:00:00Z`);
    return <><span className="adm-cal__wd">{weekday.format(date)}</span> <span className="adm-cal__dn">{dayNum.format(date)}</span></>;
  };
  /**
   * Who is in for a night: camping tents and house / VIP-tent bookings staying that night, split into
   * checked in, awaiting check-in (confirmed) and already checked out. Shown for today and past nights.
   */
  const tally = (d: string) => {
    const t0 = { tentsIn: 0, tentsWaiting: 0, tentsLeft: 0, roomsIn: 0, roomsWaiting: 0, roomsLeft: 0 };
    for (const b of data?.bookings ?? []) {
      if (!(b.checkIn <= d && d < b.checkOut)) continue;
      const stays = b.stays.length ? b.stays : [{ type: b.itemType, name: b.itemName, quantity: b.quantity }];
      const tents = stays.filter((x) => x.type === "OWN_TENT").reduce((n, x) => n + x.quantity, 0);
      const rooms = stays.some((x) => x.type !== "OWN_TENT");
      const k = b.status === "CHECKED_IN" ? "In" : b.status === "CHECKED_OUT" ? "Left" : b.status === "CONFIRMED" ? "Waiting" : null;
      if (!k) continue;
      t0[`tents${k}`] += tents;
      if (rooms) t0[`rooms${k}`] += 1;
    }
    return t0;
  };
  const weekend = (d: string) => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w === 0 || w === 6; };
  const title = data ? (data.dates.length > 1 ? stayRange(data.from, addDays(data.to, -1)) : stayDate(data.from)) : "";

  return (
    <section className="calp">
      <div className="calp-head">
      <div className="calp-head__title">
        <h1 className="adm-h1">{c.cal.title}</h1>
        {data && <p className="calp-head__range">{title}</p>}
      </div>
      <div className="adm-toolbar">
        <PageTabs label={c.cal.title} value={view} onChange={(v) => { setView(v); if (v === "custom" && data) setCustom({ from: data.from, to: data.to }); }}
          tabs={[{ value: "day", label: c.cal.day }, { value: "week", label: c.cal.week }, { value: "month", label: c.cal.month }, { value: "custom", label: c.cal.custom }]} />
        {view !== "custom" ? (
          <div className="adm-row">
            <Button variant="secondary" aria-label={c.ui.previous} onClick={() => step(-1)}>←</Button>
            <Button variant="secondary" onClick={() => data && setAnchor(data.today)}>{c.ui.today}</Button>
            <Button variant="secondary" aria-label={c.ui.next} onClick={() => step(1)}>→</Button>
          </div>
        ) : (
          <form className="adm-row adm-row--wrap" onSubmit={(e) => { e.preventDefault(); void load(custom.from, custom.to); }}>
            <label className="adm-field adm-field--inline"><span>{c.ui.from}</span>
              <input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.currentTarget.value })} /></label>
            <label className="adm-field adm-field--inline"><span>{c.ui.to}</span>
              <input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.currentTarget.value })} /></label>
            <Button type="submit" disabled={!custom.from || !custom.to || diffDays(custom.from, custom.to) < 1}>{c.ui.apply}</Button>
            <span className="adm-field__hint">{c.cal.rangeHint}</span>
          </form>
        )}
      </div>
      </div>
      {(canBlock || canCamp) && data && (
        <div className="adm-row adm-row--wrap adm-cal__lockbar">
          <Button variant={picking ? "primary" : "secondary"} aria-pressed={picking}
            onClick={() => { setPicking(!picking); setSelected(new Set()); setLastPick(null); setNotice(null); setHint(null); }}>
            {picking ? c.cal.selectDone : `🔒 ${c.cal.selectMode}`}
          </Button>
          {picking && <span className="adm-field__hint">{c.cal.selectHint}</span>}
        </div>
      )}
      {picking && selected.size > 0 && (
        <div className="adm-cal__actions" role="region" aria-label={c.cal.selectMode}>
          <strong>{format(c.cal.selected, { n: selected.size })}</strong>
          {needsReason && (
            <label className="adm-field adm-field--inline"><span>{c.cal.reason}</span>
              <input value={reason} maxLength={200} placeholder={c.cal.reasonPlaceholder} onChange={(e) => setReason(e.currentTarget.value)} /></label>
          )}
          <Button disabled={busy || toLock.length === 0} busy={busy} onClick={() => void apply("LOCK")}>{format(c.cal.lock, { n: toLock.length })}</Button>
          <Button variant="secondary" disabled={busy || toUnlock.length === 0} onClick={() => void apply("UNLOCK")}>{format(c.cal.unlock, { n: toUnlock.length })}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => { setSelected(new Set()); setLastPick(null); }}>{c.cal.clear}</Button>
          {canCamp && campDates.length > 0 && data && (
            <div className="adm-cal__tents">
              <label className="adm-field adm-field--inline"><span>{c.cal.tentsLabel}</span>
                <input type="number" inputMode="numeric" min={0} max={1000} step={1} value={tents} placeholder={String(data.camping.defaultMax)}
                  onChange={(e) => setTents(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === "Enter") setTentCount(); }} /></label>
              <Button variant="secondary" disabled={busy} onClick={setTentCount}>{format(c.cal.setTents, { n: campDates.length })}</Button>
              <Button variant="ghost" disabled={busy} onClick={() => void apply("TENTS", null)}>{format(c.cal.resetTents, { max: data.camping.defaultMax })}</Button>
            </div>
          )}
        </div>
      )}
      {notice && <Alert kind="success">{notice}</Alert>}
      {picking && hint && <Alert kind="info">{hint}</Alert>}
      {error && <Alert kind="error">{error}</Alert>}
      {!data && !error && <p role="status">{t.common.loading}</p>}
      {data && (
        <>
          <h2 className="visually-hidden">{title}</h2>
          {(() => {
            // The night in view that matters at reception: today if shown, else the view's single past day.
            const night = data.dates.includes(data.today) ? data.today : data.dates.length === 1 && data.dates[0]! < data.today ? data.dates[0]! : null;
            if (!night) return null;
            const tt = tally(night);
            const rooms = tt.roomsIn + tt.roomsWaiting + tt.roomsLeft;
            const tents = tt.tentsIn + tt.tentsWaiting + tt.tentsLeft;
            if (rooms + tents === 0) return null;
            const stat = (label: string, n: number, total: number, waiting: number, left: number, unit: string) => (
              <div className="calp-tonight__stat">
                <span className="calp-tonight__label">{label}</span>
                <strong className="calp-tonight__value">{format(c.cal.ofTotal, { n, total })} <small>{unit}</small></strong>
                <span className="calp-tonight__bar" aria-hidden="true"><span style={{ width: `${total ? Math.round((n / total) * 100) : 0}%` }} /></span>
                <span className="calp-tonight__sub">
                  {waiting > 0 && <span className="calp-tonight__wait">{format(c.cal.waitingN, { n: waiting })}</span>}
                  {left > 0 && <span className="adm-muted">{format(c.cal.leftN, { n: left })}</span>}
                </span>
              </div>
            );
            return (
              <section className="calp-tonight" aria-label={format(c.cal.tonightTitle, { date: stayDate(night) })}>
                <h3 className="calp-tonight__title">{format(c.cal.tonightTitle, { date: stayDate(night) })}</h3>
                <div className="calp-tonight__grid">
                  {rooms > 0 && stat(c.cal.arrivedRooms, tt.roomsIn, rooms, tt.roomsWaiting, tt.roomsLeft, c.cal.bookingsUnit)}
                  {tents > 0 && stat(c.cal.arrivedTents, tt.tentsIn, tents, tt.tentsWaiting, tt.tentsLeft, c.cal.tentsUnit)}
                </div>
              </section>
            );
          })()}
          <div className="adm-tablewrap adm-calwrap" ref={wrapRef}>
            <table className={`adm-cal${picking ? " adm-cal--picking" : ""}`}>
              <thead>
                <tr>
                  <th scope="col" className="adm-cal__unit">{c.cal.unit}</th>
                  {data.dates.map((d) => (
                    <th key={d} scope="col" data-date={d}
                      className={[d === data.today ? "adm-cal__today" : "", weekend(d) ? "adm-cal__weekend" : "", picking && d < data.today ? "adm-cal__past" : ""].filter(Boolean).join(" ") || undefined}>
                      {picking
                        ? <button type="button" className="adm-cal__headpick" onClick={() => pickColumn(d)}>{dayHead(d)}</button>
                        : dayHead(d)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.units.map((u) => (
                  <tr key={u.id}>
                    <th scope="row" className="adm-cal__unit">
                      {picking ? (
                        <button type="button" className="adm-cal__headpick" onClick={() => { setNotice(null); toggleMany(rowKeys(u.id)); }}>
                          {u.names[locale.code] ?? u.names.th ?? u.code}
                        </button>
                      ) : u.names[locale.code] ?? u.names.th ?? u.code}
                      {(u.names[locale.code] ?? u.names.th) && (u.names[locale.code] ?? u.names.th) !== u.code && <span className="adm-cal__code"> {u.code}</span>}
                    </th>
                    {data.dates.map((d, i) => {
                      const n = byUnitDate.get(`${u.id}|${d}`);
                      const key = unitKey(u.id, d);
                      const name = u.names[locale.code] ?? u.names.th ?? u.code;
                      if (picking && !n?.bookingCode) {
                        const on = selected.has(key);
                        const cls = [n ? "adm-cal__blocked" : d === data.today ? "adm-cal__today" : "", "adm-cal__pickcell", on ? "is-selected" : "",
                          !selectable(key) ? "adm-cal__past" : ""].filter(Boolean).join(" ");
                        return (
                          <td key={d} className={cls}>
                            <button type="button" className="adm-cal__pick" aria-pressed={on} aria-disabled={!selectable(key)}
                              aria-label={format(c.cal.pick, { unit: name, date: stayDate(d) })}
                              title={n ? format(c.cal.blocked, { reason: n.blockReason ?? "" }) : undefined}
                              onClick={(e) => pick(key, e)}>{n ? "✕" : on ? "✓" : ""}</button>
                          </td>
                        );
                      }
                      if (!n) return <td key={d} className={[d === data.today ? "adm-cal__today" : "", weekend(d) ? "adm-cal__weekend" : ""].filter(Boolean).join(" ") || undefined} />;
                      if (!n.bookingCode) return <td key={d} className="adm-cal__blocked" title={format(c.cal.blocked, { reason: n.blockReason ?? "" })}>✕</td>;
                      const b = bookingByCode.get(n.bookingCode);
                      const starts = i === 0 || byUnitDate.get(`${u.id}|${data.dates[i - 1]}`)?.bookingCode !== n.bookingCode;
                      const ends = i === data.dates.length - 1 || byUnitDate.get(`${u.id}|${data.dates[i + 1]}`)?.bookingCode !== n.bookingCode;
                      // One booking reads as one bar: rounded where its stay starts and ends.
                      return (
                        <td key={d} className={`adm-cal__night adm-cal__night--${(b?.status ?? "PENDING").toLowerCase()}${starts ? " adm-cal__night--start" : ""}${ends ? " adm-cal__night--end" : ""}${d === data.today ? " adm-cal__today" : ""}`}>
                          <Link to={href("bookings", n.bookingCode)} className="adm-cal__link" title={b ? tooltip(b) : n.bookingCode}>
                            {starts ? (b?.customerName ?? n.bookingCode) : <span className="adm-sr">{n.bookingCode}</span>}
                          </Link>
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {data.camping.enabled && (
                  <tr>
                    <th scope="row" className="adm-cal__unit">
                      {picking && canCamp
                        ? <button type="button" className="adm-cal__headpick" onClick={() => { setNotice(null); toggleMany(rowKeys(null)); }}>{c.cal.camping}</button>
                        : c.cal.camping}
                    </th>
                    {data.camping.nights.map((n) => {
                      const key = campKey(n.date);
                      const on = selected.has(key);
                      const label = <>
                        {n.closed && <span className="adm-cal__closed">🔒 {c.cal.campClosed}<br /></span>}
                        {format(c.cal.tents, { used: n.used, max: n.max })}
                        {n.override && <span className="adm-cal__override" aria-label={format(c.cal.tentsOverride, { max: data.camping.defaultMax })}> ✎</span>}
                        {!n.closed && n.max > 0 && (
                          <span className="adm-cal__meter" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.round((n.used / n.max) * 100))}%` }} /></span>
                        )}
                        {n.date <= data.today && n.used > 0 && (() => {
                          const tt = tally(n.date);
                          return (
                            <span className="adm-cal__arrivals">
                              <span className="adm-cal__in">{format(c.cal.campArrived, { n: tt.tentsIn })}</span>
                              {tt.tentsWaiting > 0 && <span className="adm-cal__wait">{format(c.cal.campWaiting, { n: tt.tentsWaiting })}</span>}
                            </span>
                          );
                        })()}
                      </>;
                      const cls = `adm-cal__camp${n.date === data.today ? " adm-cal__today" : ""}${n.closed ? " adm-cal__camp--closed" : n.used >= n.max ? " adm-cal__camp--full" : ""}${n.override ? " adm-cal__camp--override" : ""}`;
                      const tip = [n.closed ? c.cal.campClosedTitle : null, n.override ? format(c.cal.tentsOverride, { max: data.camping.defaultMax }) : null].filter(Boolean).join(" · ") || undefined;
                      if (picking && canCamp) {
                        return (
                          <td key={n.date} className={`${cls} adm-cal__pickcell${on ? " is-selected" : ""}${selectable(key) ? "" : " adm-cal__past"}`}>
                            <button type="button" className="adm-cal__pick" aria-pressed={on} aria-disabled={!selectable(key)}
                              aria-label={format(c.cal.pick, { unit: c.cal.camping, date: stayDate(n.date) })}
                              title={tip} onClick={(e) => pick(key, e)}>{label}</button>
                          </td>
                        );
                      }
                      // Tap a night with tents booked: who is camping, their state and the check-in / out buttons.
                      if (n.used > 0) {
                        return (
                          <td key={n.date} className={`${cls} adm-cal__camp--open`} title={tip}>
                            <button type="button" className="adm-cal__campbtn" aria-haspopup="dialog"
                              aria-label={format(c.cal.campListOpen, { date: stayDate(n.date) })} onClick={() => setCampNight(n.date)}>{label}</button>
                          </td>
                        );
                      }
                      return <td key={n.date} className={cls} title={tip}>{label}</td>;
                    })}
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <dialog ref={campRef} className="adm-dialog calp-campdlg" aria-labelledby="campdlg-h"
            onClose={() => setCampNight(null)} onCancel={() => setCampNight(null)}>
            {campNight && (() => {
              const list = data.bookings.filter((b) => b.checkIn <= campNight && campNight < b.checkOut
                && (b.stays.length ? b.stays.some((x) => x.type === "OWN_TENT") : b.itemType === "OWN_TENT"));
              const tents = (b: (typeof list)[number]) => (b.stays.length ? b.stays.filter((x) => x.type === "OWN_TENT").reduce((n, x) => n + x.quantity, 0) : b.quantity);
              const order = { CONFIRMED: 0, PENDING: 1, CHECKED_IN: 2, CHECKED_OUT: 3 } as Record<string, number>;
              list.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (a.customerName ?? "").localeCompare(b.customerName ?? ""));
              return (
                <>
                  <div className="calp-campdlg__head">
                    <h2 id="campdlg-h" className="adm-h2">{format(c.cal.campListTitle, { date: stayDate(campNight) })}</h2>
                    <Button variant="ghost" onClick={() => setCampNight(null)}>{t.common.close}</Button>
                  </div>
                  <ul className="calp-campdlg__list">
                    {list.map((b) => (
                      <li key={b.bookingCode} className={`calp-campdlg__item calp-campdlg__item--${b.status.toLowerCase()}`}>
                        <div className="calp-campdlg__who">
                          <strong>{b.customerName ?? "—"}</strong>
                          <span className="adm-small adm-muted">
                            <Link to={href("bookings", b.bookingCode)} className="adm-mono">{b.bookingCode}</Link>
                            {" · "}{format(c.cal.tentsN, { n: tents(b) })}
                            {b.tarps > 0 && ` + ${t.bk.tarp}`}{" · "}{stayRange(b.checkIn, b.checkOut)}
                          </span>
                        </div>
                        <div className="calp-campdlg__state">
                          <div className="calp-badges"><BookingStatusBadge status={b.status} /> <PaymentBadge status={b.paymentStatus} /></div>
                          <StayButtons compact code={b.bookingCode} checkIn={b.checkIn} actions={b.stayActions}
                            balanceSatang={b.status === "CONFIRMED" ? b.balanceSatang ?? 0 : 0}
                            onDone={(_next, message) => { void load(data.from, data.to).then(() => setNotice(message)); }} />
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              );
            })()}
          </dialog>

          <div className="adm-card calp-list">
            <h2 className="adm-h2">{c.cal.bookingsInRange} ({data.bookings.length})</h2>
            {data.bookings.length === 0 ? <p className="adm-muted">{c.cal.noBookings}</p> : (
              <div className="adm-tablewrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th scope="col">{t.bk.code}</th><th scope="col">{t.bk.guest}</th><th scope="col">{t.bk.item}</th>
                      <th scope="col">{t.bk.stay}</th><th scope="col">{t.bk.status}</th><th scope="col" className="adm-num">{t.bk.total}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.bookings.map((b) => (
                      <tr key={b.bookingCode}>
                        <td className="adm-nowrap"><Link to={href("bookings", b.bookingCode)} className="adm-mono">{b.bookingCode}</Link></td>
                        <td><strong className="calp-name">{b.customerName ?? "—"}</strong><div className="adm-small adm-muted">{format(c.cal.guests, { adults: b.adults, children: b.children })}</div></td>
                        <td>{(b.stays?.length ?? 0) > 1 ? staysText(b.stays, (n) => `× ${n}`).replace(/ · ×/g, " ×") : <>{b.itemName}{b.itemType === "OWN_TENT" && ` × ${b.quantity}`}</>}{b.tarps > 0 && ` + ${t.bk.tarp}`}</td>
                        <td className="adm-nowrap"><strong>{stayRange(b.checkIn, b.checkOut)}</strong><div className="adm-small adm-muted">{format(c.cal.nights, { n: b.nights })}</div></td>
                        <td>
                          <div className="calp-badges"><BookingStatusBadge status={b.status} /> <PaymentBadge status={b.paymentStatus} /></div>
                          {/* Check in / out right here, like the bookings list (shown to staff who edit bookings). */}
                          <StayButtons compact code={b.bookingCode} checkIn={b.checkIn} actions={b.stayActions}
                            balanceSatang={b.status === "CONFIRMED" ? b.balanceSatang ?? 0 : 0}
                            onDone={(_next, message) => { void load(data.from, data.to).then(() => setNotice(message)); }} />
                        </td>
                        <td className="adm-num calp-amount">{b.totalSatang === null ? "—" : formatBaht(b.totalSatang, locale.code)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );

  function tooltip(b: CalendarBookingDto): string {
    return [b.bookingCode, b.customerName, `${stayDate(b.checkIn)} → ${stayDate(b.checkOut)}`, format(c.cal.guests, { adults: b.adults, children: b.children }),
      t.bk[`p${b.paymentStatus}`], b.totalSatang !== null ? formatBaht(b.totalSatang, locale.code) : null].filter(Boolean).join(" · ");
  }
}
