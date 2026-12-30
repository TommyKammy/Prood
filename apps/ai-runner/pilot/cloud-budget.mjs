import { DatabaseSync } from "node:sqlite";
import { Stop } from "./cloud-evaluation.mjs";

export const maxNano = 1_000_000_000;

// One shared journal for both providers. Commit before the network call so a
// process crash cannot silently release the reservation.
export function openBudget(file, limit = maxNano) {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxNano) throw new Stop("limit");
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS attempts(
        id INTEGER PRIMARY KEY, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        provider TEXT NOT NULL, sample TEXT NOT NULL, reserved INTEGER NOT NULL CHECK(reserved>0),
        uncertain INTEGER NOT NULL DEFAULT 0, charged INTEGER CHECK(charged BETWEEN 0 AND reserved)
      ) STRICT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const totals = db.prepare(
    "SELECT coalesce(sum(coalesce(charged,reserved)),0) AS used,count(*)-count(charged) AS pending, max(CASE WHEN charged IS NULL THEN id END) AS pendingId FROM attempts",
  );
  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return {
    status() {
      return { ...totals.get() };
    },
    // Only after the request deadline and explicit reconciliation by the operator.
    accountPending(id) {
      return transaction(() => {
        const changed = db
          .prepare(
            "UPDATE attempts SET charged=reserved, uncertain=1 WHERE id=? AND charged IS NULL AND created<=datetime('now','-2 minutes')",
          )
          .run(id).changes;
        if (changed !== 1) throw new Stop("pending_id_or_age");
        return totals.get().used;
      });
    },
    reserve(provider, name, nano) {
      return transaction(() => {
        const { used, pending } = totals.get();
        if (pending) throw new Stop("pending");
        if (!Number.isSafeInteger(nano) || nano <= 0 || used + nano > limit) throw new Stop("budget");
        return db
          .prepare("INSERT INTO attempts(provider,sample,reserved) VALUES(?,?,?)")
          .run(provider, name, nano).lastInsertRowid;
      });
    },
    settle(id, amount) {
      return transaction(() => {
        if (
          !Number.isSafeInteger(amount) ||
          amount < 0 ||
          db
            .prepare("UPDATE attempts SET charged=? WHERE id=? AND charged IS NULL AND reserved>=?")
            .run(amount, id, amount).changes !== 1
        )
          throw new Stop("settlement");
        return totals.get().used;
      });
    },
    close() {
      db.close();
    },
  };
}
