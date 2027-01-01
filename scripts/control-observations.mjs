import { readObservations } from "./control-traces.mjs";
import { compareObservations } from "./control-results.mjs";
const dir = process.argv[2];
if (!dir) throw Error("Pass the directory of paired Vitest JSON reports and traces");
const rows = readObservations(dir);
const summary = compareObservations(rows);
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows } : summary, null, 2));
