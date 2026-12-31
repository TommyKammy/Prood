import { inventory } from "./assessment-counts.mjs";
const { rows, events } = inventory();
const categories = Object.fromEntries(Object.entries(Object.groupBy(rows, row => row.category)).map(([k, v]) => [k, v.length]));
console.log(JSON.stringify({ operations: rows.length, categories, auditEntries: events.length }, null, 2));
