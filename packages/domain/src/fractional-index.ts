/**
 * Pure Base62 ASCII lexicographical fractional indexing for task `sort_order`.
 *
 * Character order matches SQLite `BINARY` and PostgreSQL `COLLATE "C"`
 * (`0-9` < `A-Z` < `a-z`). Zero external runtime dependencies.
 *
 * Key grammar (Rocicorp-style variable-width integer + optional fraction):
 * - Integer part:
 *   - Positive / non-negative: head `'a'`..`'z'` followed by `1..26` Base62 digits
 *     (`"a0"`, `"a1"`, ..., `"az"`, `"b00"`, ...).
 *   - Negative: head `'Z'`..`'A'` followed by `1..26` Base62 digits
 *     (`"Zz"`, `"Zy"`, ..., `"Z0"`, `"Yzz"`, ...).
 * - Optional fractional suffix: Base62 digits that NEVER end in `'0'`.
 */

export const SORT_ORDER_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export const SORT_ORDER_MAX_LENGTH = 48;

const BASE = SORT_ORDER_ALPHABET.length; // 62
const ZERO_DIGIT = SORT_ORDER_ALPHABET[0]!; // '0'
const MAX_DIGIT = SORT_ORDER_ALPHABET[BASE - 1]!; // 'z'
const SMALLEST_INTEGER = "A00000000000000000000000000";
const INTEGER_ZERO = "a0";

function digitIndex(ch: string): number {
  return SORT_ORDER_ALPHABET.indexOf(ch);
}

/**
 * Compares two `sort_order` strings using strict ASCII codepoint order
 * (matching SQLite BINARY and PostgreSQL `COLLATE "C"`).
 */
export function compareSortOrder(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function getIntegerLength(head: string): number | null {
  if (head >= "a" && head <= "z") {
    return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  }
  if (head >= "A" && head <= "Z") {
    return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  }
  return null;
}

function splitOrderKey(key: string): { intPart: string; fracPart: string } | null {
  if (key.length < 2) {
    return null;
  }
  const intLen = getIntegerLength(key[0]!);
  if (intLen === null || key.length < intLen) {
    return null;
  }
  for (let i = 1; i < key.length; i += 1) {
    if (digitIndex(key[i]!) === -1) {
      return null;
    }
  }
  const intPart = key.slice(0, intLen);
  const fracPart = key.slice(intLen);
  if (fracPart.length > 0 && fracPart[fracPart.length - 1] === ZERO_DIGIT) {
    return null;
  }
  if (key === SMALLEST_INTEGER) {
    return null;
  }
  return { intPart, fracPart };
}

export function isValidSortOrder(value: string): boolean {
  return splitOrderKey(value) !== null;
}

export function needsRebalance(
  sortOrder: string,
  maxLength: number = SORT_ORDER_MAX_LENGTH,
): boolean {
  return sortOrder.length > maxLength;
}

function incrementInteger(intPart: string): string | null {
  const head = intPart[0]!;
  const digits = Array.from(intPart.slice(1));
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i -= 1) {
    const nextIdx = digitIndex(digits[i]!) + 1;
    if (nextIdx === BASE) {
      digits[i] = ZERO_DIGIT;
    } else {
      digits[i] = SORT_ORDER_ALPHABET[nextIdx]!;
      carry = false;
    }
  }
  if (!carry) {
    return head + digits.join("");
  }
  if (head === "Z") {
    return INTEGER_ZERO;
  }
  if (head === "z") {
    return null;
  }
  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
  if (nextHead > "a") {
    digits.push(ZERO_DIGIT);
  } else {
    digits.pop();
  }
  return nextHead + digits.join("");
}

function decrementInteger(intPart: string): string | null {
  const head = intPart[0]!;
  const digits = Array.from(intPart.slice(1));
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i -= 1) {
    const prevIdx = digitIndex(digits[i]!) - 1;
    if (prevIdx === -1) {
      digits[i] = MAX_DIGIT;
    } else {
      digits[i] = SORT_ORDER_ALPHABET[prevIdx]!;
      borrow = false;
    }
  }
  if (!borrow) {
    return head + digits.join("");
  }
  if (head === "a") {
    return "Z" + MAX_DIGIT;
  }
  if (head === "A") {
    return null;
  }
  const prevHead = String.fromCharCode(head.charCodeAt(0) - 1);
  if (prevHead < "Z") {
    digits.push(MAX_DIGIT);
  } else {
    digits.pop();
  }
  return prevHead + digits.join("");
}

function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) {
    throw new RangeError(`Invalid midpoint bounds: "${a}" >= "${b}"`);
  }
  if (a.length > 0 && b !== null && b.startsWith(a)) {
    return a + midpoint("", b.slice(a.length));
  }

  let i = 0;
  while (true) {
    const digitA = i < a.length ? digitIndex(a[i]!) : 0;
    const digitB =
      b === null ? BASE : i < b.length ? digitIndex(b[i]!) : 0;

    if (digitA === digitB) {
      i += 1;
      continue;
    }

    if (digitB - digitA > 1) {
      const midDigit = Math.floor((digitA + digitB) / 2);
      return a.slice(0, i).padEnd(i, ZERO_DIGIT) + SORT_ORDER_ALPHABET[midDigit]!;
    }

    // digitB - digitA === 1: emit prefix + digitA, then bisect suffix of `a` against upper bound BASE.
    const prefix =
      a.slice(0, i).padEnd(i, ZERO_DIGIT) + SORT_ORDER_ALPHABET[digitA]!;
    return prefix + midpoint(a.slice(i + 1), null);
  }
}

/**
 * Generates a Base62 `sort_order` strictly between `before` and `after`.
 *
 * Returns `null` when:
 * - `before` and `after` are equal (`before === after`) or reversed (`before > after`),
 * - either key is malformed, or
 * - bounds cannot be represented without rebalancing.
 *
 * Callers MUST rebalance the sibling group immediately when this returns `null`
 * or when `needsRebalance(result)` is true.
 */
export function generateSortOrderBetween(
  before: string | null,
  after: string | null,
): string | null {
  if (before === null && after === null) {
    return INTEGER_ZERO;
  }

  const parsedA = before !== null ? splitOrderKey(before) : null;
  const parsedB = after !== null ? splitOrderKey(after) : null;

  if (before !== null && !parsedA) {
    return null;
  }
  if (after !== null && !parsedB) {
    return null;
  }
  if (before !== null && after !== null && compareSortOrder(before, after) >= 0) {
    return null;
  }

  if (parsedA === null && parsedB !== null) {
    const dec = decrementInteger(parsedB.intPart);
    if (dec === SMALLEST_INTEGER) {
      return parsedB.intPart + midpoint("", parsedB.fracPart || null);
    }
    if (dec === null) {
      return null;
    }
    if (compareSortOrder(dec, after!) < 0) {
      return dec;
    }
    return parsedB.intPart + midpoint("", parsedB.fracPart || null);
  }

  if (parsedA !== null && parsedB === null) {
    const inc = incrementInteger(parsedA.intPart);
    if (inc === null) {
      return parsedA.intPart + midpoint(parsedA.fracPart, null);
    }
    return inc;
  }

  // Both parsedA and parsedB are non-null and before < after.
  if (parsedA!.intPart === parsedB!.intPart) {
    return parsedA!.intPart + midpoint(parsedA!.fracPart, parsedB!.fracPart);
  }

  const inc = incrementInteger(parsedA!.intPart);
  if (inc === null) {
    return null;
  }
  if (compareSortOrder(inc, after!) < 0) {
    return inc;
  }
  return parsedA!.intPart + midpoint(parsedA!.fracPart, null);
}

/**
 * Generates `count` crisp, strictly ascending Base62 `sort_order` keys
 * starting from `"a0"` (`"a0"`, `"a1"`, ..., `"az"`, `"b00"`, ...).
 * Used for both initial v11 backfill and sibling rebalancing.
 */
export function generateInitialSortOrders(count: number): string[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`Expected non-negative integer count, got ${count}`);
  }
  const result: string[] = [];
  let current: string | null = INTEGER_ZERO;
  for (let i = 0; i < count; i += 1) {
    if (current === null) {
      throw new RangeError("Exhausted sort_order integer space");
    }
    result.push(current);
    current = incrementInteger(current);
  }
  return result;
}
