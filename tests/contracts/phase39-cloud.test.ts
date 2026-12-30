import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

it("limits cloud drafts to granted live claims and bills without submitting", async () => {
  let calls = 0;
  let expire = false;
  const f = await setup({}, {
    aiSecretCipher: {async encrypt(){return "sealed";},async decrypt(){return "test-key-1234";}},
    llmGateway: {async completeChat(req){
      calls++;
      if (expire) f.advance(6000);
      return {model:req.model,content:"draft only",promptTokens:10,completionTokens:5,totalTokens:15,estimatedCostMicros:9};
    }},
  });
  const patch = (body:object)=>f.app.request(f.origin+"/api/v1/workspaces/"+f.workspaceId+"/ai/settings",{
    method:"PATCH",headers:{cookie:"session=valid",origin:f.origin,"content-type":"application/json"},
    body:JSON.stringify(body),
  });
  const settings=await patch({enabled:true,cloudKeys:{opencode:"test-key-1234"},cloudRoutes:{worker:"opencode"},
    monthlyBudgetMicros:1});
  expect(settings.status).toBe(200);
  const a=await f.job();
  const {claimId}=await (await a.send("claim")).json();
  expect((await a.send("draft",{claimId},"no-grant")).status).toBe(404);
  await f.service.grant({...f.actor,dutyId:f.worker.duties[0]!.id,expectedVersion:2,projectId:f.project.id,
    operations:["list","claim","renew","wait","resume","release","result","operations","draft"]});
  expect((await a.send("draft",{claimId},"capped")).status).toBe(429);
  expect(calls).toBe(0);
  expect((await patch({expectedUpdatedAt:(await settings.json()).settings.updatedAt,monthlyBudgetMicros:100000})).status).toBe(200);
  expect(await (await a.send("draft",{claimId})).json()).toEqual({summary:"draft only"});
  expect((await a.send("draft",{claimId})).status).toBe(409);
  expect(calls).toBe(1);
  expect((await f.state(a.assignmentId)).state).toBe("working");
  expire=true;
  const late=await a.send("draft",{claimId},"expire");
  expect(late.status).toBe(409);
  expect(await late.text()).not.toContain("draft only");
  expect(calls).toBe(2);
});
