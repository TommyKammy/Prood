import { expect } from "vitest";

// SDK input errors are returned as text before dispatch. Application conflicts are structured.
export async function expectMcpPreconditions(
  call: (args: Record<string, unknown>) => Promise<{ isError: boolean; payload: Record<string, unknown> }>,
  args: Record<string, unknown>,
  wrong: number | string[],
  key = "expectedVersion",
) {
  const missing = await call(args);
  expect(missing.isError).toBe(true);
  expect(missing.payload.message).toContain(key);
  const conflict = await call({ ...args, [key]: wrong });
  expect(conflict.isError).toBe(true);
  expect(conflict.payload.error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
}
