import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";

const { PILOT_ID: id, PILOT_NODE: node, PILOT_BOX: box } = process.env;
it.runIf(id && node && box)("38-C3 submits one draft and stops the second inference", async () => {
  if (!id || !node || !box || !/^prood-[a-z0-9]{8}$/.test(id)) throw Error("pilot setup");
  const f = await setup({ leaseSeconds: 900 }, {}, true);
  const credential = f.pilotCredential!;
  const root = process.cwd() + "/apps/ai-runner";
  const api = id + "-api", secret = id + "-secret", state = id + "-state";
  const safe = ["--read-only","--cap-drop","ALL","--security-opt","no-new-privileges"];
  const docker = (...args: string[]) => execFileSync("docker", args, {encoding:"utf8"}).trim();
  try {
    execFileSync("docker", ["run","--rm","-i","--network","none","-v",secret+":/secret","-v",state+":/state",
      node,"sh","-ec","umask 077; cat >/secret/file; chmod 700 /state; chown 10002 /secret/file /state"], { input: credential });
    const server = spawn("docker", ["run","--rm","--log-driver","none","-i","--name",api,...safe,"--network","none","--user","10003",
      "-v",root+"/pilot/endpoint.mjs:/endpoint.mjs:ro",node,"node","/endpoint.mjs"]);
    server.stdin.write(JSON.stringify({cert:readFileSync(box+"/cert","utf8"),key:readFileSync(box+"/key","utf8")})+"\n");
    const lines = createInterface({ input:server.stdout })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe("ready");
    let submissions = 0;
    const serve = async () => {
      for (;;) {
        const line = await lines.next();
        if (line.done) return;
        const {path, method, headers, body} = JSON.parse(line.value);
        if (path.endsWith("/result")) submissions++;
        const response = await f.app.request(f.origin+path, {method,headers,body:body || undefined});
        server.stdin.write(JSON.stringify({status:response.status,body:await response.text()})+"\n");
      }
    };
    const serving = serve();
    const run = () => {
      const cli = spawn("docker",["run","--rm","--name",id+"-cli",...safe,"--network","container:"+api,
        "--user","10002:10001","-v",id+":/ipc:ro","-v",box+"/dist:/dist:ro","-v",secret+":/secret:ro",
        "-v",state+":/state","-v",box+"/cert:/ca.pem:ro","-e","NODE_EXTRA_CA_CERTS=/ca.pem",
        "-e","PROOD_RUNNER_HEARTBEAT_MS=1000",node,"node","/dist/cli.js","--pilot","https://127.0.0.1:8443",
        f.project.id,"/secret/file","/state"]);
      let log = "";
      for (const stream of [cli.stdout,cli.stderr]) stream.on("data", part => { log += part; });
      return new Promise<string>(resolve => cli.once("close", () => resolve(log)));
    }
    const first = await f.job();
    expect(await run()).toContain('"status":"review"');
    const second = await f.job();
    const running = run();
    const end = Date.now()+15000;
    while (docker("logs",id).split("\n").filter(line => line === "generating").length < 2) {
      if (Date.now()>end) throw Error("generation not observed");
      await delay(100);
    }
    const claimId = (await f.state(second.assignmentId)).claim_id;
    expect((await f.call("tasks?state=pending")).status).toBe(200);
    const start = Date.now();
    await f.service.stop({...f.actor,workerIds:[f.worker.id],reason:"pilot"});
    expect(await running).toContain("HTTP_401");
    while (docker("inspect","-f","{{.State.Running}}",id)==="true" && Date.now()-start<6000) await delay(100);
    expect(docker("inspect","-f","{{.State.ExitCode}}",id)).toBe("42");
    console.log("stop through inference exit (ms)",Date.now()-start);
    expect(Date.now()-start).toBeLessThan(6000);
    expect(submissions).toBe(1);
    expect((await second.send("result",{claimId,baseVersion:1,summary:"late"})).status).toBe(401);
    expect((await f.state(first.assignmentId)).state).toBe("review");
    expect((await f.state(second.assignmentId)).state).toBe("returned");
    const results = await f.sql.selectFrom("worker_results").select(["assignment_id","summary"]).execute();
    expect(results).toEqual([{assignment_id:first.assignmentId,summary:expect.stringMatching(/水曜.*図書室|図書室.*水曜/)}]);
    docker("rm","-f",api);
    await serving;
  } finally {
    const remaining = docker("ps","-aq","--filter","name=^/"+id+"-(cli|api)$");
    if (remaining) docker("rm","-f",...remaining.split("\n"));
    docker("volume","rm","-f",state,secret);
  }
}, 180000);
