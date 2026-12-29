import { describe, expect, it } from "vitest";
import { generateEntityId, parseIntegrationTaskCreate, parseTaskSource } from "@prood/domain";

const projectId = generateEntityId("prj", 1, new Uint8Array(10));
const app = { id: generateEntityId("app", 1, new Uint8Array(10)), origin: "https://training.example.com" };
const source = { recordType: "course", recordId: "c1", purpose: "review", url: app.origin + "/c1" };
const body = { projectId, title: "Review", source };

describe("integration v1 task creation", () => {
  it("passes a normalized source to the transactional origin check without inventing optional fields", () => {
    const parsed = parseIntegrationTaskCreate({ ...body, title: " Review " }, " key ");
    expect(parsed).toEqual({ ok: true, input: body, idempotencyKey: "key" });
    if (!parsed.ok) throw new Error("unexpected validation failure");
    expect(parseTaskSource(parsed.input.source, app)?.appId).toBe(app.id);
    expect(parseTaskSource(parsed.input.source, { ...app, origin: "https://other.example" })).toBeNull();
    expect(parseIntegrationTaskCreate({ ...body, dueOn: "2028-02-29",
      source: { ...source, recordLabel: " C1 " } }, "key")).toMatchObject({
      ok: true, input: { dueOn: "2028-02-29", source: { recordLabel: "C1" } },
    });
  });

  it.each(["description", "priority", "assigneeId", "triageState", "status", "workspaceId", "appId"])(
    "rejects %s without echoing values", field => {
      expect(parseIntegrationTaskCreate({ ...body, [field]: "private" }, "key"))
        .toEqual({ ok: false, code: "UNKNOWN_FIELD", field });
    });

  it("rejects nested overrides and malformed inputs", () => {
    expect(parseIntegrationTaskCreate({ ...body, source: { ...source, sourceState: "resolved" } }, "key"))
      .toEqual({ ok: false, code: "UNKNOWN_FIELD", field: "source.sourceState" });
    for (const url of ["javascript:void(0)", "https://user@training.example.com", "http://training.example.com"]) {
      expect(parseIntegrationTaskCreate({ ...body, source: { ...source, url } }, "key"))
        .toEqual({ ok: false, code: "INVALID_FIELD", field: "source.url" });
    }
    for (const key of [undefined, " ", "k".repeat(129)]) {
      expect(parseIntegrationTaskCreate(body, key)).toMatchObject({ ok: false, field: "Idempotency-Key" });
    }
    for (const [field, value] of Object.entries({ dueOn: "2027-02-29", title: " ", projectId: app.id, source: [] })) {
      expect(parseIntegrationTaskCreate({ ...body, [field]: value }, "key"))
        .toEqual({ ok: false, code: "INVALID_FIELD", field });
    }
  });
});
