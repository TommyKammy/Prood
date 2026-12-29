import { randomUUID } from "node:crypto";
import type { UnitOfWork } from "@prood/application";
import { sendNotice } from "./task-notification-transport.js";

export async function deliverOne(uow: UnitOfWork, app: string, file: string, send = sendNotice,
  clock = () => Date.now()) {
  const iso = (delay = 0) => new Date(clock() + delay).toISOString();
  const until = iso(30_000);
  const job = await uow.run(r => r.businessApps.claimDelivery(app, iso(), until, randomUUID()));
  if (!job) return;
  const authorized = () => uow.run(r => r.businessApps.canDeliver(job.id, job.lease, iso()));
  const settle = (status: "pending" | "sent" | "failed" | "cancelled", delay = 0) =>
    uow.run(r => r.businessApps.settleDelivery(job.id, job.lease, status, iso(delay)));
  if (!await authorized()) {
    // A paused worker cannot cancel an expired lease. Leave it available for reclaim.
    if (iso() < until) await settle("cancelled");
    return;
  }
  const sent = await send(job, file, authorized).catch(() => false);
  if (sent) return settle("sent");
  if (job.attempts >= 7) return settle("failed");
  return settle("pending", 5_000 * 2 ** job.attempts);
}

// One in-flight request per app per process. No network I/O inside the transaction or audit loop.
export function startTaskNotifications(uow: UnitOfWork, file: string) {
  const active = new Map<string, Promise<void>>();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scanning: Promise<void>;
  const warn = () => console.warn("[task-notifications] queue operation failed");
  async function scan() {
    if (active.size >= 32) return;
    const apps = await uow.run(r => r.businessApps.readyApps(new Date().toISOString(), [...active.keys()]));
    for (const app of apps) {
      if (stopping || active.size >= 32) break;
      active.set(app, deliverOne(uow, app, file).catch(warn).finally(() => active.delete(app)));
    }
  }
  function tick() {
    scanning = scan().catch(warn).finally(() => { if (!stopping) timer = setTimeout(tick, 1000); });
  }
  tick();
  return async () => {
    stopping = true;
    clearTimeout(timer);
    await scanning;
    await Promise.all(active.values());
  };
}
