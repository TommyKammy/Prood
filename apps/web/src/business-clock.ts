import { japanDate } from "@prood/domain";

let anchor: { time: number; tick: number } | undefined;

// Use the server clock after the first API response, including across midnight.
export function syncBusinessClock(response: Response): void {
  const time = Date.parse(response.headers?.get?.("Date") ?? "");
  if (Number.isFinite(time)) anchor = { time, tick: performance.now() };
}

export function businessNow(): Date {
  return anchor ? new Date(anchor.time + performance.now() - anchor.tick) : new Date();
}

export function businessToday(): string {
  return japanDate(businessNow());
}
