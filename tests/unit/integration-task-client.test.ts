import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkSchema, spec } from "../integration-task-schema.js";

it("validates the offline retry example against the v1 provider schemas", async () => {
  const file = "../../examples/integration-tasks/client.mjs";
  const { demo } = await import(file);
  const { created, detail } = await demo();
  const base = "/api/integrations/v1/tasks";
  const create = spec.paths[base].post;
  checkSchema(create.requestBody.content["application/json"].schema.$ref,
    JSON.parse(readFileSync("examples/integration-tasks/request.json", "utf8")));
  checkSchema(create.responses[200].content["application/json"].schema.$ref, created);
  checkSchema(spec.paths[base + "/{id}"].get.responses[200].content["application/json"].schema.$ref, detail);
  expect(detail.id).toBe(created.id);
});
