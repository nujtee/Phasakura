-- Migration 0069: meals included with a stay that are priced per set (e.g. a grill set for 3, a rice
-- porridge set) were stored as one portion per guest ("× 2"); they are whole sets ("× 1 set").
-- New bookings get whole sets from the quote; this corrects the included lines already stored.
-- Only zero-priced included lines change (quantity and included_quantity); prices, guests and the
-- kitchen's head count (food_orders.total_persons) stay as they are.
-- DATA CORRECTION: the lines' snapshot guard is lifted for this one UPDATE and re-created right after,
-- with the same rules plus one more (the dish of a line is frozen too).

DROP TRIGGER trg_booking_food_items_price_frozen;

UPDATE booking_food_items
   SET quantity = (
         SELECT MAX(1, (booking_food_items.quantity + COALESCE(o.persons_per_set, booking_food_items.quantity) - 1)
                       / COALESCE(o.persons_per_set, booking_food_items.quantity))
           FROM food_options o WHERE o.id = booking_food_items.food_option_id),
       included_quantity = (
         SELECT MAX(1, (booking_food_items.quantity + COALESCE(o.persons_per_set, booking_food_items.quantity) - 1)
                       / COALESCE(o.persons_per_set, booking_food_items.quantity))
           FROM food_options o WHERE o.id = booking_food_items.food_option_id)
 WHERE pricing_type_snapshot = 'PER_SET'
   AND included_quantity = quantity
   AND quantity > 0
   AND adults + children = quantity
   AND subtotal_satang = 0
   AND EXISTS (SELECT 1 FROM food_options o WHERE o.id = booking_food_items.food_option_id);

CREATE TRIGGER trg_booking_food_items_price_frozen BEFORE UPDATE ON booking_food_items
WHEN NEW.unit_price_snapshot_satang IS NOT OLD.unit_price_snapshot_satang
  OR NEW.child_price_snapshot_satang IS NOT OLD.child_price_snapshot_satang
  OR NEW.child_pricing_snapshot IS NOT OLD.child_pricing_snapshot
  OR NEW.pricing_type_snapshot IS NOT OLD.pricing_type_snapshot
  OR NEW.subtotal_satang IS NOT OLD.subtotal_satang
  OR NEW.quantity IS NOT OLD.quantity
  OR NEW.included_quantity IS NOT OLD.included_quantity
  OR NEW.option_name_snapshot IS NOT OLD.option_name_snapshot
  OR NEW.booking_id IS NOT OLD.booking_id
  OR NEW.food_option_id IS NOT OLD.food_option_id
BEGIN
  SELECT RAISE(ABORT, 'SNAPSHOT_IMMUTABLE');
END;
