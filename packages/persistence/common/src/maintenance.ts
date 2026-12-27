import { isValidEntityId, type UserId } from "@prood/domain";
import type { DbDriverKind } from "@prood/contracts";
import type { DbExecutor } from "./repositories/shared.js";

export function maintenanceActor(value: unknown): UserId | null {
  return typeof value === "string" && isValidEntityId("usr", value) ? value : null;
}

// Called inside the same offline transaction as the write.
export async function activeOperator(db: DbExecutor, driver: DbDriverKind, actor: UserId | null) {
  if (!actor) return false;
  const query = db.selectFrom("users").select(["is_instance_admin", "disabled_at"]).where("id", "=", actor);
  const user = await (driver === "postgres" ? query.forUpdate() : query).executeTakeFirst();
  return user?.disabled_at === null && user.is_instance_admin === 1;
}
