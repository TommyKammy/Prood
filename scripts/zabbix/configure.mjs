// Zabbix 7.0 API example for an empty, isolated smoke-test instance only.
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { limits } from "./limits.mjs";

if (process.env.PROOD_ISOLATED_ZABBIX !== "1") {
  throw Error("Run via smoke.mjs in a fresh test network only");
}
let auth;
async function call(method, params) {
  const r = await fetch("http://web:8080/api_jsonrpc.php", {
    method: "POST",
    headers: { "Content-Type": "application/json-rpc", ...(auth ? { Authorization: "Bearer " + auth } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  const { result, error } = await r.json();
  if (error) throw Error(method + ": " + error.data);
  return result;
}

for (let attempt = 0; attempt < 90; attempt++) {
  try {
    // Default bootstrap account in the fresh, unpublished test container.
    auth = await call("user.login", { username: "Admin", password: "zabbix" });
    break;
  } catch (e) {
    if (attempt === 89) throw e;
    await delay(1000);
  }
}
const [user] = await call("user.get", { filter: { username: "Admin" }, output: ["userid"] });
const { groupids } = await call("hostgroup.create", { name: "Prood smoke" });
const { hostids } = await call("host.create", {
  host: "Prood", groups: [{ groupid: groupids[0] }],
});
const hostid = hostids[0];
const master = await call("item.create", {
  hostid, name: "Prood snapshot", key_: "prood.snapshot", type: 19,
  url: "http://probe:8081/snapshot", value_type: 4, delay: "2s", history: "1h",
});
const names = [...Object.keys(limits), "requests", "errors", "otlp"];
const { itemids } = await call("item.create", names.map(name => ({
  hostid, name, key_: "prood." + name, type: 18, master_itemid: master.itemids[0],
  value_type: 3, history: "1h", trends: "0",
  preprocessing: [{ type: 12, params: "$." + name, error_handler: 1, error_handler_params: "" }],
})));
const last = key => "last(/Prood/prood." + key + ")";
const { triggerids } = await call("trigger.create", [
  ...Object.entries(limits).map(([description, rule]) => ({
    description, expression: last(description) + rule, priority: 3,
  })),
  {
    description: "missing", priority: 3,
    expression: "nodata(/Prood/prood.snapshot,30s)=1",
  },
  {
    description: "http", priority: 3,
    expression: last("requests") + ">=100 and " + last("errors") + "*100>=" + last("requests") + "*5",
  },
]);
const { mediatypeids } = await call("mediatype.create", {
  name: "Test receiver", type: 4, status: 0,
  parameters: [{ name: "message", value: "{ALERT.MESSAGE}" }],
  script: [
    "var req = new HttpRequest();",
    "req.post('http://receiver:8082/notify', JSON.parse(value).message);",
    "if (req.getStatus() != 200) throw 'receiver failed';",
    "return 'ok';",
  ].join("\n"),
});
const mediatypeid = mediatypeids[0];
await call("user.update", { userid: user.userid, medias: [{
  mediatypeid, sendto: ["local"], active: 0, severity: 63, period: "1-7,00:00-24:00",
}] });
const notify = state => ({
  operationtype: 0, opmessage_usr: [{ userid: user.userid }],
  opmessage: { default_msg: 0, mediatypeid, subject: "Test", message: state + " {TRIGGER.NAME}" },
});
await call("action.create", {
  name: "Prood test only", eventsource: 0, status: 0,
  filter: { evaltype: 0, conditions: [{ conditiontype: 1, operator: 0, value: hostid }] },
  operations: [notify("problem")], recovery_operations: [notify("recovery")],
});
console.log("Configured", triggerids.length, "triggers");
writeFileSync("/tmp/items.json", JSON.stringify(Object.fromEntries(names.map((n,i) => [n,itemids[i]]))));
await call("user.logout", []);
