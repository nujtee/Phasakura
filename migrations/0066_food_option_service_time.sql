-- A dish may be served at its own time (and on its own day) instead of its category's: e.g. a breakfast dish kept in a
-- category that is otherwise served in the evening. NULL = follow the category (as before). Additive only: orders and
-- booked dishes are not touched; what the kitchen and the guest read is worked out from these two columns.
ALTER TABLE food_options ADD COLUMN service_time TEXT CHECK (service_time IS NULL OR service_time GLOB '[0-2][0-9]:[0-5][0-9]');
ALTER TABLE food_options ADD COLUMN service_day_offset INTEGER CHECK (service_day_offset IS NULL OR service_day_offset IN (0, 1));
