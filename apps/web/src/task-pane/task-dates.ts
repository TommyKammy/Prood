// Write both controls before notifying the form. A changed start marks the
// form dirty first, so a range goes through one versioned save, never two
// sequential requests with an invalid intermediate date.
export function setTaskDates(due: HTMLInputElement, end: string, start?: HTMLInputElement, begin = "") {
  if (!due.isConnected || due.disabled || start?.disabled) return;
  const changedStart = start && start.value !== begin;
  const changedDue = due.value !== end;
  if (start) start.value = begin;
  due.value = end;
  if (changedStart) start.dispatchEvent(new Event("change", { bubbles: true }));
  if (changedDue) due.dispatchEvent(new Event("change", { bubbles: true }));
}

export function dateRangeLabel(start: string, due: string, locale: string): string {
  if (!start) return due;
  if (!due) return start + " –";
  if (start === due) return due;
  // Native date fields can briefly contain an inverted range or an extended
  // year while typing. Leave validation to the form rather than throwing here.
  if (start > due || start.length !== 10 || due.length !== 10) return start + " – " + due;
  // Calendar dates are not instants. Preserve their day in all time zones.
  const format = new Intl.DateTimeFormat(locale, {
    month: "short", day: "numeric", timeZone: "UTC",
    ...(start.slice(0, 4) === due.slice(0, 4) ? {} : { year: "numeric" }),
  });
  return format.formatRange(new Date(start + "T00:00:00Z"), new Date(due + "T00:00:00Z"));
}
