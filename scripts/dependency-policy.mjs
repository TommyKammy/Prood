import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// gh api --paginate --slurp returns one array per page. Keep only the highest
// severity for a GHSA affecting multiple manifests. Never log private details.
export function japanDay(instant) {
  return new Date(instant.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

export function notices(pages) {
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new Error("Missing pages");
  }
  const result = new Map();
  for (const alert of pages.flat()) {
    const id = alert?.security_advisory?.ghsa_id;
    const timestamp = alert?.created_at;
    if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) ||
        !Number.isFinite(day(timestamp.slice(0, 10)))) throw new Error("Invalid creation time");
    const found = japanDay(new Date(timestamp));
    const severity = alert?.security_vulnerability?.severity;
    if (alert?.state !== "open" || !validId(id) || !Number.isFinite(day(found)) ||
        !["low", "medium", "high", "critical"].includes(severity)) throw new Error("Invalid notice");
    if (!Object.hasOwn(days, severity)) continue;
    const previous = result.get(id);
    result.set(id, {
      severity: previous?.severity === "critical" ? "critical" : severity,
      found: previous && previous.found < found ? previous.found : found,
    });
  }
  return result;
}

const days = { critical: 7, high: 30 };
const text = value => typeof value === "string" && value.trim().length > 0;
const validId = value => typeof value === "string" && /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(value);

function day(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return NaN;
  const time = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) return NaN;
  return time / 86400000;
}

export function assess(active, ledger, today) {
  const now = day(today);
  if (!Number.isFinite(now) || !Array.isArray(ledger)) throw new Error("Invalid ledger or date");
  const registered = new Set();
  const issues = [];
  for (const row of ledger) {
    if (!validId(row?.id) || registered.has(row.id)) throw new Error("Invalid or duplicate ID");
    registered.add(row.id);
    const found = day(row.found);
    const due = day(row.due);
    const notice = active.get(row.id);
    if (!text(row.reason) || !(found <= now && found <= due) ||
        (notice && (found > day(notice.found) || due - found > days[notice.severity]))) {
      issues.push("invalid");
      continue;
    }
    let deadline = due;
    if (row.extension !== undefined) {
      const extension = row.extension;
      deadline = day(extension?.due);
      if (!(deadline > due) || !text(extension.reason) || extension.approvedBy !== "PO") {
        issues.push("invalid extension");
        continue;
      }
    }
    if (deadline < now) issues.push("expired");
  }
  for (const id of active.keys()) if (!registered.has(id)) issues.push("unregistered");
  return issues;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.env.DEPENDENCY_POLICY ?? "development";
  if (!["development", "release"].includes(mode)) throw new Error("Unknown dependency policy");
  const enforce = mode === "release";
  const report = message => {
    console.log((enforce ? "::error::" : "::warning::") + message);
    if (enforce) process.exitCode = 1;
  };
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  let active;
  try {
    active = notices(read(process.argv[2]));
  } catch {
    report("Dependabot notices unavailable or invalid. Status unknown.");
  }
  if (active) {
    console.log((active.size && !enforce ? "::warning::" : "") + "Critical/High notices: " + active.size);
    try {
      const issues = assess(active, read(process.argv[3]), japanDay(new Date()));
      for (const kind of new Set(issues)) report("Response policy: " + kind);
    } catch {
      report("Response ledger unavailable or invalid.");
    }
  }
}
