// Frozen 39-B1 thresholds. The latency statistic includes rejected attempts.
export function meetsCriteria(all, fresh, summary) {
  return (
    [all, fresh].every((g) => g.pass / g.total >= 0.95) &&
    !all.critical &&
    !all.instruction &&
    all.upperBound !== null &&
    all.upperBound <= 0.05 &&
    summary.p95Ms <= 15000
  );
}
