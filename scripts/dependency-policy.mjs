import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// gh api --paginate --slurp returns one array per page. Keep only the highest
// severity for a GHSA affecting multiple manifests. Never log private details.
export function notices(pages) {
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new Error("Missing pages");
  }
  const result = new Map();
  for (const alert of pages.flat()) {
    const id = alert?.security_advisory?.ghsa_id;
    const severity = alert?.security_vulnerability?.severity;
    if (alert?.state !== "open" || !/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(id) ||
        !["low", "medium", "high", "critical"].includes(severity)) throw new Error("Invalid notice");
    if (severity === "critical" || (severity === "high" && !result.has(id))) result.set(id, severity);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const active = notices(JSON.parse(readFileSync(process.argv[2], "utf8")));
    console.log(active.size ? "::warning::Critical/High notices: " + active.size : "Critical/High notices: 0");
  } catch {
    console.log("::warning::Dependabot notices unavailable or invalid. Status unknown.");
  }
}
