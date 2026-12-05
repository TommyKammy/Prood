import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
  resolveProodPublishedRule,
} from "@prood/application";

describe("Draflow host adapter published rule resolver", () => {
  it("resolves due-change.long-delay-route revision 1 with a verified SHA-256 contentDigest and empty dependencies", () => {
    const resolved = resolveProodPublishedRule({
      id: "due-change.long-delay-route",
      revision: 1,
    });
    expect(resolved).toBeDefined();
    expect(resolved).toEqual(PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE);
    expect(resolved?.definition.id).toBe("due-change.long-delay-route");
    expect(resolved?.definition.revision).toBe(1);
    expect(resolved?.dependencies).toEqual([]);

    const expectedDigest =
      "sha256:" +
      createHash("sha256")
        .update(JSON.stringify(resolved!.definition))
        .digest("hex");
    expect(resolved?.contentDigest).toBe(expectedDigest);
  });

  it("resolves agent-change.route revision 1 with a verified SHA-256 contentDigest and empty dependencies", () => {
    const resolved = resolveProodPublishedRule({
      id: "agent-change.route",
      revision: 1,
    });
    expect(resolved).toBeDefined();
    expect(resolved).toEqual(PROOD_AGENT_CHANGE_ROUTE_RULE);
    expect(resolved?.definition.id).toBe("agent-change.route");
    expect(resolved?.definition.revision).toBe(1);
    expect(resolved?.dependencies).toEqual([]);

    const expectedDigest =
      "sha256:" +
      createHash("sha256")
        .update(JSON.stringify(resolved!.definition))
        .digest("hex");
    expect(resolved?.contentDigest).toBe(expectedDigest);
  });

  it("returns undefined for unpublished rule IDs or revisions and throws on aborted signal", () => {
    expect(
      resolveProodPublishedRule({
        id: "due-change.long-delay-route",
        revision: 2,
      }),
    ).toBeUndefined();
    expect(
      resolveProodPublishedRule({
        id: "agent-change.route",
        revision: 2,
      }),
    ).toBeUndefined();
    expect(
      resolveProodPublishedRule({
        id: "due-change.unknown",
        revision: 1,
      }),
    ).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    expect(() =>
      resolveProodPublishedRule(
        { id: "due-change.long-delay-route", revision: 1 },
        controller.signal,
      ),
    ).toThrow("Aborted");
  });
});
