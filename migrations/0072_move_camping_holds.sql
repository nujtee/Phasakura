-- Guests move a booking with own-tent camping online (like houses / VIP tents since 0045).
-- While the guest transfers the move fee, the tents (and tarp areas) on the new nights are held: the counters in
-- camping_night_inventory / camping_tarp_night_inventory go up and this table remembers by how much, so the hold
-- can be given back when the request is paid (the stay moves), cancelled, expires, fails or is rejected.
CREATE TABLE booking_move_camping_holds (
  request_id TEXT NOT NULL REFERENCES booking_move_requests (id),
  stay_date  TEXT NOT NULL CHECK (date(stay_date) = stay_date),
  tents      INTEGER NOT NULL CHECK (tents > 0),
  tarps      INTEGER NOT NULL DEFAULT 0 CHECK (tarps >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, stay_date)
) STRICT;
