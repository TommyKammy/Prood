import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect } from "vitest";

export const spec = JSON.parse(readFileSync("docs/integration-tasks.openapi.json", "utf8"));
const ajv = new Ajv2020({ strictSchema: false });
ajv.addSchema(spec, "urn:prood:integration");

export function checkSchema(ref: string, value: unknown) {
  const validate = ajv.getSchema("urn:prood:integration" + ref);
  if (!validate) throw new Error("Missing schema " + ref);
  const ok = validate(value);
  expect(ok, ajv.errorsText(validate.errors)).toBe(true);
}

export async function checkIntegrationResponse(path: string, method: string, response: Response) {
  const op = spec.paths[path][method];
  const contract = op.responses[response.status];
  expect(contract).toBeDefined();
  checkSchema(contract.content["application/json"].schema.$ref, await response.clone().json());
  if (response.status === 429) expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
}
