import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";

const { PILOT_ID: id, PILOT_NODE: node, PILOT_BOX: box } = process.env;
const recovery = process.env.PILOT_MODE === "recovery";
it.runIf(id && node && box)(recovery ? "38-D disconnect, crash and revoke" : "38-C3 submit and stop", async () => {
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
    const renewals: string[] = [];
    let dropped = 0;
    let crash = false;
    const modelEvents = (event: string) => docker("logs",id).split("\n").filter(line => line === event).length;
    let startsBeforeFreshAck = -1;
    let denied = 0;
    let detected = 0;
    const waitForExit = async (deadline: number) => {
      while (docker("inspect","-f","{{.State.Running}}",id)==="true" && Date.now()<deadline) await delay(100);
      expect(docker("inspect","-f","{{.State.ExitCode}}",id)).toBe("42");
    };
    const serve = async () => {
      for (;;) {
        const line = await lines.next();
        if (line.done) return;
        const {path, method, headers, body} = JSON.parse(line.value);
        if (path.endsWith("/result")) submissions++;
        const response = await f.app.request(f.origin+path, {method,headers,body:body || undefined});
        if (path.endsWith("/renew")) {
          renewals.push(headers["idempotency-key"]);
          if (!response.ok) denied = Date.now();
          if (recovery && renewals.length === 6 && response.ok) startsBeforeFreshAck = modelEvents("generating");
          // Lose every acknowledgement of the first in-flight heartbeat.
          if (recovery && renewals.length >= 2 && renewals.length <= 4 && response.ok) {
            dropped++;
            server.stdin.write('{"status":0}\n');
            continue;
          }
        }
        if (recovery && path.endsWith("/result") && response.ok && !crash) {
          // DB commit succeeded, but the runner cannot see its receipt.
          docker("kill",id+"-cli");
          crash = true;
        }
        server.stdin.write(JSON.stringify({status:response.status,body:await response.text()})+"\n");
      }
    };
    const serving = serve();
    const run = (expectedExit = 1) => {
      const cli = spawn("docker",["run","--rm","--name",id+"-cli",...safe,"--network","container:"+api,
        "--user","10002:10001","-v",id+":/ipc:ro","-v",box+"/dist:/dist:ro","-v",secret+":/secret:ro",
        "-v",state+":/state","-v",box+"/cert:/ca.pem:ro","-e","NODE_EXTRA_CA_CERTS=/ca.pem",
        "-e","PROOD_RUNNER_HEARTBEAT_MS=1000",node,"node","/dist/cli.js","--pilot","https://127.0.0.1:8443",
        f.project.id,"/secret/file","/state"]);
      let log = "";
      for (const stream of [cli.stdout,cli.stderr]) stream.on("data", part => {
        log += part;
        if (!detected && /HTTP_(401|404)/.test(log)) detected = Date.now();
      });
      return new Promise<string>((resolve, reject) => {
        cli.once("error", reject);
        cli.once("close", code => {
          if (code !== expectedExit) reject(Error("Unexpected CLI exit: " + code));
          else resolve(log);
        });
      });
    }
    const first = await f.job();
    if (recovery) {
      expect(await run()).toContain("RETRY_EXHAUSTED");
      expect(dropped).toBe(3);
      expect(renewals).toHaveLength(4);
      expect(renewals[1]).toBeTruthy();
      expect(renewals[1]).not.toBe(renewals[0]);
      expect(new Set(renewals.slice(1)).size).toBe(1);
      expect(submissions).toBe(0);
      expect((await f.state(first.assignmentId)).state).toBe("working");
      await waitForExit(Date.now()+6000);
      expect(modelEvents("generating")).toBe(1);
      expect(modelEvents("generated")).toBe(0);
      docker("run","--rm","--network","none",...safe,"--user","10001:10001",
        "-v",id+":/ipc",node,"rm","/ipc/model.sock");
      docker("start",id);
      const until = Date.now()+120000;
      while (!docker("exec",id,"sh","-c","test -S /ipc/model.sock && echo ready || true")) {
        if (Date.now()>until) throw Error("model restart timeout");
        await delay(500);
      }
      await run(137);
      expect(startsBeforeFreshAck).toBe(1);
      expect(modelEvents("generating")).toBe(2);
      expect(modelEvents("generated")).toBe(1);
      expect(crash).toBe(true);
      expect(renewals[4]).toBe(renewals[1]);
      expect(renewals[5]).toBeTruthy();
      expect(renewals[5]).not.toBe(renewals[1]);
      expect((await f.state(first.assignmentId)).state).toBe("review");
      expect(await run()).toContain("CHECK_RUNNER_LOCK");
      // Operator recovery after confirming the CLI has exited.
      const admin = ["run","--rm","--network","none",...safe,"--user","10002:10001",
        "-v",state+":/state",node];
      docker(...admin,"rmdir","/state/running");
      expect(await run()).toContain("VERIFY_SUBMISSION");
      expect(submissions).toBe(1);
      expect(modelEvents("generating")).toBe(2);
      docker(...admin,"mv","/state/job.json","/state/reconciled.json");
    } else expect(await run(0)).toContain('"status":"review"');
    const second = await f.job();
    const running = run();
    const end = Date.now()+15000;
    while (modelEvents("generating") < (recovery ? 3 : 2)) {
      if (Date.now()>end) throw Error("generation not observed");
      await delay(100);
    }
    const claimId = (await f.state(second.assignmentId)).claim_id;
    expect((await f.call("tasks?state=pending")).status).toBe(200);
    const start = Date.now();
    if (recovery) await f.service.grant({...f.actor,dutyId:f.worker.duties[0]!.id,projectId:f.project.id,
      operations:[],expectedVersion:2});
    else await f.service.stop({...f.actor,workerIds:[f.worker.id],reason:"pilot"});
    expect(await running).toContain(recovery ? "HTTP_404" : "HTTP_401");
    await waitForExit(start+6000);
    expect(denied).toBeGreaterThanOrEqual(start);
    expect(detected).toBeGreaterThanOrEqual(denied);
    console.log("API denial / CLI detection / observed inference exit (ms)",denied-start,detected-start,Date.now()-start);
    expect(Date.now()-start).toBeLessThan(6000);
    expect(submissions).toBe(1);
    expect(modelEvents("generated")).toBe(1);
    expect((await second.send("result",{claimId,baseVersion:1,summary:"late"})).status).toBe(recovery ? 404 : 401);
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
