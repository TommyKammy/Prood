export function workerSettings(env: Record<string, string | undefined>) {
  function value(name: string, fallback: number) {
    const key = "PROOD_WORKER_" + name;
    const raw = env[key];
    if (raw === undefined) return fallback;
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 2147483647)
      throw new Error("Invalid " + key);
    return Number(raw);
  }
  return {
    registrationDays: value("REGISTRATION_DAYS", 90),
    minuteLimit: value("MINUTE_LIMIT", 60),
    dailyLimit: value("DAILY_LIMIT", 100),
    pageLimit: value("PAGE_LIMIT", 50),
    tokenSeconds: value("TOKEN_SECONDS", 900),
    leaseSeconds: value("LEASE_SECONDS", 900),
    reviewDays: value("REVIEW_DAYS", 30),
    replayDays: value("REPLAY_DAYS", 30),
    summaryLimit: value("SUMMARY_LIMIT", 2000),
  };
}
