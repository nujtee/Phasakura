import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orderRange, shiftOrderRange } from "../../src/shared/food-order-range.ts";

describe("kitchen orders: day / month / year / custom range", () => {
  it("day, month and year around a date; `to` is the day after the last one", () => {
    assert.deepEqual(orderRange("day", "2026-11-29"), { from: "2026-11-29", to: "2026-11-30" });
    assert.deepEqual(orderRange("month", "2026-11-29"), { from: "2026-11-01", to: "2026-12-01" });
    assert.deepEqual(orderRange("month", "2026-12-31"), { from: "2026-12-01", to: "2027-01-01" });
    assert.deepEqual(orderRange("year", "2028-02-29"), { from: "2028-01-01", to: "2029-01-01" });
  });

  it("custom shows both ends, in either order", () => {
    assert.deepEqual(orderRange("custom", "2026-11-29", "2026-12-05", "2026-12-06"), { from: "2026-12-05", to: "2026-12-07" });
    assert.deepEqual(orderRange("custom", "2026-11-29", "2026-12-06", "2026-12-05"), { from: "2026-12-05", to: "2026-12-07" });
    assert.deepEqual(orderRange("custom", "2026-11-29"), { from: "2026-11-29", to: "2026-11-30" });
  });

  it("← and → move one day, month or year", () => {
    assert.equal(shiftOrderRange("day", "2026-12-31", 1), "2027-01-01");
    assert.equal(shiftOrderRange("month", "2026-01-31", -1), "2025-12-01");
    assert.equal(shiftOrderRange("month", "2026-12-15", 1), "2027-01-01");
    assert.equal(shiftOrderRange("month", "2026-03-31", -1), "2026-02-01");
    assert.equal(shiftOrderRange("year", "2026-11-29", -1), "2025-01-01");
    assert.equal(shiftOrderRange("year", "2026-11-29", 1), "2027-01-01");
  });
});
