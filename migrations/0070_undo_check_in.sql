-- Migration 0070: staff can undo a check-in pressed by mistake (CHECKED_IN → CONFIRMED).
-- Non-destructive: the status-transition trigger is replaced with the same rules plus that one way back.
-- Check-in moves no nights, money or meals, so going back changes only the status (an audit row records it).

DROP TRIGGER trg_bookings_status_transition;
CREATE TRIGGER trg_bookings_status_transition BEFORE UPDATE OF booking_status ON bookings
WHEN NEW.booking_status <> OLD.booking_status
 AND NOT (
      (OLD.booking_status = 'PENDING'    AND NEW.booking_status IN ('CONFIRMED', 'EXPIRED', 'CANCELLED'))
   OR (OLD.booking_status = 'EXPIRED'    AND NEW.booking_status = 'CONFIRMED')
   OR (OLD.booking_status = 'CONFIRMED'  AND NEW.booking_status IN ('CHECKED_IN', 'CANCELLED', 'NO_SHOW'))
   OR (OLD.booking_status = 'CHECKED_IN' AND NEW.booking_status IN ('CHECKED_OUT', 'CONFIRMED')))
BEGIN
  SELECT RAISE(ABORT, 'BOOKING_STATUS_TRANSITION');
END;
