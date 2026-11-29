import { addDays, monthRange } from "./dates.ts";

/** How much the kitchen orders page shows at once. */
export const ORDER_RANGE_MODES = ["day", "month", "year", "custom"] as const;
export type OrderRangeMode = (typeof ORDER_RANGE_MODES)[number];

/**
 * The service days to ask for: `from` is the first day, `to` the day AFTER the last one.
 * `anchor` is any day inside the day / month / year wanted; "custom" uses `customFrom`…`customTo` (both shown,
 * in either order).
 */
export function orderRange(mode: OrderRangeMode, anchor: string, customFrom = anchor, customTo = anchor): { from: string; to: string } {
  if (mode === "month") {
    const { start, next } = monthRange(anchor);
    return { from: start, to: next };
  }
  if (mode === "year") {
    const y = Number(anchor.slice(0, 4));
    return { from: `${y}-01-01`, to: `${y + 1}-01-01` };
  }
  if (mode === "custom") {
    const [a, b] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
    return { from: a, to: addDays(b, 1) };
  }
  return { from: anchor, to: addDays(anchor, 1) };
}

/** The anchor one day / month / year earlier (-1) or later (+1); a month or year lands on its first day. */
export function shiftOrderRange(mode: OrderRangeMode, anchor: string, step: -1 | 1): string {
  if (mode === "month") {
    const { start, next } = monthRange(anchor);
    return step === 1 ? next : monthRange(addDays(start, -1)).start;
  }
  if (mode === "year") return `${String(Number(anchor.slice(0, 4)) + step).padStart(4, "0")}-01-01`;
  return addDays(anchor, step);
}
