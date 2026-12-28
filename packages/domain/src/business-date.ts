// Convert instants only. YYYY-MM-DD values already represent calendar dates.
export function japanDate(instant: Date): string {
  return new Date(instant.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

export function japanFiscalYear(instant: Date): number {
  const date = japanDate(instant);
  return Number(date.slice(0, 4)) - (date.slice(5, 7) < "04" ? 1 : 0);
}
