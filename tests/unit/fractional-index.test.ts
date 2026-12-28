import { describe, expect, it } from "vitest";
import {
  compareSortOrder,
  DEFAULT_WORKSPACE_TIMEZONE,
  generateInitialSortOrders,
  generateSortOrderBetween,
  isValidIanaTimezone,
  isValidSortOrder,
  needsRebalance,
  SORT_ORDER_ALPHABET,
  SORT_ORDER_MAX_LENGTH,
} from "@prood/domain";

describe("Base62 fractional indexing (sort_order)", () => {
  it("keeps keys ASCII-ordered across 0-9 < A-Z < a-z", () => {
    expect(SORT_ORDER_ALPHABET).toBe(
      "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    );
    expect(compareSortOrder("9", "A")).toBeLessThan(0);
    expect(compareSortOrder("Z", "a")).toBeLessThan(0);
    expect(compareSortOrder("Zz", "a0")).toBeLessThan(0);
  });

  it("generates initial keys in strictly ascending order", () => {
    const keys = generateInitialSortOrders(150);
    expect(keys).toHaveLength(150);
    expect(keys[0]).toBe("a0");
    for (let i = 1; i < keys.length; i += 1) {
      expect(isValidSortOrder(keys[i]!)).toBe(true);
      expect(compareSortOrder(keys[i - 1]!, keys[i]!)).toBeLessThan(0);
    }
  });

  it("appends and prepends 200+ items cleanly with short keys", () => {
    const appended: string[] = [];
    for (let i = 0; i < 250; i += 1) {
      const prev = appended[appended.length - 1] ?? null;
      const next = generateSortOrderBetween(prev, null);
      expect(next).not.toBeNull();
      if (prev !== null) {
        expect(compareSortOrder(prev, next!)).toBeLessThan(0);
      }
      expect(next!.length).toBeLessThanOrEqual(4);
      appended.push(next!);
    }

    const prepended: string[] = [];
    for (let i = 0; i < 250; i += 1) {
      const first = prepended[0] ?? null;
      const next = generateSortOrderBetween(null, first);
      expect(next).not.toBeNull();
      if (first !== null) {
        expect(compareSortOrder(next!, first)).toBeLessThan(0);
      }
      expect(next!.length).toBeLessThanOrEqual(4);
      prepended.unshift(next!);
    }
  });

  it("bisects repeated midpoint insertions accurately and flags rebalance past max length", () => {
    let left = "a0";
    const right = "a1";
    const created: string[] = [];
    let exceededMax = false;
    for (let i = 0; i < 320; i += 1) {
      const mid = generateSortOrderBetween(left, right);
      expect(mid).not.toBeNull();
      expect(isValidSortOrder(mid!)).toBe(true);
      expect(compareSortOrder(left, mid!)).toBeLessThan(0);
      expect(compareSortOrder(mid!, right)).toBeLessThan(0);
      created.push(mid!);
      left = mid!;
      if (needsRebalance(mid!)) {
        exceededMax = true;
        break;
      }
    }
    expect(exceededMax).toBe(true);
    expect(created[created.length - 1]!.length).toBeGreaterThan(SORT_ORDER_MAX_LENGTH);
  });

  it("returns null for equal, reversed, or malformed bounds", () => {
    expect(generateSortOrderBetween("a0", "a0")).toBeNull();
    expect(generateSortOrderBetween("a2", "a1")).toBeNull();
    expect(generateSortOrderBetween("a0V", "a0")).toBeNull();
    expect(generateSortOrderBetween("bad!", "a1")).toBeNull();
    expect(generateSortOrderBetween("a1", "bad-")).toBeNull();
    expect(isValidSortOrder("a00")).toBe(false); // fractional part must not end in '0'
    expect(isValidSortOrder("a")).toBe(false);
  });
});

describe("Workspace IANA timezone validation", () => {
  it("defaults to JST and validates canonical IANA names while rejecting offsets and blanks", () => {
    expect(DEFAULT_WORKSPACE_TIMEZONE).toBe("Asia/Tokyo");
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("Asia/Tokyo")).toBe(true);
    expect(isValidIanaTimezone("America/New_York")).toBe(true);
    expect(isValidIanaTimezone("Europe/London")).toBe(true);

    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone("  Asia/Tokyo")).toBe(false);
    expect(isValidIanaTimezone("+09:00")).toBe(false);
    expect(isValidIanaTimezone("-0500")).toBe(false);
    expect(isValidIanaTimezone("Mars/Phobos")).toBe(false);
  });
});
