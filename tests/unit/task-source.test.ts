import { describe, expect, it } from "vitest";
import { generateEntityId, holdsTaskSourceKey, normalizeTaskSourceUrl, parseTaskSource } from "@prood/domain";

const app = { id: generateEntityId("app", 1, new Uint8Array(10)), origin: "https://training.example.com" };
const source = { recordType: "course", recordId: "crs_012", purpose: "content_outdated",
  url: "https://TRAINING.example.com:443/courses/crs_012" };

describe("business app task sources", () => {
  it("takes identity from the registration and initializes the source independently of task completion", () => {
    expect(parseTaskSource(source, app)).toEqual({ ...source, appId: app.id, sourceState: "open",
      url: app.origin + "/courses/crs_012", recordLabel: null });
    const label = "📚".repeat(100);
    expect(parseTaskSource({ ...source, recordLabel: " " + label + " " }, app)?.recordLabel).toBe(label);
  });

  it("accepts only source fields and bounded identifiers and labels", () => {
    for (const patch of [
      { appId: app.id }, { sourceState: "resolved" }, { body: "content" }, { recordType: "Course" },
      { recordType: "a".repeat(65) }, { recordId: "" }, { recordId: 123 }, { recordId: "a".repeat(129) },
      { purpose: "a b" }, { purpose: "" }, { recordLabel: "   " }, { recordLabel: "a\nb" },
      { recordLabel: "📚".repeat(101) }, { allowHttpLocalhost: true },
    ]) expect(parseTaskSource({ ...source, ...patch }, app)).toBeNull();
  });

  it("requires an absolute URL on the exact registered HTTPS origin, without credentials", () => {
    for (const url of [
      "/courses", "javascript:void(0)", "http://training.example.com", "https://training.example.com:8443",
      "https://training.example.com.other.example", "https://user@training.example.com",
      "https://user:pass@training.example.com", "https://@training.example.com", "https:///training.example.com",
      app.origin + "/a\nb", app.origin + "/a\\b", app.origin + "/" + "a".repeat(2048),
    ]) expect(parseTaskSource({ ...source, url }, app)).toBeNull();
  });

  it("allows localhost only with development and explicit opt-in on the registered port", () => {
    const origin = "http://localhost:3100";
    const url = origin + "/courses";
    const local = { nodeEnv: "development", allowHttpLocalhost: true };
    expect(normalizeTaskSourceUrl(url, origin, local)).toBe(url);
    expect(normalizeTaskSourceUrl(url, origin)).toBeNull();
    expect(normalizeTaskSourceUrl(url, origin, { ...local, allowHttpLocalhost: false })).toBeNull();
    for (const nodeEnv of [undefined, "test", "production", "staging"]) {
      expect(normalizeTaskSourceUrl(url, origin, { ...local, nodeEnv })).toBeNull();
    }
    expect(normalizeTaskSourceUrl(url, "http://localhost:3200", local)).toBeNull();
    expect(normalizeTaskSourceUrl("http://training.example.com", "http://training.example.com", local)).toBeNull();
  });

  it("retains the key until completion, rejection or transfer to the merge destination", () => {
    for (const triageState of ["none", "pending", "accepted", "snoozed"] as const) {
      expect(holdsTaskSourceKey({ completedAt: null, triageState })).toBe(true);
      expect(holdsTaskSourceKey({ completedAt: "2026-12-29T00:00:00Z", triageState })).toBe(false);
    }
    for (const triageState of ["merged", "declined"] as const) {
      expect(holdsTaskSourceKey({ completedAt: null, triageState })).toBe(false);
    }
  });
});
