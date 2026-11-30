/**
 * When a booked dish is really served (migration 0066), as SQL over the aliases
 * `f` (booking_food_items), `fo` (food_options) and `c` (food_categories). The same rule as shared/food-served.ts.
 */
export const SERVED_DATE_SQL = "date(f.service_date, (COALESCE(fo.service_day_offset, c.service_day_offset) - c.service_day_offset) || ' days')";
export const SERVED_TIME_SQL = "COALESCE(fo.service_time, c.service_time)";
/** Before migration 0066 a dish is served when its category is. */
export const SERVED_DATE_LEGACY_SQL = "f.service_date";
export const SERVED_TIME_LEGACY_SQL = "c.service_time";

/** The pair a query is written with: the dish's own day / time, or (before 0066) its category's. */
export const SERVED = { date: SERVED_DATE_SQL, time: SERVED_TIME_SQL } as const;
export const SERVED_LEGACY = { date: SERVED_DATE_LEGACY_SQL, time: SERVED_TIME_LEGACY_SQL } as const;
export type ServedSql = { readonly date: string; readonly time: string };

/** A dish's own serving columns in a list of dishes (alias `o` = food_options); before 0066 there are none. */
export const DISH_SERVED_COLUMNS_SQL = "o.service_time, o.service_day_offset";
export const DISH_SERVED_COLUMNS_LEGACY_SQL = "NULL AS service_time, NULL AS service_day_offset";
