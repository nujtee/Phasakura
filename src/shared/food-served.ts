import { addDays } from "./dates.ts";

/** When a category — or a dish with its own setting (migration 0066) — is served. */
export interface ServedSetting {
  time: string | null;
  /** 0 = the day of the stay night, 1 = the morning after; null (dish only) = as its category. */
  dayOffset: number | null;
}

/**
 * When a booked dish is really served. `serviceDate` is the date the order is kept under (the category's day);
 * a dish with its own day moves from there, and its own time wins over the category's.
 */
export function servedAt(serviceDate: string, category: ServedSetting, dish: ServedSetting | null): { date: string; time: string | null } {
  const shift = (dish?.dayOffset ?? category.dayOffset ?? 0) - (category.dayOffset ?? 0);
  return { date: shift ? addDays(serviceDate, shift) : serviceDate, time: dish?.time ?? category.time };
}
