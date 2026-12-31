import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

const fixture = async name => JSON.parse(await readFile(new URL(name + ".json", import.meta.url), "utf8"));

// Persist this value with the input before calling submit. Never issue a replacement on retry.
export async function issueKey(base, send = fetch) {
  const origin = new URL(base);
  if (origin.protocol !== "https:" || origin.username || origin.password) throw new Error("HTTPS origin required");
  const response = await send(new URL("/api/v1/replay-policy", origin), {
    method: "GET", credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Replay policy HTTP " + response.status);
  const policy = await response.json();
  if (policy?.format !== "p1" || typeof policy.generation !== "string" || !/^[a-f0-9]{32}$/.test(policy.generation) ||
      !Number.isSafeInteger(policy.serverTimeMs) || !/^[1-9][0-9]{12}$/.test(String(policy.serverTimeMs)))
    throw new Error("Invalid replay policy");
  return "p1." + policy.generation + "." + policy.serverTimeMs + "." + crypto.randomUUID();
}

export async function submit(base, clientId, secret, input, key, send = fetch, sleep = pause) {
  const origin = new URL(base);
  if (origin.protocol !== "https:" || origin.username || origin.password) throw new Error("HTTPS origin required");
  const request = (path, options) => send(new URL("/api/integrations/" + path, origin),
    { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
  let token;
  async function call(path, options) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!token) {
        const auth = await request("oauth/token", { method: "POST",
          headers: { Authorization: "Basic " + Buffer.from(clientId + ":" + secret).toString("base64") },
          body: new URLSearchParams({ grant_type: "client_credentials" }) });
        if (!auth.ok) throw new Error("Token HTTP " + auth.status);
        token = (await auth.json()).access_token;
      }
      let delay = 500 * 2 ** attempt;
      try {
        const response = await request(path, { ...options,
          headers: { ...options.headers, Authorization: "Bearer " + token } });
        if (response.ok) return await response.json();
        if (response.status === 401) token = undefined;
        else if (response.status === 429) delay = Math.max(delay, Number(response.headers.get("Retry-After")) * 1000);
        else if (response.status < 500) throw new Error("Task HTTP " + response.status);
      } catch (error) {
        if (!(error instanceof TypeError || error.name === "TimeoutError")) throw error;
      }
      await sleep(delay);
    }
    throw new Error("Retry limit reached. Resume with the same key and input.");
  }
  const created = await call("v1/tasks", { method: "POST", body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", "Idempotency-Key": key } });
  const detail = await call("v1/tasks/" + encodeURIComponent(created.id), { method: "GET" });
  return { created, detail };
}

export async function demo() {
  const responses = await fixture("responses");
  let writes = 0;
  return submit("https://prood.example", "example", "demo", await fixture("request"), "demo-key",
    async (url, options) => {
      if (url.pathname.endsWith("/token")) return Response.json({ access_token: "demo" });
      if (options.method === "GET") return Response.json(responses.detail);
      if (++writes === 1) throw new TypeError("Simulated connection loss");
      return Response.json(responses.created);
    }, async () => {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PROOD_BASE_URL, PROOD_APP_ID, PROOD_APP_SECRET, PROOD_KEY } = process.env;
  if (process.argv[2] === "--issue-key") {
    console.log(await issueKey(PROOD_BASE_URL));
  } else {
    if (process.argv[2] === "--live" && !(PROOD_BASE_URL && PROOD_APP_ID && PROOD_APP_SECRET && PROOD_KEY))
      throw new Error("Set PROOD_BASE_URL, PROOD_APP_ID, PROOD_APP_SECRET and PROOD_KEY");
    const { detail } = process.argv[2] === "--live"
      ? await submit(PROOD_BASE_URL, PROOD_APP_ID, PROOD_APP_SECRET, await fixture("request"), PROOD_KEY)
      : await demo();
    console.log(detail.id, detail.state, detail.url);
  }
}
