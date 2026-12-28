export const DEFAULT_WORKSPACE_TIMEZONE = "Asia/Tokyo" as const;

const RAW_OFFSET_PATTERN = /^[+-]\d{2}:?\d{2}$/;

/**
 * Validates an IANA time zone name (e.g., `"UTC"`, `"Asia/Tokyo"`, `"America/New_York"`)
 * using the runtime's `Intl.DateTimeFormat` registry, rejecting blank strings,
 * leading/trailing whitespace, and bare numeric offsets like `"+09:00"`.
 */
export function isValidIanaTimezone(value: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > 100 || value.trim() !== value) {
    return false;
  }
  if (RAW_OFFSET_PATTERN.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
