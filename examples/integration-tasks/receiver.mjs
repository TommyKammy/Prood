import { createHmac, timingSafeEqual } from "node:crypto";

// One instance per app. Use a durable transaction for the three maps in production.
// read(id) is the authenticated v1 lookup, not a URL supplied by the event.
export function receiver(keys, read) {
  const seen = new Set();
  const versions = new Map();
  const tasks = new Map();
  async function receive(headers, raw, now = Math.floor(Date.now() / 1000)) {
    const time = headers["prood-timestamp"];
    const signature = headers["prood-signature"];
    const key = keys.get(headers["prood-key-id"]);
    if (!key || !/^[0-9]{10}$/.test(time) || Math.abs(now - Number(time)) > 300 ||
        !/^[0-9a-f]{64}$/.test(signature)) return 401;
    const expected = createHmac("sha256", key).update(time + ".").update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return 401;
    let event;
    try { event = JSON.parse(raw.toString()); } catch { return 400; }
    if (event?.source !== "/prood" || event.specversion !== "1.0" ||
        event.type !== "prood.task.state_changed.v1" || !/^evt_[a-z0-9]{26}$/.test(event.id) ||
        !/^task\/tsk_[a-z0-9]{26}$/.test(event.subject) ||
        !Number.isSafeInteger(event.data?.version) || event.data.version < 1) return 400;
    const id = event.subject.slice(5);
    const version = event.data.version;
    if (seen.has(event.id) || version <= (versions.get(id) ?? 0)) return 204;
    try {
      const task = await read(id);
      if (!task || !Number.isSafeInteger(task.version) || (task.id === id && task.version < version)) return 503;
      // A concurrent newer read may have finished first. Merged task IDs have independent versions.
      if (version > (versions.get(id) ?? 0)) {
        if (task.version > (tasks.get(task.id)?.version ?? 0)) tasks.set(task.id, task);
        versions.set(id, task.id === id ? task.version : version);
      }
      seen.add(event.id);
      return 204;
    } catch { return 503; }
  }
  return { receive, tasks };
}
